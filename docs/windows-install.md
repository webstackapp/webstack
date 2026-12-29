# Webstack on Windows: before you install

This text is for users. The download page and the release notes use it.

## Systems

Windows 11 (x64) is the supported version. Webstack also works on Windows 10,
but it is not tested there.

## The installer has no signature

A signature tells Windows who made a program. The installer and the app do not
have one yet, so Windows shows a warning. Compare the checksum of the file with
the one on the download page before you continue.

- **The browser** can say that the file is not usually downloaded. Select the
  menu of the download, then **Keep**.
- **SmartScreen** can show "Windows protected your PC". Select **More info**,
  then **Run anyway**.
- **Smart App Control** (Windows 11) can block a program that it does not know.
  It has no exception for one app and no "Run anyway".

### Smart App Control

Smart App Control decides for each file, and the result can change with time.
While it is on, it can block the installer, the app, or one of the programs that
the app downloads, for example one version of PHP. The other programs can
continue to work. If Windows blocks a program, Webstack shows this in the
project or the service.

To look at the setting:

1. Open **Windows Security**.
2. Select **App & browser control**, then **Smart App Control settings**.
3. If the setting is **Off**, there is nothing to do. If it is **On**, Windows
   can block parts of Webstack. If it is **Evaluation**, Windows does not block
   programs now, but it can turn the setting on later.

The setting is for the full computer. Without it, Windows does not block
unknown programs in this way for any app, so turn it off only if you accept
this. A change is active immediately. After **Off**, the programs that Windows
blocked start again, and it is not necessary to install them again. In a current
Windows 11 (tested with 26H2), you can select **On** again later, but not
**Evaluation**. Older versions cannot turn it on again without a new
installation of Windows. Microsoft explains this in its
[questions about Smart App Control](https://support.microsoft.com/en-us/windows/security/threat-malware-protection/smart-app-control-frequently-asked-questions).

## Projects

- A project must be on a drive of this computer. Network folders and folders of
  WSL do not work.
- The first start of a new version of PHP or of a server can need more time,
  because Windows possibly checks the new program.
- At the first start of Vite, **Windows Firewall** can ask if other computers
  may use Node.js. Select **Cancel**. Your browser opens the project without
  this permission.

## Uninstall

A usual uninstallation also removes the changes to the system. A silent one
(`/S`) shows no dialogs, so the permission for the hosts file and the trust in
the certificate stay. Before a silent uninstallation, select **System > Remove
all system changes** in Webstack.
