; Per-user installer: no admin prompt. Library data lives in %APPDATA%\VLT Tracker
; and is left alone on uninstall.
#ifndef AppVersion
  #define AppVersion "0.0.0"
#endif
#ifndef SourceExe
  #define SourceExe "vlt-tracker.exe"
#endif

[Setup]
AppId={{6F1C7B0E-3D52-4B7A-9C0E-5A8D2B41E7A1}
AppName=VLT Tracker
AppVersion={#AppVersion}
AppPublisher=jt-ito
AppPublisherURL=https://github.com/jt-ito/vlt-tracker
DefaultDirName={autopf}\VLT Tracker
DefaultGroupName=VLT Tracker
PrivilegesRequired=lowest
OutputBaseFilename=vlt-tracker-windows-x64-setup
Compression=lzma2
SolidCompression=yes
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
SetupIconFile=icon.ico
UninstallDisplayIcon={app}\icon.ico
WizardStyle=modern
DisableProgramGroupPage=yes

[Files]
Source: "{#SourceExe}"; DestDir: "{app}"; Flags: ignoreversion
Source: "icon.ico"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\..\LICENSE"; DestDir: "{app}"; Flags: ignoreversion

[Dirs]
Name: "{userappdata}\VLT Tracker"

[Icons]
Name: "{group}\VLT Tracker"; Filename: "{app}\vlt-tracker.exe"; WorkingDir: "{userappdata}\VLT Tracker"; IconFilename: "{app}\icon.ico"
Name: "{autodesktop}\VLT Tracker"; Filename: "{app}\vlt-tracker.exe"; WorkingDir: "{userappdata}\VLT Tracker"; IconFilename: "{app}\icon.ico"; Tasks: desktopicon

[Tasks]
Name: "desktopicon"; Description: "Create a desktop shortcut"; Flags: unchecked

[Run]
Filename: "{app}\vlt-tracker.exe"; WorkingDir: "{userappdata}\VLT Tracker"; Description: "Start VLT Tracker now"; Flags: nowait postinstall skipifsilent
