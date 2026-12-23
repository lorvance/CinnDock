// This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0.
// If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/.
const { Cinnamon, Clutter, Gio, GLib, Meta, St } = imports.gi;
const Gettext = imports.gettext;
const UUID = 'cinndock';
Gettext.bindtextdomain(UUID, GLib.build_filenamev([GLib.get_user_data_dir(), 'locale']));
function _(message) { return Gettext.dgettext(UUID, message); }
const Applet = imports.ui.applet;
const DND = imports.ui.dnd;
const Main = imports.ui.main;
const PopupMenu = imports.ui.popupMenu;
const Settings = imports.ui.settings;
const Tooltips = imports.ui.tooltips;
const WindowUtils = imports.misc.windowUtils;

class DockPopup extends PopupMenu.PopupMenu {
    _calculatePosition() {
        const [x, y] = super._calculatePosition();
        const [, sourceTop] = this.sourceActor.get_transformed_position();
        const [, , , height] = this.actor.get_preferred_size();
        const monitor = Main.layoutManager.findMonitorForActor(this.sourceActor);
        return [x, Math.max(monitor.y, Math.min(y, Math.round(sourceTop - height - 8 * global.ui_scale)))];
    }
}

class CinnDock extends Applet.Applet {
    constructor(metadata, orientation, panelHeight, instanceId) {
        super(orientation, panelHeight, instanceId);

        this.assetPath = metadata.path;
        this.apps = Cinnamon.AppSystem.get_default();
        this.tracker = Cinnamon.WindowTracker.get_default();
        this.connections = [];
        this.windowConnections = new Map();
        this.items = new Map();
        this.pendingRefresh = 0;
        this.pendingPinMenu = 0;
        this.pendingGeometry = 0;
        this.previewTimer = 0;
        this.zoomTimeline = null;
        this.zoomTimelineId = 0;
        this.bounceTimeline = null;
        this.bounceTimelineId = 0;
        this.bouncingItems = new Map();
        this.zoomExpanded = false;
        this.zoomEnvelope = 0;
        this.lastZoomTick = 0;
        this.lastPillScaleX = 1;
        this.lastDivDx = 0;
        this.maxExtraExpandW = 0;
        this.maxExtraAbovePill = 0;
        this.orderedEntries = [];
        this.restLeft = 0;
        this.restTop = 0;
        this.restWidth = 0;
        this.baseDockHeight = 0;
        this.draggingItem = null;
        this.visibleDock = null;
        this.lastPointerContact = 0;
        this.fullscreenSuspended = false;
        this.launcherIcon = new Gio.FileIcon({ file: Gio.File.new_for_path(metadata.path + '/icon-cutout.png') });

        this.actor.hide();
        this.dock = new St.Widget({
            layout_manager: new Clutter.FixedLayout(),
            reactive: true
        });
        this.pill = new St.Widget({
            style_class: 'cinndock',
            reactive: true
        });
        this.dock.add_child(this.pill);
        this.divider = new St.Widget({
            style_class: 'cinndock-divider',
            style: 'background-color: rgba(255, 255, 255, 0.26);'
        });
        this.dock.add_child(this.divider);
        this.dock._delegate = this;
        Main.layoutManager.addChrome(this.dock, { visibleInFullscreen: false });
        this.dock.connect('enter-event', () => {
            this.ensureZoomLoop();
            return Clutter.EVENT_PROPAGATE;
        });
        this.dock.connect('motion-event', () => {
            this.ensureZoomLoop();
            return Clutter.EVENT_PROPAGATE;
        });
        this.dock.connect('leave-event', () => {
            this.ensureZoomLoop();
            return Clutter.EVENT_PROPAGATE;
        });
        this.preview = new St.BoxLayout({ style_class: 'cinndock-preview', reactive: true, visible: false });
        this.preview.set_style('padding: 5px; spacing: 6px; border-radius: 16px; ' +
            'border: 1px solid rgba(255,255,255,0.22); background-color: rgba(48,50,58,0.68);');
        Main.layoutManager.addChrome(this.preview, { affectsInputRegion: true });
        this.popup = new DockPopup(this.dock, St.Side.BOTTOM);
        Main.uiGroup.add_child(this.popup.actor);
        this.popup.actor.hide();
        this.popup.setCustomStyleClass('cinndock-popup');
        this.popup.connect('open-state-changed', (menu, open) => {
            if (menu.sourceActor !== this.dock)
                menu.sourceActor.change_style_pseudo_class('checked', open);
        });
        this.dockMenuManager = new PopupMenu.PopupMenuManager({ actor: this.dock });
        this.dockMenuManager.addMenu(this.popup);
        this.pill.connect('button-press-event', (_actor, event) => {
            if (event.get_button() !== 3)
                return Clutter.EVENT_PROPAGATE;
            this.openItem({ id: 'menu', button: this.pill }, false);
            return Clutter.EVENT_STOP;
        });

        this.settings = new Settings.AppletSettings(this, metadata.uuid, instanceId);
        for (const key of ['pins', 'visibility-mode', 'icon-size', 'spacing', 'zoom', 'zoom-scale',
            'only-active-workspace', 'show-running', 'show-home', 'show-count', 'show-launcher',
            'show-previews', 'corner-radius']) {
            this.settings.bind(key, key, () => this.queueRefresh());
        }

        this.watch(global.display, 'in-fullscreen-changed');
        this.watch(global.display, 'window-created');
        this.watch(global.display, 'notify::focus-window');
        this.watch(global.window_manager, 'switch-workspace');
        this.watch(this.tracker, 'window-app-changed');
        this.watch(this.apps, 'installed-changed');
        this.watch(Main.layoutManager, 'monitors-changed');
        this.dock.connect('notify::allocation', () => {
            if (!this.zoomExpanded)
                this.queueIconGeometry();
        });
        this.refresh();
        this.pointerTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 100, () => {
            this.updateVisibility();
            this.updateIndicators();
            if (this.pointerInDock() || this.zoomEnvelope > 0.001)
                this.ensureZoomLoop();
            this.updatePreview();
            return GLib.SOURCE_CONTINUE;
        });
    }

    watch(object, signal) {
        this.connections.push([object, object.connect(signal, () => this.queueRefresh())]);
    }

    queueRefresh() {
        if (this.pendingRefresh)
            return;
        this.pendingRefresh = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this.pendingRefresh = 0;
            this.refresh();
            return GLib.SOURCE_REMOVE;
        });
    }

    maxZoomScale() {
        const percent = Number(this['zoom-scale']);
        if (!Number.isFinite(percent))
            return 1.6;
        return Math.max(1.1, Math.min(2.0, percent / 100));
    }

    positionDock() {
        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor)
            return;
        const scale = global.ui_scale;
        this.layoutDock();
        this.hiddenOffset = this.baseDockHeight + 10 * scale;
        if (!this.dock.visible)
            this.dock.translation_y = this.hiddenOffset;
        this.updateReservedSpace(monitor);
        this.queueIconGeometry();
    }

    layoutDock() {
        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor)
            return;
        const scale = global.ui_scale;
        const size = this['icon-size'];
        const iconPx = size * scale;
        const gap = Math.max(0, this.spacing) * scale;
        const padX = 14 * scale;
        const baseButtonW = (size + 12) * scale;
        const dividerW = Math.max(1, Math.round(scale));
        const dividerH = Math.round(28 * scale);
        const indicatorReserve = Math.round(7 * scale);
        const baseDockH = Math.max(54, size + 26) * scale;
        const basePadY = (baseDockH - iconPx - indicatorReserve) / 2;
        const bottomMargin = Math.max(3, Math.round(basePadY));
        const topMargin = Math.max(3, Math.round(baseDockH - iconPx - indicatorReserve - bottomMargin));
        const baseButtonH = Math.round(iconPx + indicatorReserve + Math.round(4 * scale));
        const buttonBottomOffset = Math.max(0, Math.round(bottomMargin - 2 * scale));
        const badgeReserve = Math.round(4 * scale);
        const indicatorH = Math.round(6 * scale);
        const slotStep = baseButtonW + gap;
        const radius = slotStep * 2.55;
        const maxBoost = this.zoom ? this.maxZoomScale() - 1 : 0;

        const entries = this.orderedEntries || [];
        let cursor = 0;
        for (let i = 0; i < entries.length; i++) {
            const w = entries[i].type === 'divider' ? dividerW : baseButtonW;
            cursor += w;
            if (i < entries.length - 1)
                cursor += gap;
        }
        const restWidth = Math.round(cursor + padX * 2);
        const restLeft = Math.round(monitor.x + (monitor.width - restWidth) / 2);
        const dockBottom = Math.round(monitor.y + monitor.height - 8 * scale);
        const restTop = Math.round(dockBottom - baseDockH);

        this.restLeft = restLeft;
        this.restTop = restTop;
        this.restWidth = restWidth;
        this.baseDockHeight = Math.round(baseDockH);
        this.pillWidth = restWidth;

        // Precompute worst-case horizontal expansion so this.dock only resizes once on zoom enter/exit.
        let peakExtraW = 0;
        if (maxBoost > 0 && entries.length) {
            const midCenter = restWidth / 2;
            let c = padX;
            for (const entry of entries) {
                const w = entry.type === 'divider' ? dividerW : baseButtonW;
                const center = c + w / 2;
                c += w + gap;
                if (entry.type === 'divider')
                    continue;
                const dist = Math.abs(midCenter - center);
                if (dist < radius)
                    peakExtraW += iconPx * maxBoost * 0.5 * (1 + Math.cos(Math.PI * dist / radius)) * 1.18;
            }
        }
        const maxAllowedW = Math.max(restWidth, monitor.width - 16 * scale);
        const maxExtraW = Math.min(peakExtraW, maxAllowedW - restWidth);
        const extraAbovePill = maxBoost > 0
            ? Math.max(0, Math.ceil(iconPx * (1 + maxBoost) + indicatorReserve + buttonBottomOffset + badgeReserve - baseDockH))
            : 0;
        this.maxExtraExpandW = maxExtraW;
        this.maxExtraAbovePill = extraAbovePill;

        const padLeft = this.zoomExpanded ? Math.ceil(maxExtraW / 2) : 0;
        const padTop = this.zoomExpanded ? extraAbovePill : 0;
        const pillH = Math.round(baseDockH);
        const dockW = Math.round(restWidth + padLeft * 2);
        const dockH = Math.round(pillH + padTop);
        const dockX = Math.round(restLeft - padLeft);
        const dockY = Math.round(restTop - padTop);

        if (this.dock.x !== dockX || this.dock.y !== dockY)
            this.dock.set_position(dockX, dockY);
        if (this.dock.width !== dockW || this.dock.height !== dockH)
            this.dock.set_size(dockW, dockH);

        this.pill.set_pivot_point(0.5, 1.0);
        if (this.pill.x !== padLeft || this.pill.y !== padTop)
            this.pill.set_position(padLeft, padTop);
        if (this.pill.width !== restWidth || this.pill.height !== pillH)
            this.pill.set_size(restWidth, pillH);

        const maxRadius = Math.floor(Math.min(restWidth, pillH) / 2);
        const cornerRadius = Math.min(this['corner-radius'], maxRadius);
        const dockStyle = 'padding: 0; border-radius: ' + cornerRadius + 'px; ' +
            'background-color: rgba(48, 50, 58, 0.44); ' +
            'border: 1px solid rgba(255, 255, 255, 0.22); ' +
            'box-shadow: 0 8px 24px rgba(0, 0, 0, 0.36);';
        if (this.lastDockStyle !== dockStyle) {
            this.lastDockStyle = dockStyle;
            this.pill.set_style(dockStyle);
        }

        let posX = padLeft + padX;
        let restRel = padX;
        const btnH = Math.round(baseButtonH);
        const btnW = Math.round(baseButtonW);
        const btnY = Math.round(dockH - btnH - buttonBottomOffset);
        const divY = Math.round(dockH - buttonBottomOffset - indicatorReserve - (iconPx + dividerH) / 2);
        const magnifiedFlag = Boolean(this.zoom);

        for (let i = 0; i < entries.length; i++) {
            const entry = entries[i];
            if (entry.type === 'divider') {
                this.divider.set_size(dividerW, dividerH);
                this.divider.set_position(Math.round(posX), divY);
                posX += dividerW + gap;
                restRel += dividerW + gap;
                continue;
            }
            const item = entry.item;
            const btnX = Math.round(posX);
            item.restCenterX = restLeft + restRel + baseButtonW / 2;
            item.button.set_position(btnX, btnY);
            item.button.set_size(btnW, btnH);
            item.content.set_size(btnW, btnH);
            if (item.magnifiedFlag !== magnifiedFlag) {
                item.magnifiedFlag = magnifiedFlag;
                item.button.change_style_pseudo_class('magnified', magnifiedFlag);
            }

            if (item.icon) {
                const renderPx = (item.renderSize || size) * scale;
                const iconBottomY = btnH - indicatorReserve;
                item.icon.set_position(
                    Math.round((btnW - renderPx) / 2),
                    Math.round(iconBottomY - renderPx)
                );
            }

            item.indicatorSlot.set_size(btnW, indicatorH);
            item.indicatorSlot.set_position(0, btnH - indicatorH);

            if (item.count.visible) {
                const badgeText = item.count.text;
                if (item.cachedBadgeText !== badgeText || !item.cachedBadgeW) {
                    const [, cw] = item.count.get_preferred_width(-1);
                    const [, ch] = item.count.get_preferred_height(-1);
                    item.cachedBadgeText = badgeText;
                    item.cachedBadgeW = cw;
                    item.cachedBadgeH = ch;
                }
                const iconBottomY = btnH - indicatorReserve;
                const badgeX = Math.round(btnW / 2 + iconPx / 2 - item.cachedBadgeW * 0.72);
                const badgeY = Math.round(iconBottomY - iconPx - item.cachedBadgeH * 0.15);
                item.count.set_position(
                    Math.max(0, Math.min(btnW - Math.round(item.cachedBadgeW), badgeX)),
                    Math.max(0, badgeY)
                );
            }

            posX += baseButtonW + gap;
            restRel += baseButtonW + gap;
        }

        this.applyZoomTransforms();
    }

    applyZoomTransforms() {
        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor || !this.restWidth)
            return;
        const scale = global.ui_scale;
        const size = this['icon-size'];
        const iconPx = size * scale;
        const restWidth = this.restWidth;
        const entries = this.orderedEntries || [];

        let totalExtraW = 0;
        const extraWs = [];
        const mags = [];
        for (let i = 0; i < entries.length; i++) {
            const entry = entries[i];
            if (entry.type === 'divider') {
                extraWs.push(0);
                mags.push(1);
                continue;
            }
            const mag = Math.max(1, entry.item.mag || 1);
            const ew = iconPx * (mag - 1) * 1.18;
            extraWs.push(ew);
            mags.push(mag);
            totalExtraW += ew;
        }

        const maxAllowedW = Math.max(restWidth, monitor.width - 16 * scale);
        if (restWidth + totalExtraW > maxAllowedW && totalExtraW > 0) {
            const fit = (maxAllowedW - restWidth) / totalExtraW;
            totalExtraW = 0;
            for (let i = 0; i < entries.length; i++) {
                if (entries[i].type === 'divider')
                    continue;
                mags[i] = 1 + (mags[i] - 1) * fit;
                extraWs[i] = iconPx * (mags[i] - 1) * 1.18;
                totalExtraW += extraWs[i];
            }
        }

        let shiftX = -totalExtraW / 2;
        for (let i = 0; i < entries.length; i++) {
            const entry = entries[i];
            if (entry.type === 'divider') {
                if (Math.abs(this.lastDivDx - shiftX) > 0.1) {
                    this.lastDivDx = shiftX;
                    this.divider.translation_x = shiftX;
                }
                continue;
            }
            const item = entry.item;
            const ew = extraWs[i];
            const mag = mags[i];
            const dx = shiftX + ew / 2;
            shiftX += ew;

            if (item.lastDx === undefined || Math.abs(item.lastDx - dx) > 0.1) {
                item.lastDx = dx;
                item.button.translation_x = dx;
            }
            if (item.icon) {
                const renderPx = (item.renderSize || size) * scale;
                const iconScale = (iconPx * mag) / renderPx;
                if (!item.lastIconScale || Math.abs(item.lastIconScale - iconScale) > 0.001) {
                    item.lastIconScale = iconScale;
                    item.icon.set_scale(iconScale, iconScale);
                }
            }
            if (item.count.visible) {
                const extraIcon = iconPx * (mag - 1);
                const bx = extraIcon * 0.5;
                const by = -extraIcon;
                if (item.lastCountX === undefined || Math.abs(item.lastCountX - bx) > 0.25 ||
                    Math.abs(item.lastCountY - by) > 0.25) {
                    item.lastCountX = bx;
                    item.lastCountY = by;
                    item.count.translation_x = bx;
                    item.count.translation_y = by;
                }
            }
        }

        const pillScaleX = (restWidth + totalExtraW) / restWidth;
        if (Math.abs(this.lastPillScaleX - pillScaleX) > 0.0005) {
            this.lastPillScaleX = pillScaleX;
            this.pill.scale_x = pillScaleX;
        }
    }

    setZoomExpanded(expanded) {
        if (this.zoomExpanded === expanded)
            return;
        this.zoomExpanded = expanded;
        this.layoutDock();
    }

    pointerInDock([x, y] = global.get_pointer()) {
        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor || !this.visibleDock || this.fullscreenSuspended || !this.restWidth)
            return false;
        const halfW = (this.restWidth * (this.lastPillScaleX || 1)) / 2;
        const centerX = this.restLeft + this.restWidth / 2;
        const left = Math.min(this.restLeft, centerX - halfW);
        const right = Math.max(this.restLeft + this.restWidth, centerX + halfW);
        const top = this.zoomExpanded ? this.restTop - this.maxExtraAbovePill : this.restTop;
        const bottom = monitor.y + monitor.height;
        return x >= left && x < right && y >= top && y < bottom;
    }

    pointerInPreview(x, y) {
        if (!this.preview?.visible || !this.previewItem)
            return false;
        const [px, py] = this.preview.get_transformed_position();
        const [pw, ph] = this.preview.get_transformed_size();
        const btn = this.previewItem.button;
        const iconPx = this['icon-size'] * global.ui_scale;
        const extraW = iconPx * ((this.previewItem.mag || 1) - 1) * 1.18;
        const extraTop = Math.max(0, iconPx * ((this.previewItem.mag || 1) - 1));
        const bx = this.dock.x + btn.x + btn.translation_x - extraW / 2;
        const bw = btn.width + extraW;
        const by = this.dock.y + btn.y - extraTop;
        const bh = btn.height + extraTop;
        const inPreview = x >= px && x < px + pw && y >= py && y < py + ph;
        const bridge = x >= Math.min(px, bx) && x < Math.max(px + pw, bx + bw) &&
            y >= py + ph && y < by + bh;
        return inPreview || bridge;
    }

    updateReservedSpace(monitor) {
        if (monitor.inFullscreen || this.fullscreenSuspended || this['visibility-mode'] !== 'always') {
            this.clearReservedSpace();
            return;
        }

        const bottom = monitor.y + monitor.height;
        const top = Math.max(monitor.y, this.restTop - 4 * global.ui_scale);
        const reserve = this.reservedSpace || new St.Widget({ reactive: false });
        reserve.set_position(monitor.x, top);
        reserve.set_size(monitor.width, bottom - top);
        if (!this.reservedSpace) {
            this.reservedSpace = reserve;
            Main.layoutManager.addChrome(reserve, { affectsStruts: true, affectsInputRegion: false });
        }
    }

    clearReservedSpace() {
        if (this.reservedSpace) {
            Main.layoutManager.removeChrome(this.reservedSpace);
            this.reservedSpace.destroy();
            this.reservedSpace = null;
        }
    }

    updateVisibility([x, y] = global.get_pointer()) {
        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor || !this.hiddenOffset)
            return;

        // Fullscreen applications take priority over every visibility mode.
        if (monitor.inFullscreen) {
            if (!this.fullscreenSuspended) {
                this.fullscreenSuspended = true;
                this.lastPointerContact = 0;
                this.popup.close(false);
                this.hidePreview();
                this.dock.remove_transition('translation-y');
                this.dock.hide();
                this.dock.translation_y = this.hiddenOffset;
                this.pill.change_style_pseudo_class('glass', false);
                this.visibleDock = false;
                this.resetZoomImmediate();
                this.clearReservedSpace();
                Main.layoutManager._chrome._queueUpdateRegions();
            }
            return;
        }
        if (this.fullscreenSuspended) {
            this.fullscreenSuspended = false;
            this.lastPointerContact = 0;
            this.updateReservedSpace(monitor);
        }

        const restLeft = this.restLeft;
        const restWidth = this.restWidth;
        const bottom = monitor.y + monitor.height;
        const halfPill = (restWidth * (this.lastPillScaleX || 1)) / 2;
        const centerX = restLeft + restWidth / 2;
        const inRestColumn = x >= restLeft && x < restLeft + restWidth;
        const inExpandedColumn = this.visibleDock === true &&
            x >= centerX - halfPill && x < centerX + halfPill;
        const atEdge = inRestColumn && y >= bottom - 4 * global.ui_scale && y < bottom;
        const overTop = this.zoomExpanded ? this.restTop - this.maxExtraAbovePill : this.restTop;
        const overDock = this.visibleDock === true && (inRestColumn || inExpandedColumn) &&
            y >= overTop && y < bottom;
        const now = GLib.get_monotonic_time();
        if (atEdge || overDock)
            this.lastPointerContact = now;

        const mode = this['visibility-mode'];
        const revealed = atEdge || overDock || this.pointerInPreview(x, y) || now - this.lastPointerContact < 230000 ||
            this.popup.isOpen || this.draggingItem !== null;
        const show = mode === 'always' || revealed ||
            (mode !== 'auto' && !monitor.inFullscreen &&
                !this.isCoveredByWindow(restLeft, this.restTop, restLeft + restWidth, this.restTop + this.baseDockHeight));
        this.setDockVisible(show);
    }

    isCoveredByWindow(left, top, right, bottom) {
        for (const window of this.windowTargets.keys()) {
            if (window.minimized || !window.showing_on_its_workspace())
                continue;
            const frame = window.get_frame_rect();
            if (frame.x < right && frame.x + frame.width > left &&
                frame.y < bottom && frame.y + frame.height > top)
                return true;
        }
        return false;
    }

    setDockVisible(show) {
        if (this.visibleDock === show)
            return;
        const initial = this.visibleDock === null;
        this.visibleDock = show;
        this.dock.remove_transition('translation-y');
        this.pill.change_style_pseudo_class('glass', false);
        if (!show) {
            this.hidePreview();
            this.ensureZoomLoop();
        }
        if (initial) {
            this.dock.translation_y = show ? 0 : this.hiddenOffset;
            this.dock.visible = show;
            this.pill.change_style_pseudo_class('glass', show);
            return;
        }

        if (show)
            this.dock.show();
        this.dock.ease({
            translation_y: show ? 0 : this.hiddenOffset,
            duration: show ? 180 : 220,
            mode: show ? Clutter.AnimationMode.EASE_OUT_CUBIC : Clutter.AnimationMode.EASE_IN_CUBIC,
            onComplete: () => {
                if (!show)
                    this.dock.hide();
                this.pill.change_style_pseudo_class('glass', show);
                Main.layoutManager._chrome._queueUpdateRegions();
                this.queueIconGeometry();
            }
        });
    }

    queueIconGeometry() {
        if (this.pendingGeometry)
            return;
        this.pendingGeometry = GLib.idle_add(GLib.PRIORITY_LOW, () => {
            this.pendingGeometry = 0;
            this.updateIconGeometry();
            return GLib.SOURCE_REMOVE;
        });
    }

    updateIconGeometry() {
        const [left, top] = this.dock.get_position();
        const [width, height] = this.dock.get_size();
        if (!width || !height)
            return;
        const fallback = new Meta.Rectangle({
            x: Math.round(left + width / 2 - 10),
            y: Math.round(top + height / 2 - 10),
            width: 20, height: 20
        });
        for (const [window, appId] of this.windowTargets || []) {
            const button = this.items.get(appId)?.button;
            if (!button || !button.has_allocation()) {
                window.set_icon_geometry(fallback);
                continue;
            }
            const [x, y] = button.get_transformed_position();
            const [buttonWidth, buttonHeight] = button.get_transformed_size();
            window.set_icon_geometry(new Meta.Rectangle({
                x: Math.round(x), y: Math.round(y - this.dock.translation_y),
                width: Math.max(1, Math.round(buttonWidth)),
                height: Math.max(1, Math.round(buttonHeight))
            }));
        }
    }

    pinIds() {
        return Array.isArray(this.pins) ? [...new Set(this.pins.filter(id => typeof id === 'string'))] : [];
    }

    windowGroups() {
        const globalWindows = new Set(global.get_window_actors().map(actor => actor.meta_window).filter(Boolean));
        for (const [window, ids] of this.windowConnections) {
            if (!globalWindows.has(window)) {
                ids.forEach(id => window.disconnect(id));
                this.windowConnections.delete(window);
            }
        }

        const workspace = global.workspace_manager.get_active_workspace();
        const groups = new Map();
        this.windowTargets = new Map();
        for (const window of globalWindows) {
            if (!this.windowConnections.has(window)) {
                const ids = ['unmanaged', 'workspace-changed', 'notify::skip-taskbar', 'notify::minimized']
                    .map(signal => window.connect(signal, () => this.queueRefresh()));
                this.windowConnections.set(window, ids);
            }
            const type = window.get_window_type();
            const applicationWindow = type === Meta.WindowType.NORMAL ||
                type === Meta.WindowType.DIALOG || type === Meta.WindowType.MODAL_DIALOG;
            if (!applicationWindow || window.is_skip_taskbar())
                continue;
            let app = this.tracker.get_window_app(window);
            const classes = [window.get_wm_class(), window.get_wm_class_instance()]
                .filter(Boolean).map(value => value.toLowerCase());
            for (const id of this.pinIds()) {
                const pinnedApp = this.apps.lookup_app(id);
                const wmClass = pinnedApp?.get_app_info()?.get_string('StartupWMClass');
                if (wmClass && classes.includes(wmClass.toLowerCase())) {
                    app = pinnedApp;
                    break;
                }
            }
            const currentWorkspace = window.located_on_workspace(workspace);
            if (currentWorkspace)
                this.windowTargets.set(window, app?.get_id());
            if (!app || (this['only-active-workspace'] && !currentWorkspace))
                continue;
            const id = app.get_id();
            if (!groups.has(id))
                groups.set(id, { app, windows: [] });
            groups.get(id).windows.push(window);
        }
        return groups;
    }

    refresh() {
        const groups = this.windowGroups();
        const wanted = new Map();
        if (this['show-launcher'] || !this.pinIds().length)
            wanted.set('menu', { name: _('Applications') });
        const pins = this.pinIds();
        const pinned = new Set(pins);
        for (const id of pins) {
            const group = groups.get(id);
            const app = group?.app || this.apps.lookup_app(id);
            if (app)
                wanted.set(id, group || { app, windows: [] });
        }
        if (this['show-running']) {
            // Keep existing groups in place when the compositor changes window stacking.
            const order = new Set([...this.items.keys(), ...groups.keys()]);
            for (const id of order) {
                if (groups.has(id) && !pinned.has(id))
                    wanted.set(id, groups.get(id));
            }
        }
        if (!wanted.size)
            wanted.set('menu', { name: _('Applications') });
        if (this['show-home'])
            wanted.set('home', { icon: 'user-home', name: _('Home folders') });

        for (const [id, item] of this.items) {
            if (!wanted.has(id)) {
                if (this.popup.sourceActor === item.button) {
                    this.popup.close(false);
                    this.popup.sourceActor = this.dock;
                }
                if (this.draggingItem === item)
                    this.draggingItem = null;
                if (this.previewItem === item)
                    this.hidePreview();
                this.bouncingItems.delete(id);
                item.tooltip.destroy();
                item.button.destroy();
                this.items.delete(id);
            }
        }

        const size = this['icon-size'];
        const renderSize = this.zoom ? Math.round(size * this.maxZoomScale()) : size;
        const hasPinnedApps = pins.some(id => wanted.has(id));
        this.divider.hide();
        this.orderedEntries = [];
        for (const [id, model] of wanted) {
            const item = this.items.get(id) || this.createItem(id, model);
            item.model = model;
            item.draggable.inhibit = !pinned.has(id);
            if (hasPinnedApps && model.app && !pinned.has(id) && !this.divider.visible) {
                this.orderedEntries.push({ type: 'divider' });
                this.divider.show();
            }
            const useDockIcon = id === 'menu' || model.windows?.some(window =>
                window.get_wm_class_instance() === 'xlet-settings.py' && window.get_title() === 'CinnDock');
            if (item.size !== size || item.renderSize !== renderSize ||
                item.app !== model.app || item.useDockIcon !== useDockIcon) {
                item.icon?.destroy();
                item.useDockIcon = useDockIcon;
                item.icon = useDockIcon
                    ? new St.Icon({ gicon: this.launcherIcon, icon_size: renderSize })
                    : model.app
                        ? model.app.create_icon_texture(renderSize)
                        : new St.Icon({ icon_name: model.icon, icon_size: renderSize });
                item.icon.set_pivot_point(0.5, 1.0);
                item.icon.set_size(renderSize * global.ui_scale, renderSize * global.ui_scale);
                item.lastIconScale = 0;
                item.content.add_child(item.icon);
                item.content.set_child_below_sibling(item.icon, item.count);
                item.size = size;
                item.renderSize = renderSize;
                item.app = model.app;
            }
            let name = model.name || id;
            try {
                name = model.app ? model.app.get_name() || name : name;
            } catch (error) {
                name = String(id).replace(/[^a-zA-Z0-9 ._-]/g, '?');
            }
            if (item.name !== name) {
                try {
                    item.tooltip.set_text(name);
                    item.button.set_accessible_name(name);
                } catch (error) {
                    const fallback = String(id).replace(/[^a-zA-Z0-9 ._-]/g, '?');
                    item.tooltip.set_text(fallback);
                    item.button.set_accessible_name(fallback);
                }
                item.name = name;
            }
            const windows = model.windows || [];
            const bounce = this.bouncingItems.get(id);
            if (bounce && windows.length > bounce.baseWindowCount)
                bounce.stopping = true;
            item.button.change_style_pseudo_class('active-window', windows.includes(global.display.focus_window));
            this.orderedEntries.push({ type: 'item', item });
        }
        if (!this.zoom)
            this.resetZoomImmediate();
        this.positionDock();
        this.updateVisibility();
        this.updateIndicators();
        this.updatePreview();
        if (this.zoom && (this.pointerInDock() || this.zoomEnvelope > 0.001))
            this.ensureZoomLoop();
    }

    updateIndicators() {
        const workspace = global.workspace_manager.get_active_workspace();
        for (const item of this.items.values()) {
            const { app, windows = [] } = item.model;
            const open = windows.length > 0;
            const count = open && app ? Main.notificationDaemon.getNotificationCountForApp(app) : 0;
            const visible = windows.some(window => !window.minimized &&
                window.located_on_workspace(workspace) && window.showing_on_its_workspace());
            item.indicator.visible = open;
            const unread = count > 0;
            item.indicator.change_style_pseudo_class('unread', unread);
            const indicatorStyle = 'height: 4px; margin-bottom: 1px; border-radius: 2px; background-color: ' +
                (unread ? '#ff526b' : '#64aaff') + ';';
            if (item.indicatorStyle !== indicatorStyle) {
                item.indicatorStyle = indicatorStyle;
                item.indicator.set_style(indicatorStyle);
            }
            const indH = Math.round(4 * global.ui_scale);
            if (item.indicator.height !== indH)
                item.indicator.set_height(indH);
            const width = (visible || count > 0 ? 19 : 4) * global.ui_scale;
            if (!open) {
                item.indicator.remove_transition('width');
                item.indicator.width = 4 * global.ui_scale;
                item.indicatorWidth = undefined;
            } else if (item.indicatorWidth !== width) {
                if (item.indicatorWidth === undefined)
                    item.indicator.width = 4 * global.ui_scale;
                item.indicatorWidth = width;
                item.indicator.ease({ width, duration: 180, mode: Clutter.AnimationMode.EASE_OUT_CUBIC });
            }
            const badge = count > 99 ? '99+' : String(count);
            if (item.count.text !== badge)
                item.count.text = badge;
            const showBadge = this['show-count'] && count > 0;
            if (item.count.visible !== showBadge) {
                item.count.visible = showBadge;
                if (showBadge)
                    this.layoutDock();
            }
        }
    }

    updatePreview() {
        if (!this.preview)
            return;
        const [x, y] = global.get_pointer();
        const enabled = this['show-previews'] && this.visibleDock && !this.popup.isOpen && !this.draggingItem;
        const iconPx = this['icon-size'] * global.ui_scale;
        const item = enabled
            ? [...this.items.values()].find(candidate => {
                if (!candidate.model.windows?.length || !candidate.button.visible)
                    return false;
                const extraW = iconPx * ((candidate.mag || 1) - 1) * 1.18;
                const extraTop = Math.max(0, iconPx * ((candidate.mag || 1) - 1));
                const left = this.dock.x + candidate.button.x + candidate.button.translation_x - extraW / 2;
                const top = this.dock.y + candidate.button.y - extraTop;
                const width = candidate.button.width + extraW;
                const height = candidate.button.height + extraTop;
                return x >= left && x < left + width && y >= top && y < top + height;
            }) ?? null : null;
        if (enabled && !item && this.pointerInPreview(x, y))
            return;
        if (item !== this.previewItem) {
            this.hidePreview();
            if (!item)
                return;
            this.previewItem = item;
            item.tooltip.hide();
            item.tooltip.preventShow = true;
            this.previewTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 350, () => {
                this.previewTimer = 0;
                if (this.previewItem === item && this.visibleDock && this['show-previews'])
                    this.showPreview(item, item.model.windows);
                return GLib.SOURCE_REMOVE;
            });
        } else if (item && !this.previewTimer) {
            const windows = item.model.windows;
            if (!this.previewWindows || windows.length !== this.previewWindows.length ||
                windows.some((window, index) => window !== this.previewWindows[index]))
                this.showPreview(item, windows);
        }
    }

    showPreview(item, windows) {
        this.preview.destroy_all_children();
        this.previewWindows = [...windows];
        const monitor = Main.layoutManager.primaryMonitor;
        const scale = global.ui_scale;
        const cardWidth = 176 * scale;
        const limit = Math.max(1, Math.floor((monitor.width - 24 * scale) / (cardWidth + 10 * scale)));
        for (const window of windows.slice(0, limit)) {
            const actor = window.get_compositor_private();
            const overlay = new St.Widget({ layout_manager: new Clutter.FixedLayout() });
            const card = new St.BoxLayout({ vertical: true, width: cardWidth, style_class: 'cinndock-preview-card' });
            const frame = new St.Bin({ height: 104 * scale, x_fill: false, y_fill: false,
                x_align: St.Align.MIDDLE, y_align: St.Align.MIDDLE });
            if (actor?.get_texture()) {
                const [width, height] = actor.get_size();
                if (width > 0 && height > 0) {
                    const ratio = Math.min(cardWidth / width, 104 * scale / height);
                    frame.set_child(WindowUtils.getCloneOrContent(actor,
                        Math.round(width * ratio), Math.round(height * ratio)));
                }
            }
            if (!frame.child)
                frame.set_child(item.model.app.create_icon_texture(32 * scale));
            const title = new St.Label({ text: window.get_title() || item.name });
            title.clutter_text.ellipsize = imports.gi.Pango.EllipsizeMode.END;
            card.add_child(frame);
            card.add_child(title);
            const open = new St.Button({ child: card, reactive: true, can_focus: true,
                style_class: 'cinndock-preview-open' });
            open.connect('clicked', () => {
                this.hidePreview();
                Main.activateWindow(window, global.get_current_time());
            });
            const btnSize = Math.round(14 * scale);
            const makeControl = (styleClass, bg, hoverBg, label, enabled, onClick) => {
                const btn = new St.Button({
                    reactive: true,
                    can_focus: enabled,
                    track_hover: enabled,
                    style_class: styleClass
                });
                const baseBg = enabled ? bg : 'rgba(145, 148, 156, 0.52)';
                const applyBg = color => btn.set_style(
                    'padding: 0; margin: 0; border: 0; border-radius: 99px; ' +
                    'background-color: ' + color + '; width: ' + btnSize +
                    'px; height: ' + btnSize + 'px;'
                );
                applyBg(baseBg);
                btn.set_size(btnSize, btnSize);
                btn.set_accessible_name(label);
                if (enabled) {
                    btn.connect('enter-event', () => {
                        applyBg(hoverBg);
                        return Clutter.EVENT_PROPAGATE;
                    });
                    btn.connect('leave-event', () => {
                        applyBg(baseBg);
                        return Clutter.EVENT_PROPAGATE;
                    });
                    btn.connect('clicked', onClick);
                }
                return btn;
            };

            const canMinimize = !window.minimized &&
                (typeof window.can_minimize !== 'function' || window.can_minimize());
            const isMaximized = typeof window.get_maximized === 'function' &&
                window.get_maximized() === Meta.MaximizeFlags.BOTH;
            const canMaximize = isMaximized ||
                (typeof window.can_maximize !== 'function' || window.can_maximize());
            const canClose = typeof window.can_close !== 'function' || window.can_close();

            const minimize = makeControl(
                'cinndock-preview-minimize',
                '#ffbd2e',
                '#ffd059',
                _('Minimize'),
                canMinimize,
                () => {
                    this.hidePreview();
                    window.minimize();
                    this.queueRefresh();
                }
            );
            const fullscreen = makeControl(
                'cinndock-preview-fullscreen',
                '#28c940',
                '#4fe065',
                isMaximized ? _('Restore') : _('Maximize'),
                canMaximize,
                () => {
                    this.hidePreview();
                    if (isMaximized) {
                        window.unmaximize(Meta.MaximizeFlags.BOTH);
                    } else {
                        Main.activateWindow(window, global.get_current_time());
                        window.maximize(Meta.MaximizeFlags.BOTH);
                    }
                    this.queueRefresh();
                }
            );
            const close = makeControl(
                'cinndock-preview-close',
                '#ff6058',
                '#ff817a',
                _('Close'),
                canClose,
                () => {
                    this.hidePreview();
                    window.delete(global.get_current_time());
                    this.queueRefresh();
                }
            );

            const width = Math.round(cardWidth + 8 * scale);
            const [, preferredHeight] = open.get_preferred_height(width);
            const height = Math.round(preferredHeight);
            overlay.set_size(width, height);
            open.set_size(width, height);
            overlay.add_child(open);
            open.set_style('border-radius: 14px; padding: 4px;');
            const cornerSize = Math.round(86 * scale);
            const backplate = new St.Icon({ reactive: false, icon_size: cornerSize,
                gicon: new Gio.FileIcon({ file: Gio.File.new_for_path(GLib.build_filenamev([this.assetPath, 'preview-close-corner.svg'])) }) });
            backplate.set_size(cornerSize, cornerSize);
            backplate.set_position(width - cornerSize, 0);
            overlay.add_child(backplate);
            overlay.add_child(minimize);
            overlay.add_child(fullscreen);
            overlay.add_child(close);
            const btnY = Math.round(6 * scale);
            minimize.set_position(width - Math.round(62 * scale), btnY);
            fullscreen.set_position(width - Math.round(42 * scale), btnY);
            close.set_position(width - Math.round(22 * scale), btnY);
            this.preview.add_child(overlay);
        }
        if (windows.length > limit)
            this.preview.add_child(new St.Label({ text: '+' + (windows.length - limit), y_align: St.Align.MIDDLE }));
        this.preview.show();
        const [, width] = this.preview.get_preferred_width(-1);
        const [, height] = this.preview.get_preferred_height(width);
        const iconPx = this['icon-size'] * scale;
        const extraTop = Math.max(0, iconPx * ((item.mag || 1) - 1));
        const left = this.dock.x + item.button.x + item.button.translation_x;
        const x = Math.max(monitor.x, Math.min(monitor.x + monitor.width - width,
            left + (item.button.width - width) / 2));
        const anchorTop = Math.min(this.restTop, this.dock.y + item.button.y - extraTop);
        this.preview.set_position(Math.round(x), Math.round(anchorTop - height - 8 * scale));
        Main.layoutManager._chrome._queueUpdateRegions();
    }

    hidePreview() {
        if (this.previewTimer) {
            GLib.source_remove(this.previewTimer);
            this.previewTimer = 0;
        }
        if (this.previewItem)
            this.previewItem.tooltip.preventShow = false;
        this.previewItem = null;
        this.previewWindows = null;
        this.preview.hide();
        this.preview.destroy_all_children();
    }

    createItem(id, model) {
        const button = new St.Button({
            style_class: 'cinndock-button',
            style: 'margin: 0; padding: 0;',
            can_focus: true,
            track_hover: true,
            button_mask: St.ButtonMask.ONE | St.ButtonMask.TWO | St.ButtonMask.THREE,
            x_fill: true,
            y_fill: true
        });
        button.change_style_pseudo_class('utility', !model.app);
        const content = new St.Widget({ layout_manager: new Clutter.FixedLayout() });
        const indicatorSlot = new St.Bin({
            x_fill: false, y_fill: false, x_align: St.Align.MIDDLE, y_align: St.Align.END
        });
        const indicator = new St.Widget({
            style_class: 'cinndock-indicator',
            style: 'height: 4px; margin-bottom: 1px; border-radius: 2px; background-color: #64aaff;',
            x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.END
        });
        indicator.set_height(Math.round(4 * global.ui_scale));
        const count = new St.Label({
            style_class: 'cinndock-count',
            visible: false
        });
        indicatorSlot.set_child(indicator);
        content.add_child(indicatorSlot);
        content.add_child(count);
        button.set_child(content);
        this.dock.add_child(button);
        const tooltip = new Tooltips.Tooltip(button, '');
        const item = { id, model, button, content, icon: null, indicatorSlot, indicator, count, tooltip, mag: 1 };
        button._delegate = {
            dock: this,
            id,
            getDragActor: () => {
                const actor = new Clutter.Clone({ source: item.icon || button });
                const px = this['icon-size'] * global.ui_scale;
                actor.set_size(px, px);
                return actor;
            },
            getDragActorSource: () => item.icon || button,
        };
        const draggable = DND.makeDraggable(button);
        item.draggable = draggable;
        draggable.connect('drag-begin', () => {
            this.hidePreview();
            this.draggingItem = item;
            tooltip.hide();
            tooltip.preventShow = true;
            this.popup.close(false);
            this.ensureZoomLoop();
        });
        draggable.connect('drag-end', () => {
            if (this.draggingItem === item)
                this.draggingItem = null;
            tooltip.preventShow = false;
            button.sync_hover();
            this.ensureZoomLoop();
        });
        this.items.set(id, item);
        button.connect('notify::hover', () => {
            this.ensureZoomLoop();
            this.updatePreview();
        });
        button.connect('button-press-event', (_actor, event) => {
            if (event.get_button() === 3) {
                this.openItem(item, true);
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
        button.connect('clicked', (_actor, mouseButton) => {
            if (mouseButton !== 3 && !this.draggingItem)
                this.activate(item, mouseButton);
        });
        return item;
    }

    handleDragOver(source) {
        return source?.dock === this && this.pinIds().includes(source.id)
            ? DND.DragMotionResult.MOVE_DROP : DND.DragMotionResult.CONTINUE;
    }

    acceptDrop(source, _actor, x) {
        const pins = this.pinIds();
        if (source?.dock !== this || !pins.includes(source.id))
            return false;

        const others = pins.filter(id => id !== source.id);
        const [dockLeft] = this.dock.get_transformed_position();
        const destination = others.findIndex(id => {
            const button = this.items.get(id)?.button;
            if (!button)
                return false;
            const [left] = button.get_transformed_position();
            return dockLeft + x < left + button.width / 2;
        });
        others.splice(destination < 0 ? others.length : destination, 0, source.id);
        if (others.some((id, index) => id !== pins[index]))
            this.savePins(others);
        return true;
    }

    ensureZoomLoop() {
        if (this.zoomTimeline)
            return;
        if (!this.zoom && this.zoomEnvelope === 0)
            return;
        if (!this.pointerInDock() && this.zoomEnvelope === 0)
            return;
        this.setZoomExpanded(true);
        this.lastZoomTick = GLib.get_monotonic_time();
        this.zoomTimeline = new Clutter.Timeline({ duration: 1000, repeat_count: -1 });
        this.zoomTimelineId = this.zoomTimeline.connect('new-frame', () => {
            if (!this.stepZoom())
                this.stopZoomLoop();
        });
        this.zoomTimeline.start();
    }

    stopZoomLoop() {
        if (this.zoomTimeline) {
            const tl = this.zoomTimeline;
            const id = this.zoomTimelineId;
            this.zoomTimeline = null;
            this.zoomTimelineId = 0;
            if (id)
                tl.disconnect(id);
            tl.stop();
        }
        this.zoomEnvelope = 0;
        for (const item of this.items.values()) {
            item.mag = 1;
            item.lastDx = undefined;
            item.lastIconScale = 0;
            item.lastCountX = undefined;
            item.lastCountY = undefined;
            item.button.translation_x = 0;
            item.count.translation_x = 0;
            item.count.translation_y = 0;
        }
        this.lastDivDx = 0;
        this.divider.translation_x = 0;
        this.lastPillScaleX = 1;
        this.pill.scale_x = 1;
        this.setZoomExpanded(false);
        this.applyZoomTransforms();
        this.queueIconGeometry();
    }

    resetZoomImmediate() {
        this.stopZoomLoop();
        this.layoutDock();
    }

    stepZoom() {
        const now = GLib.get_monotonic_time();
        const dt = Math.min(0.05, Math.max(0.001, (now - this.lastZoomTick) / 1000000));
        this.lastZoomTick = now;

        const [x, y] = global.get_pointer();
        const active = Boolean(
            this.zoom &&
            this.visibleDock &&
            !this.fullscreenSuspended &&
            !this.draggingItem &&
            !this.popup.isOpen &&
            this.pointerInDock([x, y])
        );

        const targetEnvelope = active ? 1 : 0;
        const envTau = active ? 0.06 : 0.085;
        this.zoomEnvelope += (targetEnvelope - this.zoomEnvelope) * (1 - Math.exp(-dt / envTau));
        if (Math.abs(targetEnvelope - this.zoomEnvelope) < 0.002)
            this.zoomEnvelope = targetEnvelope;

        const scale = global.ui_scale;
        const size = this['icon-size'];
        const gap = Math.max(0, this.spacing) * scale;
        const baseButtonW = (size + 12) * scale;
        const radius = (baseButtonW + gap) * 2.55;
        const maxBoost = this.maxZoomScale() - 1;
        const itemTau = active ? 0.038 : 0.07;
        const alpha = 1 - Math.exp(-dt / itemTau);

        let moving = this.zoomEnvelope > 0 && this.zoomEnvelope < 1;
        const entries = this.orderedEntries || [];
        for (let i = 0; i < entries.length; i++) {
            const entry = entries[i];
            if (entry.type === 'divider')
                continue;
            const item = entry.item;
            let wave = 0;
            if (active && this.zoomEnvelope > 0) {
                const dist = Math.abs(x - item.restCenterX);
                if (dist < radius)
                    wave = 0.5 * (1 + Math.cos(Math.PI * dist / radius));
            }
            const targetMag = 1 + this.zoomEnvelope * maxBoost * wave;
            const current = item.mag || 1;
            const next = current + (targetMag - current) * alpha;
            if (Math.abs(targetMag - next) < 0.0015) {
                item.mag = targetMag;
            } else {
                item.mag = next;
                moving = true;
            }
            if (item.mag > 1.0015)
                moving = true;
        }

        if (!active && this.zoomEnvelope === 0 && !moving)
            return false;

        this.applyZoomTransforms();
        return true;
    }

    startBounce(item) {
        if (!item?.icon)
            return;
        this.bouncingItems.set(item.id, {
            startUs: GLib.get_monotonic_time(),
            baseWindowCount: (item.model.windows || []).length,
            stopping: false
        });
        if (this.bounceTimeline)
            return;
        this.bounceTimeline = new Clutter.Timeline({ duration: 1000, repeat_count: -1 });
        this.bounceTimelineId = this.bounceTimeline.connect('new-frame', () => {
            if (!this.stepBounce())
                this.stopBounceLoop();
        });
        this.bounceTimeline.start();
    }

    stopBounceLoop() {
        if (this.bounceTimeline) {
            const tl = this.bounceTimeline;
            const id = this.bounceTimelineId;
            this.bounceTimeline = null;
            this.bounceTimelineId = 0;
            if (id)
                tl.disconnect(id);
            tl.stop();
        }
        for (const item of this.items.values()) {
            if (item.icon)
                item.icon.translation_y = 0;
        }
    }

    stepBounce() {
        const now = GLib.get_monotonic_time();
        const iconPx = this['icon-size'] * global.ui_scale;
        const jumpH = Math.round(iconPx * 0.56);
        const cycle = 0.72;
        for (const [id, state] of this.bouncingItems) {
            const item = this.items.get(id);
            if (!item?.icon || this.fullscreenSuspended) {
                if (item?.icon)
                    item.icon.translation_y = 0;
                this.bouncingItems.delete(id);
                continue;
            }
            const elapsed = (now - state.startUs) / 1000000;
            if (elapsed >= 12)
                state.stopping = true;
            const phase = elapsed % cycle;
            let y = 0;
            if (phase < 0.34) {
                const p = phase / 0.34;
                y = -jumpH * 4 * p * (1 - p);
            } else if (phase < 0.56) {
                const p = (phase - 0.34) / 0.22;
                y = -jumpH * 0.36 * 4 * p * (1 - p);
            }
            if (state.stopping && y === 0) {
                item.icon.translation_y = 0;
                this.bouncingItems.delete(id);
                continue;
            }
            item.icon.translation_y = y;
        }
        return this.bouncingItems.size > 0;
    }

    activate(item, mouseButton) {
        const { app, windows } = item.model;
        if (!app || (mouseButton !== 2 && windows.length > 1)) {
            this.openItem(item, false);
            return;
        }
        if (mouseButton === 2 || windows.length === 0) {
            this.startBounce(item);
            app.open_new_window(-1);
            return;
        }
        const window = windows[0];
        if (window === global.display.focus_window && !window.minimized)
            window.minimize();
        else
            Main.activateWindow(window, global.get_current_time());
    }

    openItem(item, contextMenu) {
        this.hidePreview();
        if (this.popup.isOpen && this.popup.sourceActor === item.button) {
            this.popup.close();
            return;
        }
        this.popup.close(false);
        this.popup.removeAll();
        this.popup.sourceActor = item.button;
        let search;
        if (item.id === 'menu')
            search = this.populateLauncher(contextMenu);
        else if (item.id === 'home')
            this.populateHome();
        else
            this.populateWindows(item, contextMenu);
        this.popup.open();
        this.ensureZoomLoop();
        if (search)
            search.grab_key_focus();
    }

    populateWindows(item, contextMenu) {
        const { app, windows } = item.model;
        const pins = this.pinIds();
        const index = pins.indexOf(item.id);
        for (const window of windows) {
            this.popup.addAction(window.get_title() || app.get_name(),
                () => {
                    if (item.model.windows.includes(window))
                        Main.activateWindow(window, global.get_current_time());
                });
        }
        if (!contextMenu)
            return;
        if (windows.length)
            this.popup.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this.popup.addAction(_('New window'), () => {
            this.startBounce(item);
            app.open_new_window(-1);
        });
        if (index >= 0) {
            this.popup.addAction(_('Unpin'), () => this.savePins(pins.filter(id => id !== item.id)));
            if (index > 0)
                this.popup.addAction(_('Move left'), () => this.movePin(pins, index, -1));
            if (index < pins.length - 1)
                this.popup.addAction(_('Move right'), () => this.movePin(pins, index, 1));
        } else if (this.apps.lookup_app(item.id)) {
            this.popup.addAction(_('Pin'), () => this.pin(item.id));
        }
        this.popup.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this.popup.addAction(_('Configure dock…'), () => this.configureApplet());
        if (windows.length)
            this.popup.addAction(_('Close windows'), () => {
                for (const window of item.model.windows)
                    window.delete(global.get_current_time());
            });
    }

    movePin(pins, index, offset) {
        const [id] = pins.splice(index, 1);
        pins.splice(index + offset, 0, id);
        this.savePins(pins);
    }

    pin(id) {
        this.savePins([...new Set([...this.pinIds(), id])]);
    }

    savePins(ids) {
        this.pins = ids;
        this.queueRefresh();
    }

    populateLauncher(pinMode) {
        const entries = Gio.AppInfo.get_all().filter(app =>
            app.get_id() && app.should_show() && this.apps.lookup_app(app.get_id()));
        entries.sort((a, b) => a.get_display_name().localeCompare(b.get_display_name()));

        const searchRow = new PopupMenu.PopupMenuItem('', { reactive: false, activate: false });
        const search = new St.Entry({
            style_class: 'cinndock-search',
            hint_text: pinMode ? _('Find and pin an application') : _('Find an application'),
            can_focus: true,
            x_expand: true
        });
        searchRow.addActor(search, { expand: true });
        this.popup.addMenuItem(searchRow);
        const results = new PopupMenu.PopupMenuSection();
        this.popup.addMenuItem(results);

        const update = () => {
            results.removeAll();
            const query = search.get_text().trim().toLowerCase();
            const matches = entries.filter(app =>
                (app.get_display_name() + ' ' + app.get_id()).toLowerCase().includes(query));
            for (const entry of matches.slice(0, 8)) {
                const id = entry.get_id();
                const application = this.apps.lookup_app(id);
                if (!application)
                    continue;
                const row = new PopupMenu.PopupMenuItem('');
                row.addActor(application.create_icon_texture(22));
                row.addActor(new St.Label({ text: entry.get_display_name() }), { expand: true });
                results.addMenuItem(row);
                row.connect('activate', () => {
                    if (pinMode) {
                        this.pin(id);
                    } else {
                        const existing = this.items.get(id);
                        if (existing)
                            this.startBounce(existing);
                        application.activate();
                    }
                    this.popup.close();
                });
            }
            if (!matches.length)
                results.addMenuItem(new PopupMenu.PopupMenuItem(_('No applications found'), { reactive: false }));
            else if (matches.length > 8)
                results.addMenuItem(new PopupMenu.PopupMenuItem(_('Enter a name to search'), { reactive: false }));
        };
        search.clutter_text.connect('text-changed', update);
        update();
        if (!pinMode)
            this.popup.addAction(_('Pin application…'), () => {
                if (this.pendingPinMenu)
                    return;
                this.pendingPinMenu = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                    this.pendingPinMenu = 0;
                    const item = this.items.get('menu') || { id: 'menu', button: this.dock };
                    this.openItem(item, true);
                    return GLib.SOURCE_REMOVE;
                });
            });
        return search;
    }

    populateHome() {
        const folders = [
            [_('Home'), GLib.get_home_dir()],
            [_('Documents'), GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DOCUMENTS)],
            [_('Downloads'), GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DOWNLOAD)],
            [_('Pictures'), GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_PICTURES)],
            [_('Music'), GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_MUSIC)],
            [_('Videos'), GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_VIDEOS)]
        ];
        for (const [name, path] of folders) {
            if (path && GLib.file_test(path, GLib.FileTest.IS_DIR)) {
                this.popup.addAction(name, () => {
                    const uri = Gio.File.new_for_path(path).get_uri();
                    Gio.AppInfo.launch_default_for_uri(uri, global.create_app_launch_context());
                });
            }
        }
    }

    on_applet_removed_from_panel() {
        if (this.pendingRefresh)
            GLib.source_remove(this.pendingRefresh);
        if (this.pendingPinMenu)
            GLib.source_remove(this.pendingPinMenu);
        if (this.pendingGeometry)
            GLib.source_remove(this.pendingGeometry);
        if (this.pointerTimer)
            GLib.source_remove(this.pointerTimer);
        this.bouncingItems.clear();
        this.stopBounceLoop();
        if (this.zoomTimeline) {
            const tl = this.zoomTimeline;
            const id = this.zoomTimelineId;
            this.zoomTimeline = null;
            this.zoomTimelineId = 0;
            if (id)
                tl.disconnect(id);
            tl.stop();
        }
        this.dock.remove_transition('translation-y');
        this.hidePreview();
        Main.layoutManager.removeChrome(this.preview);
        this.preview.destroy();
        this.preview = null;
        for (const [object, id] of this.connections)
            object.disconnect(id);
        for (const [window, ids] of this.windowConnections)
            ids.forEach(id => window.disconnect(id));
        for (const item of this.items.values())
            item.tooltip.destroy();
        this.items.clear();
        for (const window of (this.windowTargets || new Map()).keys())
            window.set_icon_geometry(null);
        this.popup.close(false);
        this.popup.sourceActor = this.dock;
        this.popup.destroy();
        this.clearReservedSpace();
        Main.layoutManager.removeChrome(this.dock);
        this.dock.destroy();
        this.settings.finalize();
    }
}

function main(metadata, orientation, panelHeight, instanceId) {
    return new CinnDock(metadata, orientation, panelHeight, instanceId);
}
