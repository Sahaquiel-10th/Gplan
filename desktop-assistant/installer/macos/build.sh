#!/bin/bash
# build.sh RUNTIME_DIRECTORY OUTPUT.pkg VERSION HTTPS_ORIGIN
set -euo pipefail
export COPYFILE_DISABLE=1
here="$(cd "$(dirname "$0")" && pwd -P)"
assistant="$(cd "$here/../.." && pwd -P)"
runtime="$(cd "$1" && pwd -P)"
destination="$(cd "$(dirname "$2")" && pwd -P)/$(basename "$2")"
version="$3"
origin="$4"
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && "$origin" =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?$ ]] || exit 1
[[ "$destination" == *.pkg ]]
for name in node bin/codex bin/codex-code-mode-host codex-path/rg; do
  test -x "$runtime/$name"
  xcrun lipo -verify_arch arm64 "$runtime/$name"
  codesign --verify "$runtime/$name"
done
for file in CODEX-LICENSE CODEX-NOTICE NODE-LICENSE codex-package.json; do test -f "$runtime/$file"; done
test -d "$runtime/codex-resources"
stage="$(mktemp -d "$here/.build.XXXXXXXX")"
trap 'rm -rf "$stage"' EXIT
app="$stage/root/小象电脑助手.app"
resource="$app/Contents/Resources"
program="$resource/assistant"
mkdir -p "$app/Contents/MacOS" "$program" "$stage/scripts" "$stage/mark.iconset"
cp "$assistant"/{agent,config,codex}.mjs "$program/"
cp -R "$runtime" "$program/runtime"
cp "$here/postinstall" "$stage/scripts/"
chmod 755 "$stage/scripts/postinstall"
xcrun swiftc -target arm64-apple-macosx13.5 -O -module-cache-path "$here/.cache" \
  "$here/Agent.swift" "$here/main.swift" -o "$app/Contents/MacOS/Xiaoxiang"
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
  codesign --force --sign - "$app"
fi
codesign --verify --strict --deep "$app"
pkgbuild --analyze --root "$stage/root" "$stage/apps.plist"
plutil -replace 0.BundleIsRelocatable -bool false "$stage/apps.plist"
plutil -replace 0.BundleOverwriteAction -string upgrade "$stage/apps.plist"
pkgbuild --root "$stage/root" --install-location /Applications --version "$version" \
  --component-plist "$stage/apps.plist" --identifier cn.miwuj.xiaoxiang.assistant.pkg \
  --scripts "$stage/scripts" "$stage/assistant.pkg"
cat > "$stage/Distribution.xml" <<XML
<?xml version="1.0" encoding="utf-8"?>
<installer-gui-script minSpecVersion="2">
  <title>小象电脑助手 $version</title>
  <options customize="never" require-scripts="false" hostArchitectures="arm64"/>
  <domains enable_currentUserHome="true" enable_localSystem="false" enable_anywhere="false"/>
  <volume-check><allowed-os-versions><os-version min="13.5"/></allowed-os-versions></volume-check>
  <welcome file="Welcome.html" mime-type="text/html"/>
  <choices-outline><line choice="assistant"/></choices-outline>
  <choice id="assistant" title="小象电脑助手" visible="false">
    <pkg-ref id="cn.miwuj.xiaoxiang.assistant.pkg"/>
  </choice>
  <pkg-ref id="cn.miwuj.xiaoxiang.assistant.pkg" version="$version" auth="none">assistant.pkg</pkg-ref>
</installer-gui-script>
XML
mkdir "$stage/help"
cat > "$stage/help/Welcome.html" <<HTML
<!doctype html><html lang="zh-CN"><meta charset="utf-8"><style>
body { font: 14px/1.55 -apple-system,sans-serif; color-scheme:light dark; }
h2 {font-size:19px}
</style><body><h2>在这台 Mac 上使用小象电脑助手</h2>
<p>助手安装到你个人的「应用程序」文件夹。完成后会自动启动，首次使用时请在小象工作台确认配对。</p>
<p>请将要处理的文件副本放在个人文件夹中的「小象工作」。授权任务后，助手能在该文件夹内读写和删除文件。执行所需的内容会发往 $origin 和配置的模型服务。</p>
<p>登录时助手会自动启动。打开「小象电脑助手」可管理启动设置、退出或卸载。更新前请先结束正在运行的电脑任务。</p></body></html>
HTML
if [[ -n "${APPLE_INSTALLER_IDENTITY:-}" ]]; then
  productbuild --distribution "$stage/Distribution.xml" --package-path "$stage" --resources "$stage/help" \
    --sign "$APPLE_INSTALLER_IDENTITY" --timestamp "$stage/installer.pkg"
else
  productbuild --distribution "$stage/Distribution.xml" --package-path "$stage" --resources "$stage/help" "$stage/installer.pkg"
fi
mv "$stage/installer.pkg" "$destination"
shasum -a 256 "$destination"
