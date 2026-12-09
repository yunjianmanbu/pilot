; Pilot installs per-user (%LOCALAPPDATA%\Programs\Pilot) on purpose.
;
; Older builds were installed machine-wide into C:\Program Files. electron-builder
; detects that HKLM entry and would normally preselect "install for all users",
; which raises UAC and writes back into Program Files. Force the per-user mode
; for manual installs as well as silent updates so an existing machine-wide copy
; is left untouched and the new version lands where the user can update it
; without a Windows authorization prompt.
!macro customInit
  StrCpy $hasPerMachineInstallation "0"
  StrCpy $hasPerUserInstallation "1"
  !insertmacro setInstallModePerUser

  ; 让 $PLUGINSDIR 与安装目录待在同一卷。
  ;
  ; 更新安装时，electron-builder 的卸载器会把旧目录里的每个文件 Rename 到
  ; $PLUGINSDIR\old-install，删不动时再搬回去；NSIS 的 Rename 不能跨卷，所以
  ; 只要 %TEMP% 在另一个盘，第一个文件就失败，卸载器以 2 退出，安装器弹出
  ; 「Failed to uninstall old application files ...: 2」，更新永远装不上。
  ; 本机 TEMP 被改到 E:\tmp、安装目录在 C: 时就命中这条（见 docs）。
  ;
  ; 安装固定是 per-user（%LOCALAPPDATA%\Programs\...），所以用户的 LocalAppData
  ; 一定与安装目录同卷且可写；改完环境变量后，本安装器的 InitPluginsDir 和它
  ; 启动的旧卸载器都会用这个目录。
  ReadRegStr $R9 HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\Shell Folders" "Local AppData"
  StrCmp $R9 "" pilotTempDone 0
    System::Call 'kernel32::SetEnvironmentVariable(t "TEMP", t "$R9\Temp")'
    System::Call 'kernel32::SetEnvironmentVariable(t "TMP", t "$R9\Temp")'
    CreateDirectory "$R9\Temp"
  pilotTempDone:
  StrCpy $R9 ""
!macroend

!macro customInstallMode
  ; Skip the "all users / only me" page: per-user is the only supported mode.
  StrCpy $isForceCurrentInstall "1"
!macroend

!macro customInstall
  ; Assisted installers normally relaunch via the finish page, which is skipped
  ; for silent updates. Older updaters do not pass --force-run, so relaunch here
  ; as a fallback. New updaters pass --force-run and take the native path.
  ${if} ${Silent}
  ${andif} ${isUpdated}
  ${andifNot} ${isForceRun}
    ${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" "--updated"
  ${endif}
!macroend
