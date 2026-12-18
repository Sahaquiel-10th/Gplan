#!/bin/bash
set -euo pipefail
umask 077
test "$(id -u)" != 0 || { echo 'Run in the employee GUI session, not as root.' >&2; exit 1; }
package="$(cd "$(dirname "$0")/.." && pwd -P)"
node="${XX_NODE:-$package/runtime/node}"
codex="${XX_CODEX:-$package/runtime/bin/codex}"
work="${XX_FOLDER:-$HOME/小象工作}"
profile="${XX_PROFILE:-device}"
[[ "$profile" =~ ^[a-zA-Z0-9_-]{1,64}$ ]] || { echo 'Invalid profile' >&2; exit 1; }
state="$HOME/Library/Application Support/XiaoxiangAssistant/$profile"
config="$state/config.json"
label=cn.miwuj.xiaoxiang.assistant
plist="$HOME/Library/LaunchAgents/$label.plist"
user="gui/$(id -u)"
shortcut="$HOME/Applications/小象电脑助手配对码.command"

if [[ ${1:-} == '--remove' ]]; then
  launchctl bootout "$user/$label" 2>/dev/null || true
  rm -f "$plist" "$shortcut"
  exit
fi
: "${1:?Specify the workbench HTTPS origin}"
mkdir -p "$state" "$HOME/Library/LaunchAgents" "$HOME/Applications"
"$node" - "$config" "$1" "$state" "$work" "$codex" <<'JS'
const [path, server, stateDir, folder, codex] = process.argv.slice(2)
require('node:fs').writeFileSync(path, JSON.stringify({server, stateDir, folder, codex}), {mode: 0o600})
JS
"$node" "$package/agent.mjs" --config "$config" --register-only
unset COMPUTER_ENROLLMENT_KEY
launchctl bootout "$user/$label" 2>/dev/null || true
plutil -create xml1 "$plist"
plutil -insert Label -string "$label" "$plist"
plutil -insert ProgramArguments -array "$plist"
plutil -insert ProgramArguments.0 -string "$node" "$plist"
plutil -insert ProgramArguments.1 -string "$package/agent.mjs" "$plist"
plutil -insert ProgramArguments.2 -string --config "$plist"
plutil -insert ProgramArguments.3 -string "$config" "$plist"
plutil -insert RunAtLoad -bool true "$plist"
plutil -lint "$plist"
{
  echo '#!/bin/bash'
  printf '%q %q --config %q --show-code\n' "$node" "$package/agent.mjs" "$config"
  printf 'launchctl kickstart %q\n' "$user/$label"
} > "$shortcut"
chmod 700 "$shortcut"
launchctl bootstrap "$user" "$plist"
