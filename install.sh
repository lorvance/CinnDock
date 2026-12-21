#!/usr/bin/env bash
# SPDX-License-Identifier: MPL-2.0
set -euo pipefail
src="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
data="${XDG_DATA_HOME:-$HOME/.local/share}"
uuid="cinndock"
target="$data/cinnamon/applets/$uuid"
mkdir -p "$data/cinnamon/applets" "$data/locale/ru/LC_MESSAGES"
if [[ -e "$target" ]]; then
    backup="$data/cinndock-backups/$uuid-$(date +%Y%m%d-%H%M%S)-$$"
    mkdir -p "$(dirname "$backup")"
    cp -a "$target" "$backup"
    printf 'Backup: %s\n' "$backup"
    rm -rf -- "$target"
fi
cp -a "$src/$uuid" "$target"
cp "$src/locale/ru/LC_MESSAGES/$uuid.mo" "$data/locale/ru/LC_MESSAGES/"
printf 'Installed CinnDock. Enable it in Cinnamon Settings → Applets.\n'
