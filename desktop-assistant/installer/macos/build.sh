#!/bin/bash
# Internal launcher only. The reviewed runtime is a separate, device-bound download.
set -euo pipefail
export COPYFILE_DISABLE=1
here="$(cd "$(dirname "$0")" && pwd -P)"
assistant="$(cd "$here/../.." && pwd -P)"
destination="$(cd "$1" && pwd -P)/Xiaoxiang-Launcher-darwin-arm64.zip"
version=1.1.1
origin=https://ai.miwuj.cn
stage="$(mktemp -d "$here/.build.XXXXXXXX")"
trap 'if [[ -d "$stage" ]]; then /usr/bin/trash "$stage"; fi' EXIT
app="$stage/root/小象电脑助手.app"
resource="$app/Contents/Resources"
program="$resource/assistant"
mkdir -p "$app/Contents/MacOS" "$program" "$stage/mark.iconset"
cp "$assistant"/{agent,config,codex}.mjs "$program/"
xcrun swiftc -target arm64-apple-macosx13.5 -O -module-cache-path "$here/.cache" \
  "$here"/{Agent,BundleIntegrity,DeviceBinding,ManagedRuntime,main}.swift -o "$app/Contents/MacOS/Xiaoxiang"
for size in 16 32 128 256 512; do
  sips -z "$size" "$size" "$assistant/../public/brand/xiaoxiang-mark.png" --out "$stage/mark.iconset/icon_$size"x"$size.png" >/dev/null
  sips -z "$((size*2))" "$((size*2))" "$assistant/../public/brand/xiaoxiang-mark.png" --out "$stage/mark.iconset/icon_$size"x"$size@2x.png" >/dev/null
done
iconutil -c icns "$stage/mark.iconset" -o "$resource/mark.icns"
cat > "$app/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>cn.miwuj.xiaoxiang.assistant.manager</string>
<key>CFBundleExecutable</key><string>Xiaoxiang</string>
<key>CFBundleName</key><string>小象电脑助手</string>
<key>CFBundleDisplayName</key><string>小象电脑助手</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleIconFile</key><string>mark.icns</string>
<key>CFBundleVersion</key><string>$version</string>
<key>CFBundleShortVersionString</key><string>$version</string>
<key>LSMinimumSystemVersion</key><string>13.5</string>
<key>NSHighResolutionCapable</key><true/>
<key>XXServer</key><string>$origin</string>
</dict></plist>
PLIST
plutil -lint "$app/Contents/Info.plist"
if [[ -n "${APPLE_APPLICATION_IDENTITY:-}" ]]; then
  codesign --force --sign "$APPLE_APPLICATION_IDENTITY" --options runtime --timestamp "$app"
else
  codesign --force --sign - --options runtime "$app"
fi
codesign --verify --strict --deep "$app"
ditto -c -k --keepParent "$app" "$stage/launcher.zip"
mv "$stage/launcher.zip" "$destination"
shasum -a 256 "$destination"
