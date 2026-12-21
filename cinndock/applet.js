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
        this.draggingItem = null;
        this.visibleDock = null;
        this.lastPointerContact = 0;
        this.fullscreenSuspended = false;
        this.launcherIcon = new Gio.FileIcon({ file: Gio.File.new_for_path(metadata.path + '/icon-cutout.png') });

        this.actor.hide();
        this.dock = new St.BoxLayout({ style_class: 'cinndock', reactive: true });
        this.divider = new St.Widget({
            style_class: 'cinndock-divider', y_align: Clutter.ActorAlign.CENTER
        });
        this.dock.add_child(this.divider);
        this.dock._delegate = this;
        Main.layoutManager.addChrome(this.dock, { visibleInFullscreen: false });
        this.dock.connect('leave-event', () => {
            this.resetStaleZoom();
            return Clutter.EVENT_PROPAGATE;
        });
        this.preview = new St.BoxLayout({ style_class: 'cinndock-preview', reactive: true, visible: false });
        this.preview.set_style('padding: 5px; spacing: 6px; border-radius: 16px; ' +
            'border: 1px solid rgba(220,220,230,0.25); background-color: rgba(22,24,31,0.78);');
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
        this.dock.connect('button-press-event', (_actor, event) => {
            if (event.get_button() !== 3)
                return Clutter.EVENT_PROPAGATE;
            this.openItem({ id: 'menu', button: this.dock }, false);
            return Clutter.EVENT_STOP;
        });

        this.settings = new Settings.AppletSettings(this, metadata.uuid, instanceId);
        for (const key of ['pins', 'visibility-mode', 'icon-size', 'spacing', 'zoom', 'only-active-workspace',
            'show-running', 'show-home', 'show-count', 'show-launcher', 'show-previews', 'corner-radius']) {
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
            this.centerAllocatedDock();
            this.queueIconGeometry();
        });
        this.refresh();
        this.pointerTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 100, () => {
            this.updateVisibility();
            this.updateIndicators();
            this.resetStaleZoom();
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

    positionDock() {
        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor)
            return;
        const scale = global.ui_scale;
        const [, width] = this.dock.get_preferred_width(-1);
        const height = Math.max(54, this['icon-size'] + 26) * scale;
        this.dock.set_height(height);
        this.dock.set_position(
            Math.round(monitor.x + (monitor.width - width) / 2),
            Math.round(monitor.y + monitor.height - height - 8 * scale)
        );
        this.hiddenOffset = height + 10 * scale;
        if (!this.dock.visible)
            this.dock.translation_y = this.hiddenOffset;
        this.updateReservedSpace(monitor);
        this.queueIconGeometry();
    }

    centerAllocatedDock() {
        const monitor = Main.layoutManager.primaryMonitor;
        const width = this.dock.get_width();
        if (!monitor || !width)
            return;
        const x = Math.round(monitor.x + (monitor.width - width) / 2);
        if (this.dock.x !== x)
            this.dock.set_x(x);
    }

    pointerInPreview(x, y) {
        if (!this.preview?.visible || !this.previewItem)
            return false;
        const [px, py] = this.preview.get_transformed_position();
        const [pw, ph] = this.preview.get_transformed_size();
        const [bx, by] = this.previewItem.button.get_transformed_position();
        const [bw, bh] = this.previewItem.button.get_transformed_size();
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
        const top = Math.max(monitor.y, this.dock.y - 4 * global.ui_scale);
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
                this.dock.change_style_pseudo_class('glass', false);
                this.visibleDock = false;
                for (const item of this.items.values())
                    this.zoomItem(item, false);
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

        const [left, top] = this.dock.get_position();
        const [, width] = this.dock.get_preferred_width(-1);
        const bottom = monitor.y + monitor.height;
        const inDockColumn = x >= left && x < left + width;
        const atEdge = inDockColumn && y >= bottom - 4 * global.ui_scale && y < bottom;
        const overDock = this.visibleDock === true && inDockColumn && y >= top && y < bottom;
        const now = GLib.get_monotonic_time();
        if (atEdge || overDock)
            this.lastPointerContact = now;

        const mode = this['visibility-mode'];
        const revealed = atEdge || overDock || this.pointerInPreview(x, y) || now - this.lastPointerContact < 230000 ||
            this.popup.isOpen || this.draggingItem !== null;
        const show = mode === 'always' || revealed ||
            (mode !== 'auto' && !monitor.inFullscreen &&
                !this.isCoveredByWindow(left, top, left + width, top + this.dock.height));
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
        this.dock.change_style_pseudo_class('glass', false);
        if (!show) {
            this.hidePreview();
            for (const item of this.items.values())
                this.zoomItem(item, false);
        }
        if (initial) {
            this.dock.translation_y = show ? 0 : this.hiddenOffset;
            this.dock.visible = show;
            this.dock.change_style_pseudo_class('glass', show);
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
                this.dock.change_style_pseudo_class('glass', show);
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
                item.tooltip.destroy();
                item.button.destroy();
                this.items.delete(id);
            }
        }

        const size = this['icon-size'];
        this.dock.set_style('spacing: ' + this.spacing + 'px; border-radius: ' + this['corner-radius'] + 'px;');
        const hasPinnedApps = pins.some(id => wanted.has(id));
        this.divider.hide();
        let position = 0;
        for (const [id, model] of wanted) {
            const item = this.items.get(id) || this.createItem(id, model);
            item.model = model;
            item.draggable.inhibit = !pinned.has(id);
            if (hasPinnedApps && model.app && !pinned.has(id) && !this.divider.visible) {
                this.dock.set_child_at_index(this.divider, position++);
                this.divider.show();
            }
            const useDockIcon = id === 'menu' || model.windows?.some(window =>
                window.get_wm_class_instance() === 'xlet-settings.py' && window.get_title() === 'CinnDock');
            if (item.size !== size || item.app !== model.app || item.useDockIcon !== useDockIcon) {
                item.icon?.destroy();
                item.zoomTarget = undefined;
                item.useDockIcon = useDockIcon;
                item.icon = useDockIcon
                    ? new St.Icon({ gicon: this.launcherIcon, icon_size: size })
                    : model.app
                        ? model.app.create_icon_texture(size)
                        : new St.Icon({ icon_name: model.icon, icon_size: size });
                item.icon.set_pivot_point(0.5, 0.5);
                item.iconBin.set_child(item.icon);
                item.button.set_style('min-width: ' + (size + 12) + 'px;');
                item.size = size;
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
            item.button.change_style_pseudo_class('active-window', windows.includes(global.display.focus_window));
            this.dock.set_child_at_index(item.button, position++);
            this.zoomItem(item);
        }
        this.positionDock();
        this.updateVisibility();
        this.updateIndicators();
        this.updatePreview();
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
            item.indicator.change_style_pseudo_class('unread', count > 0);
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
            item.count.visible = this['show-count'] && count > 0;
        }
    }

    updatePreview() {
        if (!this.preview)
            return;
        const [x, y] = global.get_pointer();
        const enabled = this['show-previews'] && this.visibleDock && !this.popup.isOpen && !this.draggingItem;
        const item = enabled
            ? [...this.items.values()].find(candidate => {
                if (!candidate.button.hover || !candidate.model.windows?.length)
                    return false;
                const [left, top] = candidate.button.get_transformed_position();
                const [width, height] = candidate.button.get_transformed_size();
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
            const closeIcon = new St.Icon({ icon_name: 'window-close-symbolic',
                icon_size: Math.round(10 * scale), style: 'color: #45100d;' });
            const close = new St.Button({ child: closeIcon, reactive: true, can_focus: true,
                style_class: 'cinndock-preview-close' });
            close.set_style('padding: 0; margin: 0; border: 0; border-radius: 99px; ' +
                'background-color: #ff6058; width: ' + Math.round(18 * scale) +
                'px; height: ' + Math.round(18 * scale) + 'px;');
            close.set_size(Math.round(18 * scale), Math.round(18 * scale));
            const width = Math.round(cardWidth + 8 * scale);
            const [, preferredHeight] = open.get_preferred_height(width);
            const height = Math.round(preferredHeight);
            overlay.set_size(width, height);
            open.set_size(width, height);
            close.connect('clicked', () => {
                this.hidePreview();
                window.delete(global.get_current_time());
                this.queueRefresh();
            });
            overlay.add_child(open);
            open.set_style('border-radius: 14px; padding: 4px;');
            const cornerSize = Math.round(40 * scale);
            const backplate = new St.Icon({ reactive: false, icon_size: cornerSize,
                gicon: new Gio.FileIcon({ file: Gio.File.new_for_path(GLib.build_filenamev([this.assetPath, 'preview-close-corner.svg'])) }) });
            backplate.set_size(cornerSize, cornerSize);
            backplate.set_position(width - cornerSize, 0);
            overlay.add_child(backplate);
            overlay.add_child(close);
            close.set_position(width - Math.round(23 * scale), Math.round(5 * scale));
            this.preview.add_child(overlay);
        }
        if (windows.length > limit)
            this.preview.add_child(new St.Label({ text: '+' + (windows.length - limit), y_align: St.Align.MIDDLE }));
        this.preview.show();
        const [, width] = this.preview.get_preferred_width(-1);
        const [, height] = this.preview.get_preferred_height(width);
        const [left] = item.button.get_transformed_position();
        const x = Math.max(monitor.x, Math.min(monitor.x + monitor.width - width,
            left + (item.button.width - width) / 2));
        this.preview.set_position(Math.round(x), Math.round(this.dock.y - height - 8 * scale));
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
            can_focus: true,
            track_hover: true,
            button_mask: St.ButtonMask.ONE | St.ButtonMask.TWO | St.ButtonMask.THREE
        });
        button.change_style_pseudo_class('utility', !model.app);
        const content = new St.BoxLayout({ vertical: true });
        const iconArea = new St.Widget({ layout_manager: new Clutter.BinLayout(), x_expand: true });
        const indicatorSlot = new St.Bin({
            x_fill: false, y_fill: false, x_align: St.Align.MIDDLE, y_align: St.Align.END,
            style: 'min-height: 5px;',
        });
        const iconBin = new St.Bin({
            x_align: St.Align.MIDDLE, y_align: St.Align.MIDDLE, x_fill: false, y_fill: false
        });
        const indicator = new St.Widget({
            style_class: 'cinndock-indicator',
            x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.END
        });
        const count = new St.Label({
            style_class: 'cinndock-count',
            x_align: Clutter.ActorAlign.END, y_align: Clutter.ActorAlign.START
        });
        iconArea.add_child(iconBin);
        iconArea.add_child(count);
        indicatorSlot.set_child(indicator);
        content.add_child(iconArea);
        content.add_child(indicatorSlot);
        button.set_child(content);
        this.dock.add_child(button);
        const tooltip = new Tooltips.Tooltip(button, '');
        button._delegate = {
            dock: this,
            id,
            getDragActor: () => new Clutter.Clone({ source: iconBin }),
            getDragActorSource: () => iconBin,
        };
        const draggable = DND.makeDraggable(button);
        const item = { id, model, button, iconBin, indicator, count, tooltip, draggable };
        draggable.connect('drag-begin', () => {
            this.hidePreview();
            this.draggingItem = item;
            tooltip.hide();
            tooltip.preventShow = true;
            this.popup.close(false);
            this.resetStaleZoom();
        });
        draggable.connect('drag-end', () => {
            if (this.draggingItem === item)
                this.draggingItem = null;
            tooltip.preventShow = false;
            button.sync_hover();
            this.zoomItem(item);
        });
        this.items.set(id, item);
        button.connect('notify::hover', () => {
            this.zoomItem(item);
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

    resetStaleZoom() {
        const [x, y] = global.get_pointer();
        for (const item of this.items.values()) {
            if (item.zoomTarget !== 1.28)
                continue;
            const [left, top] = item.button.get_transformed_position();
            const [width, height] = item.button.get_transformed_size();
            if (this.draggingItem || this.popup.isOpen || x < left || x >= left + width ||
                y < top || y >= top + height)
                this.zoomItem(item, false);
        }
    }

    zoomItem(item, hovered = item.button.hover) {
        if (!item.icon)
            return;
        const scale = hovered && this.zoom && !this.draggingItem && !this.popup.isOpen ? 1.28 : 1;
        if (item.zoomTarget === scale)
            return;
        item.zoomTarget = scale;
        item.icon.remove_transition('scale-x');
        item.icon.remove_transition('scale-y');
        item.icon.ease({ scale_x: scale, scale_y: scale, duration: 135 });
    }

    activate(item, mouseButton) {
        const { app, windows } = item.model;
        if (!app || (mouseButton !== 2 && windows.length > 1)) {
            this.openItem(item, false);
            return;
        }
        if (mouseButton === 2 || windows.length === 0) {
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
        this.popup.addAction(_('New window'), () => app.open_new_window(-1));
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
                    if (pinMode)
                        this.pin(id);
                    else
                        application.activate();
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
