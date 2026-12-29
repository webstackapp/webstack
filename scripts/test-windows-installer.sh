#!/usr/bin/env bash
# Installs, updates and removes the app on Windows with the silent installer,
# and checks what stays. It changes the hosts file, so it runs only in
# CI. Usage: test-windows-installer.sh <installer>
set -euo pipefail

if [ "${CI:-}" != true ]; then
  echo 'This script changes the system. It runs only in CI.' >&2
  exit 1
fi

installer=$1
work="$(cygpath -u "$RUNNER_TEMP")/installer-test"
hosts="$(cygpath -u "$SYSTEMROOT")/System32/drivers/etc/hosts"
app="$work/app"
rm -rf "$work"
mkdir -p "$work/data/run" "$work/data/ca" "$work/data/logs"
# The uninstaller must find the folder that the user selected, and not
# the real data folder.
unset WEBSTACK_DATA
mkdir -p "$work/roaming/Webstack"
printf '{"schema":1,"path":"%s"}' "$(cygpath -m "$work/data")" > "$work/roaming/Webstack/data-folder.json"
APPDATA="$(cygpath -w "$work/roaming")"
export APPDATA
echo '{"schema":1}' > "$work/data/settings.json"
echo '{"schema":1,"hosts":["installer.test"]}' > "$work/data/run/hosts.json"
echo key > "$work/data/ca/root-key.pem"
echo certificate > "$work/data/ca/root.pem"
cp "$hosts" "$work/hosts"
# Not a new file: the permissions stay as they are.
trap 'cat "$work/hosts" > "$hosts"' EXIT

check() {
  local what=$1
  shift
  if "$@"; then echo "ok: $what"; else echo "FAILED: $what" >&2; exit 1; fi
}

# "/D" is the last argument and has no quotes.
setup() { "$installer" /S "/D=$(cygpath -w "$app")"; }

setup
check 'the app is installed' test -f "$app/resources/bin/webstack.exe"
check 'there is no elevate.exe' test ! -e "$app/resources/elevate.exe"
check 'no copy of the installer stays' test -z "$(find "$(cygpath -u "$LOCALAPPDATA")" -maxdepth 1 -iname '*webstack*-updater')"

printf '# BEGIN Webstack\r\n127.0.0.1 installer.test\r\n# END Webstack\r\n' >> "$hosts"
setup
check 'an update keeps the hosts block' grep -q installer.test "$hosts"
check 'an update keeps the list of hostnames' test -f "$work/data/run/hosts.json"
check 'an update keeps the key of the CA' test -f "$work/data/ca/root-key.pem"

# With "_?=", the uninstaller does not copy itself, so bash can wait for it.
uninstaller=$(find "$app" -maxdepth 1 -iname 'uninstall*.exe')
"$uninstaller" /S "_?=$(cygpath -w "$app")"
check 'the hosts block is gone' cmp "$hosts" "$work/hosts"
check 'the list of hostnames is gone' test ! -e "$work/data/run/hosts.json"
check 'the app is gone' test ! -e "$app/resources"
check 'the data folder stays' test -f "$work/data/settings.json"
check 'the key of the CA is gone' test ! -e "$work/data/ca/root-key.pem"
check 'only the key of the CA is gone' test -f "$work/data/ca/root.pem"
check 'the log says what is still there' grep -q 'still there' "$work/data/logs/uninstall.log"
