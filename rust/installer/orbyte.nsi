; Orbyte for Windows: per-user installer (no admin prompt), built with plain NSIS by rust/installer/build.sh.
; Installs orbyte.exe and the speech engine DLLs side by side (Windows 11's System32 onnxruntime.dll must not be used),
; adds Start menu shortcut, uninstall entry and the app id Windows needs to show Orbyte's notifications.
Unicode true
!include "MUI2.nsh"
!include "LogicLib.nsh"

!ifndef VERSION
  !define VERSION "0.1.9"
!endif
!ifndef SRC
  !error "pass /DSRC=<folder with orbyte.exe and the DLLs>"
!endif
!ifndef OUT
  !define OUT "Orbyte-${VERSION}-setup.exe"
!endif
!define APPID "dev.orbyte.ide"
!define UNINST_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APPID}"

Name "Orbyte"
OutFile "${OUT}"
!ifdef SIGN_UNINSTALLER
  ; Signs the uninstaller NSIS writes (build.sh sets ORBYTE_SIGN_ONE). %1 is the uninstaller path.
  !uninstfinalize 'bash "$%ORBYTE_SIGN_ONE%" "%1"' = 0
!endif
InstallDir "$LOCALAPPDATA\Programs\Orbyte"
InstallDirRegKey HKCU "${UNINST_KEY}" "InstallLocation"
RequestExecutionLevel user
SetCompressor /SOLID lzma
VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "Orbyte"
VIAddVersionKey "FileDescription" "Orbyte installer"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "ProductVersion" "${VERSION}"
VIAddVersionKey "LegalCopyright" "Orbyte"
!define MUI_ICON "${SRC}\icon.ico"
!define MUI_UNICON "${SRC}\icon.ico"
!define MUI_FINISHPAGE_RUN "$INSTDIR\orbyte.exe"

!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"

Function .onInit
  ; Orbyte's window is WebView2 (part of Windows 11; may be missing on old Windows 10).
  ReadRegStr $0 HKLM "SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}" "pv"
  ${If} $0 == ""
    ReadRegStr $0 HKCU "Software\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}" "pv"
  ${EndIf}
  ${If} $0 == ""
    MessageBox MB_OK|MB_ICONEXCLAMATION "Orbyte needs the Microsoft Edge WebView2 Runtime. Install it from Microsoft, then run this installer again." /SD IDOK
    Abort
  ${EndIf}
FunctionEnd

Section "Orbyte" SecMain
  SetOutPath "$INSTDIR"
  ; An update started by Orbyte runs while Orbyte is still closing: wait (up to 15 s) until orbyte.exe can be removed,
  ; so it is replaced rather than failing on a locked file.
  StrCpy $1 0
  wait_for_orbyte:
    ClearErrors
    Delete "$INSTDIR\orbyte.exe"
    IfErrors 0 orbyte_free
    IntOp $1 $1 + 1
    IntCmp $1 60 orbyte_free
    Sleep 250
    Goto wait_for_orbyte
  orbyte_free:
  File "${SRC}\orbyte.exe"
  File "${SRC}\sherpa-onnx-c-api.dll"
  File "${SRC}\onnxruntime.dll"
  File "${SRC}\onnxruntime_providers_shared.dll"
  File "${SRC}\icon.ico"
  WriteUninstaller "$INSTDIR\uninstall.exe"

  CreateShortCut "$SMPROGRAMS\Orbyte.lnk" "$INSTDIR\orbyte.exe" "" "$INSTDIR\icon.ico"

  ; Notifications from an unpackaged app: Windows shows toasts for an app id registered here.
  WriteRegStr HKCU "Software\Classes\AppUserModelId\${APPID}" "DisplayName" "Orbyte"
  WriteRegStr HKCU "Software\Classes\AppUserModelId\${APPID}" "IconUri" "$INSTDIR\icon.ico"

  WriteRegStr HKCU "${UNINST_KEY}" "DisplayName" "Orbyte"
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${UNINST_KEY}" "Publisher" "Orbyte"
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayIcon" "$INSTDIR\icon.ico"
  WriteRegStr HKCU "${UNINST_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINST_KEY}" "UninstallString" '"$INSTDIR\uninstall.exe"'
  WriteRegStr HKCU "${UNINST_KEY}" "QuietUninstallString" '"$INSTDIR\uninstall.exe" /S'
  WriteRegDWORD HKCU "${UNINST_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINST_KEY}" "NoRepair" 1
SectionEnd

; Removes only what the installer put there. Settings, projects and downloaded models in %APPDATA%\orbyte-ide stay.
Section "Uninstall"
  Delete "$INSTDIR\orbyte.exe"
  Delete "$INSTDIR\sherpa-onnx-c-api.dll"
  Delete "$INSTDIR\onnxruntime.dll"
  Delete "$INSTDIR\onnxruntime_providers_shared.dll"
  Delete "$INSTDIR\icon.ico"
  Delete "$INSTDIR\uninstall.exe"
  RMDir "$INSTDIR"
  Delete "$SMPROGRAMS\Orbyte.lnk"
  DeleteRegKey HKCU "Software\Classes\AppUserModelId\${APPID}"
  DeleteRegKey HKCU "${UNINST_KEY}"
SectionEnd
