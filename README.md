# CinnDock

A macOS-inspired dock applet for Cinnamon, with pinned applications, window previews, icon magnification, drag-and-drop ordering and configurable visibility.

## Installation

Requires Cinnamon. From this directory run:

```bash
./install.sh
```

Then open **Cinnamon Settings → Applets**, select **CinnDock** and add it. Remove any other dock from the panel first to avoid displaying two docks.

The interface defaults to English. Russian translations are installed alongside the applet and selected by the system locale. To update the translation, edit `po/ru.po` and rebuild the catalog with:

```bash
msgfmt po/ru.po -o locale/ru/LC_MESSAGES/cinndock.mo
```

## Usage

Right-click the dock to configure it or pin an application. Drag pinned icons to reorder them. Hover over an app to preview its windows, then click a preview to activate or close it. Fullscreen windows suspend the dock until fullscreen ends.

## License

CinnDock is licensed under the Mozilla Public License 2.0 (MPL-2.0). See LICENSE.

CinnDock is an independent Cinnamon dock applet.

---

## Установка на русском

Запустите `./install.sh`, затем добавьте CinnDock через **Системные настройки → Апплеты**. Перед добавлением уберите другие доки с панели, чтобы избежать дублирования. Русский язык выбирается по локали системы.
