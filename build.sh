#!/usr/bin/env bash
# Builds everything into dist/. Needs: python3, Go 1.22+, Node 20+, zip.
set -euo pipefail
cd "$(dirname "$0")"
rm -rf dist && mkdir -p dist

# 1. Browser version (single HTML file) and the page the apps show
python3 tools/build_page.py "dist/H3VR2 Save Editor.html" desktop/page.html lite/page.html

# 2. Lite exe (small; opens in an Edge/Chrome app window)
(cd lite && GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go build -trimpath -ldflags "-s -w -H windowsgui" -o "../dist/H3VR2 Save Editor Lite.exe" .)

# 3. Desktop app (Electron, own window)
(cd desktop && npm_config_platform=win32 npm_config_arch=x64 npm install --no-audit --no-fund)
APP="dist/app/H3VR2 Save Editor"; mkdir -p "$APP/resources/app"
cp -r desktop/node_modules/electron/dist/. "$APP/"
mv "$APP/electron.exe" "$APP/H3VR2 Save Editor.exe"; rm -f "$APP/resources/default_app.asar"
cp desktop/{main.js,server.js,page.html,icon.png} "$APP/resources/app/"
printf '{"name":"h3vr2-save-editor","productName":"H3VR2 Save Editor","version":"2.3.0","main":"main.js","license":"MIT"}\n' > "$APP/resources/app/package.json"
cp LICENSE "$APP/LICENSE-h3vr2-save-editor.txt"
node tools/set_icon.js "$APP/H3VR2 Save Editor.exe" desktop/icon.ico 2.3.0

# 4. Single-file exe: the desktop app packed inside a small launcher
(cd dist/app && zip -q -r -9 ../../launcher/app.zip "H3VR2 Save Editor")
(cd launcher && GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go build -trimpath -ldflags "-s -w -H windowsgui" -o "../dist/H3VR2 Save Editor.exe" .)
node tools/set_icon.js "dist/H3VR2 Save Editor.exe" desktop/icon.ico 2.3.0
(cd dist && zip -q -0 "H3VR2-Save-Editor-single.zip" "H3VR2 Save Editor.exe")
echo "Done. Upload dist/H3VR2-Save-Editor-single.zip (and the Lite exe / HTML) to a GitHub release."
