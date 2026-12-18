#!/bin/bash
# Run on the build Mac. No login item or task is started by these checks.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd -P)"
stage="$(mktemp -d "$here/.verify.XXXXXXXX")"
trap 'if [[ -d "$stage" ]]; then /usr/bin/trash "$stage"; fi' EXIT
out="$(cd "$1" && pwd -P)"
launcher="$out/Xiaoxiang-Launcher-darwin-arm64.zip"
runtime="$out/Xiaoxiang-Runtime-darwin-arm64.zip"
ditto -x -k "$launcher" "$stage/expanded"
app="$stage/expanded/小象电脑助手.app"
test -x "$app/Contents/MacOS/Xiaoxiang"
test ! -e "$app/Contents/Resources/assistant/runtime"
test "$(stat -f '%z' "$launcher")" -lt 5000000
codesign --verify --strict --deep "$app"
plutil -lint "$app/Contents/Info.plist"
for module in config.mjs codex.mjs agent.mjs; do
  cmp "$app/Contents/Resources/assistant/$module" "$here/../../$module"
done
if spctl --assess --type execute -vv "$app"; then
  echo "Gatekeeper assessment accepted"
else
  echo "Internal artifact only. macOS distribution trust check did not pass." >&2
  [[ "${2:-}" == "--internal" ]] || exit 1
fi
compile() {
  xcrun swiftc -target arm64-apple-macosx13.5 -module-cache-path "$here/.cache" "$@"
}
"$app/Contents/MacOS/Xiaoxiang" --verify-only
compile "$here"/{Agent,BundleIntegrity,BundleIntegrityTests}.swift -o "$stage/bundle"
"$stage/bundle" "$app"
compile "$here"/{Agent,Tests}.swift -o "$stage/check"
"$stage/check" "$stage"
compile "$here"/{DeviceBinding,DeviceBindingTests}.swift -o "$stage/binding"
"$stage/binding"
compile -D RUNTIME_TESTS "$here"/{ManagedRuntime,ManagedRuntimeTests}.swift -o "$stage/runtime"
"$stage/runtime" "$runtime"
shasum -a 256 "$launcher" "$runtime"
