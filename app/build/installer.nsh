# Additions to the installer of electron-builder (SYS-6).
#
# An update runs the old uninstaller with "--updated". It must change nothing
# on the system, because the new version uses it.

# electron-builder has these only if there is no customCheckAppRunning.
!include "getProcessInfo.nsh"
Var pid

# The installer and the uninstaller run this. electron-builder ends an open app
# at once, but the databases need time to stop. So this asks the app to
# quit first. What still runs after that goes the way of electron-builder.
!macro customCheckAppRunning
  !insertmacro IS_POWERSHELL_AVAILABLE
  !insertmacro FIND_PROCESS "${APP_EXECUTABLE_FILENAME}" $R0
  ${If} $R0 == 0
    ${If} ${Cmd} `MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "$(appRunning)" /SD IDOK IDCANCEL`
      Quit
    ${EndIf}
    DetailPrint "$(appClosing)"
    nsExec::Exec /TIMEOUT=10000 '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" --quit'
    Pop $R0
    # The app needs 23 s at most, if it does not ask about unsaved changes.
    ${ForEach} $R1 1 30 + 1
      Sleep 1000
      !insertmacro FIND_PROCESS "${APP_EXECUTABLE_FILENAME}" $R0
      ${If} $R0 != 0
        ${Break}
      ${EndIf}
    ${Next}
  ${EndIf}
  !insertmacro _CHECK_APP_RUNNING
!macroend

!macro customInstall
  # electron-builder keeps a copy of the installer for automatic updates.
  # Webstack has no automatic updates.
  Delete "$LOCALAPPDATA\${APP_INSTALLER_STORE_FILE}"
  ${StdUtils.GetParentPath} $R5 "$LOCALAPPDATA\${APP_INSTALLER_STORE_FILE}"
  # Without /r, this deletes only an empty folder.
  RMDir "$R5"
!macroend

# Runs before the uninstaller deletes the files of the app.
!macro customUnInstall
  ${IfNot} ${isUpdated}
    # The data folder. The user can select it.
    ReadEnvStr $R3 WEBSTACK_DATA
    ${If} $R3 == ""
      nsExec::ExecToStack '"$INSTDIR\resources\bin\webstack.exe" data-folder'
      Pop $R0
      Pop $R3
      ${If} $R0 != 0
        StrCpy $R3 "C:\Webstack"
      ${EndIf}
    ${EndIf}
    # The names in the hosts block. With this file, a new installation would
    # say that a different program removed the block (DOM-14). Without it, the
    # app writes the block again.
    Delete "$R3\run\hosts.json"
    # The start at login. The name is the ID of the app (login-item.ts).
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${APP_ID}"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "${APP_ID}"
    ${If} ${Silent}
      # No dialog. What needs one stays, and logs\uninstall.log says what.
      nsExec::Exec '"$INSTDIR\resources\bin\webstack.exe" clean-up --silent'
      Pop $R0
    ${Else}
      !insertmacro webstackExplainDialogs
      nsExec::Exec '"$INSTDIR\resources\bin\webstack.exe" clean-up'
      Pop $R0
      !insertmacro webstackShowRest
      !insertmacro webstackAskDataFolder
    ${EndIf}
  ${EndIf}
!macroend

# The dialogs of Windows do not say why they open.
!macro webstackExplainDialogs
  nsExec::Exec '"$INSTDIR\resources\bin\webstack.exe" clean-up --dialogs'
  Pop $R0
  ${If} $R0 != "error"
    StrCpy $R1 ""
    IntOp $R2 $R0 & 2
    ${If} $R2 <> 0
      StrCpy $R1 "$R1$\r$\n- The permission to change the hosts file. The dialog asks for admin rights. It shows the name icacls.exe and not Webstack. This is the Windows tool that changes the permissions of a file."
    ${EndIf}
    IntOp $R2 $R0 & 4
    ${If} $R2 <> 0
      StrCpy $R1 "$R1$\r$\n- The trust in the local certificate authority of Webstack. The dialog asks if you want to delete the certificate. Select Yes."
    ${EndIf}
    ${If} $R1 != ""
      MessageBox MB_OK|MB_ICONINFORMATION "Webstack now removes its changes to the system. Windows shows a dialog for each of these changes:$\r$\n$R1"
    ${EndIf}
  ${EndIf}
!macroend

# $R0: the exit code has one bit for each change that is still there. The
# numbers are in companion/webstack/src/uninstall.rs.
!macro webstackShowRest
  ${If} $R0 == "error"
    StrCpy $R0 31
  ${EndIf}
  StrCpy $R1 ""
  IntOp $R2 $R0 & 1
  ${If} $R2 <> 0
    StrCpy $R1 "$R1$\r$\n- The Webstack block in the hosts file"
  ${EndIf}
  IntOp $R2 $R0 & 2
  ${If} $R2 <> 0
    StrCpy $R1 "$R1$\r$\n- The permission to change the hosts file"
  ${EndIf}
  IntOp $R2 $R0 & 4
  ${If} $R2 <> 0
    StrCpy $R1 "$R1$\r$\n- The trust in the local certificate authority of Webstack"
    IntOp $R2 $R0 & 16
    ${If} $R2 == 0
      StrCpy $R1 "$R1. Nobody can use it, because its private key is deleted"
    ${EndIf}
  ${EndIf}
  IntOp $R2 $R0 & 8
  ${If} $R2 <> 0
    StrCpy $R1 "$R1$\r$\n- The commands of Webstack in the Path of your account"
  ${EndIf}
  IntOp $R2 $R0 & 16
  ${If} $R2 <> 0
    StrCpy $R1 "$R1$\r$\n- The private key of the local certificate authority. Delete the file $R3\ca\root-key.pem"
  ${EndIf}
  ${If} $R1 != ""
    MessageBox MB_OK|MB_ICONEXCLAMATION "These changes to the system are still there:$\r$\n$R1$\r$\n$\r$\nTo remove them later, install Webstack again and select System > Remove all system changes."
  ${EndIf}
!macroend

# $R3: the data folder.
!macro webstackAskDataFolder
  ${If} ${FileExists} "$R3\settings.json"
    MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 "Do you also want to delete the data of Webstack in $R3?$\r$\n$\r$\nThis deletes the settings, the list of projects, their config files, the downloaded programs, the logs, the certificates and all databases of the services in Webstack. To keep a database, export it first. It does not delete the folders of your projects.$\r$\n$\r$\nIf you select No, a new installation of Webstack uses the data again." IDNO webstackKeepData
      DetailPrint "Deleting $R3"
      nsExec::Exec '"$INSTDIR\resources\bin\webstack.exe" delete-data "$R3"'
      Pop $R0
      # The cache of the app window, and the path of the data folder.
      SetShellVarContext current
      RMDir /r "$APPDATA\${PRODUCT_NAME}"
      ${If} $R0 != 0
        MessageBox MB_OK|MB_ICONEXCLAMATION "Some files in $R3 are still there. You can delete the folder yourself."
      ${EndIf}
    webstackKeepData:
  ${EndIf}
!macroend
