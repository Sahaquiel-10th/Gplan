#!/bin/bash
# Static inspection and isolated tests only. No real launchctl, installer or app launch.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd -P)"
stage="$(mktemp -d "$here/.verify.XXXXXXXX")"
trap 'rm -rf "$stage"' EXIT
xcrun swiftc -target arm64-apple-macosx13.5 -module-cache-path "$here/.cache" "$here/Agent.swift" "$here/Tests.swift" -o "$stage/check"
"$stage/check" "$stage"
test -n "$1"
pkgutil --expand-full "$1" "$stage/archive"
component="$stage/archive/assistant.pkg"
grep -q 'enable_currentUserHome="true"' "$stage/archive/Distribution"
grep -q 'enable_localSystem="false"' "$stage/archive/Distribution"
grep -q 'install-location="/Applications"' "$component/PackageInfo"
cmp "$component/Scripts/postinstall" "$here/postinstall"
test -x "$component/Scripts/postinstall"
app="$component/Payload/小象电脑助手.app"
test -x "$app/Contents/MacOS/Xiaoxiang"
for module in config.mjs codex.mjs agent.mjs; do
  cmp "$app/Contents/Resources/assistant/$module" "$here/../../$module"
done
test -x "$app/Contents/Resources/assistant/runtime/node"
test -x "$app/Contents/Resources/assistant/runtime/bin/codex"
codesign --verify --strict --deep "$app"
plutil -lint "$app/Contents/Info.plist"
echo "Validated payload and package metadata."
shasum -a 256 "$1"
