#!/bin/sh
# Runs before the deb, rpm or pacman package is removed (SYS-6). It removes
# the hosts block, the CA and the service of the helper.
#
# An upgrade keeps them. The first argument is then "upgrade" (deb) or 1 (rpm).
# pacman does not run this script for an upgrade.
case "$1" in
  upgrade | deconfigure | failed-upgrade | 1) exit 0 ;;
esac
# Before the helper goes, because it knows its user. This works with the rights
# of each user, because root must not change files in their folders.
/opt/Webstack/resources/bin/webstack clean-up && deleted=yes || deleted=
/usr/libexec/webstack/webstack-helper uninstall || true
if [ -n "$deleted" ]; then
  cat <<'TEXT' || true
Webstack: browsers can still trust the local certificate authority of Webstack.
Nobody can use it now, because its private key is deleted. To remove it, delete
the certificate "Webstack Local CA" in the settings of the browser.
TEXT
else
  cat <<'TEXT' || true
Webstack: browsers can still trust the local certificate authority of Webstack,
and its private key can still be there. Delete the folder "ca" in the data folder
of Webstack (usually ~/.local/share/webstack), and the certificate "Webstack
Local CA" in the settings of the browser.
TEXT
fi
cat <<'TEXT' || true
These stay in the home folder of each user, and do nothing without Webstack:
the data folder with the databases (usually ~/.local/share/webstack), the lines
of Webstack in the profile of the shell, for example ~/.bashrc, and the file
~/.config/autostart/webstack.desktop. You can delete them.
TEXT
