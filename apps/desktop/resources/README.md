# Scope icon

The Scope icon is an open window with a blue breeze on a pale sky-blue tile (`#D8ECF7`). The tile uses the standard macOS continuous rounded-rectangle mask at 824×824 px centred on a transparent 1024×1024 px canvas (100 px padding on every side, no outer outline or stray pixels) so it stays opaque on both light and dark backgrounds and displays without a system frame on macOS 26+.

| File             | Use                                                                                                                                        |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `icon.png`       | 1024px artwork for unpackaged Electron Dock launches, the window icon, and repository README.                                              |
| `icon-small.png` | 1024px compact master without the circle, for 16px and 32px icons.                                                                         |
| `icon.icns`      | Mac icon archive with standard and Retina representations from 16px through 1024px. The two smallest logical sizes use the compact master. |
| `icon.ico`       | Windows icon archive from 16px through 256px, trimmed to the tile. Sizes up to 32px use the compact master, sharpened for the title bar.   |

Packaged `Scope.app` builds use the bundled `icon.icns` from the local [packaging command](../../../tools/package-desktop.ts) without calling `app.dock.setIcon`. Unpackaged checkout launches on macOS set `icon.png` through [Electron's Dock API](https://www.electronjs.org/docs/latest/api/dock#dockseticonimage-macos) so they do not show the default Electron icon. On Windows the window and the packaged `Scope.exe` use `icon.ico`.

## Export the Mac archive

Run from the repository root on macOS. The PNG files are the masters.

```sh
mkdir -p .scope-dev/Scope.iconset
for scope_icon_size in 16 32 128 256 512; do
  scope_icon_source=apps/desktop/resources/icon.png
  if [ "$scope_icon_size" -le 32 ]; then
    scope_icon_source=apps/desktop/resources/icon-small.png
  fi
  sips -z "$scope_icon_size" "$scope_icon_size" "$scope_icon_source" \
    --out ".scope-dev/Scope.iconset/icon_${scope_icon_size}x${scope_icon_size}.png"
  scope_icon_retina=$((scope_icon_size * 2))
  sips -z "$scope_icon_retina" "$scope_icon_retina" "$scope_icon_source" \
    --out ".scope-dev/Scope.iconset/icon_${scope_icon_size}x${scope_icon_size}@2x.png"
done
iconutil -c icns .scope-dev/Scope.iconset -o apps/desktop/resources/icon.icns
```
