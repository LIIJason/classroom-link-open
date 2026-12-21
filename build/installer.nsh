!include LogicLib.nsh
!ifndef BUILD_UNINSTALLER
!include MUI2.nsh
Var ClassroomConsentConfirmed
Var ClassroomPreviousAgreement
Var ClassroomReplacingInstallation
!macro customInstallMode
  StrCpy $isForceCurrentInstall "1"
!macroend
!macro customInit
  StrCpy $ClassroomPreviousAgreement 0
  ReadRegDWORD $ClassroomPreviousAgreement HKCU "Software\ClassroomLink\InstallationConsent" "AgreementVersion"
  StrCpy $ClassroomReplacingInstallation 0
  ReadRegStr $R1 HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
  ${If} $R1 != ""
  ${AndIf} ${FileExists} "$R1\${APP_EXECUTABLE_FILENAME}"
    StrCpy $ClassroomReplacingInstallation 1
  ${ElseIf} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
    StrCpy $ClassroomReplacingInstallation 1
  ${EndIf}
  ${If} ${Silent}
    ${If} $ClassroomPreviousAgreement < 1
      SetErrorLevel 10
      Quit
    ${EndIf}
  ${EndIf}
!macroend
!macro customPageAfterChangeDir
  Function ClassroomConsentLeave
    StrCpy $ClassroomConsentConfirmed "0"
    # Apply the same directory normalization as the assisted installer.
    ${StrContains} $0 "${APP_FILENAME}" $INSTDIR
    ${If} $0 == ""
      StrCpy $INSTDIR "$INSTDIR\${APP_FILENAME}"
    ${EndIf}
    InitPluginsDir
    File /oname=$PLUGINSDIR\classroom-firewall.exe "${BUILD_RESOURCES_DIR}\..\.data\build\classroom-firewall.exe"
    ClearErrors
    ExecWait '"$PLUGINSDIR\classroom-firewall.exe" configure "$INSTDIR\${APP_EXECUTABLE_FILENAME}"' $1
    ${If} ${Errors}
    ${OrIf} $1 == 21
      MessageBox MB_OK|MB_ICONEXCLAMATION "无法配置学生端防火墙规则，安装未继续。请确认 Windows 防火墙服务和管理员权限后重试。"
      Abort
    ${ElseIf} $1 == 20
      SetErrorLevel 20
      Quit
    ${ElseIf} $1 != 0
    ${AndIf} $1 != 10
      MessageBox MB_OK|MB_ICONEXCLAMATION "无法确认安装权限，安装未继续。"
      Abort
    ${EndIf}
    StrCpy $ClassroomConsentConfirmed "1"
  FunctionEnd
  !define MUI_LICENSEPAGE_CHECKBOX
  !define MUI_LICENSEPAGE_CHECKBOX_TEXT "我已阅读并同意上述安装授权"
  !define MUI_LICENSEPAGE_BUTTON "安装"
  !define MUI_LICENSEPAGE_TEXT_TOP "请由学校部署管理员阅读并主动确认以下授权。"
  !define MUI_LICENSEPAGE_TEXT_BOTTOM "未勾选同意则无法继续安装；不同意请点击取消。"
  !define MUI_PAGE_HEADER_TEXT "功能与安装授权"
  !define MUI_PAGE_HEADER_SUBTEXT "必须主动同意后才能安装，默认不勾选。"
  !define MUI_PAGE_CUSTOMFUNCTION_LEAVE ClassroomConsentLeave
  !insertmacro MUI_PAGE_LICENSE "${BUILD_RESOURCES_DIR}\media-consent.txt"
!macroend
!macro customInstall
  ${IfNot} ${Silent}
    ${If} $ClassroomConsentConfirmed != "1"
      SetErrorLevel 10
      Abort "未确认功能与媒体使用授权，安装未完成。"
    ${EndIf}
    CreateDirectory "$APPDATA\classroom-platform"
    # A second install before first launch must not downgrade a pending binding reset.
    StrCpy $1 ""
    ${If} ${FileExists} "$APPDATA\classroom-platform\installation-media-consent.ini"
      ClearErrors
      FileOpen $0 "$APPDATA\classroom-platform\installation-media-consent.ini" r
      ${If} ${Errors}
        SetErrorLevel 11
        Abort "无法读取上次安装授权，请检查目录权限后重试。"
      ${EndIf}
      FileRead $0 $1
      FileClose $0
    ${EndIf}
    ${If} $1 != "version=3$\r$\n"
      ClearErrors
      FileOpen $0 "$APPDATA\classroom-platform\installation-media-consent.ini" w
      ${IfNot} ${Errors}
        # A removed install has neither the consent record nor the installed executable.
        ${If} $ClassroomPreviousAgreement < 1
        ${AndIf} $ClassroomReplacingInstallation == 0
          FileWrite $0 "version=3$\r$\nagreement=1$\r$\nmicrophone=1$\r$\ncamera=1$\r$\n"
        ${Else}
          FileWrite $0 "version=2$\r$\nagreement=1$\r$\nmicrophone=1$\r$\ncamera=1$\r$\n"
        ${EndIf}
        FileClose $0
      ${EndIf}
      ${If} ${Errors}
        SetErrorLevel 11
        Abort "无法保存安装授权，安装未完成。请检查磁盘和目录权限。"
      ${EndIf}
    ${EndIf}
    ClearErrors
    WriteRegDWORD HKCU "Software\ClassroomLink\InstallationConsent" "AgreementVersion" 1
    ${If} ${Errors}
      SetErrorLevel 11
      Abort "无法保存授权确认记录，安装未完成。"
    ${EndIf}
  ${EndIf}
!macroend
!endif
!macro customUnInstall
  ${IfNot} ${isUpdated}
    InitPluginsDir
    File /oname=$PLUGINSDIR\classroom-firewall.exe "${BUILD_RESOURCES_DIR}\..\.data\build\classroom-firewall.exe"
    ExecWait '"$PLUGINSDIR\classroom-firewall.exe" uninstall "$INSTDIR\${APP_EXECUTABLE_FILENAME}"' $0
    DeleteRegKey HKCU "Software\ClassroomLink\InstallationConsent"
  ${EndIf}
!macroend
