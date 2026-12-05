; TeleStore Drive for Windows: the installer (Inno Setup 6). CI builds it from PyInstaller's dist\TeleStoreDrive:
;   iscc /DAppVersion=1.2.3 installer\TeleStoreDrive.iss
; It installs for the signed-in Windows user (no administrator) into %LOCALAPPDATA%\Programs\TeleStore Drive.
; The drive needs WinFsp (https://winfsp.dev), a free file system driver: when it isn't on the PC yet, the
; installer runs WinFsp's own installer (installer\winfsp.msi, checked by CI), which asks for administrator
; permission once. Updates run this installer quietly (/SILENT) and skip WinFsp when it's there.

#ifndef AppVersion
  #define AppVersion "1.0.0"
#endif

[Setup]
AppId={{9F3C2D61-7A4B-4E58-B1C6-2E8D5A7F4C93}
AppName=TeleStore Drive
AppVersion={#AppVersion}
AppVerName=TeleStore Drive {#AppVersion}
AppPublisher=TeleStore
AppPublisherURL=https://github.com/yashsaxena15/TeleStore
AppSupportURL=https://github.com/yashsaxena15/TeleStore/releases
DefaultDirName={localappdata}\Programs\TeleStore Drive
DefaultGroupName=TeleStore Drive
DisableProgramGroupPage=yes
DisableDirPage=auto
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
OutputDir=Output
OutputBaseFilename=TeleStoreDrive-Setup-{#AppVersion}
SetupIconFile=TeleStore.ico
UninstallDisplayIcon={app}\TeleStoreDrive.exe
UninstallDisplayName=TeleStore Drive
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
CloseApplications=force
RestartApplications=no
VersionInfoVersion={#AppVersion}

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Files]
Source: "..\dist\TeleStoreDrive\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "winfsp.msi"; DestDir: "{tmp}"; Flags: deleteafterinstall; Check: NeedsWinFsp

[InstallDelete]
; An update replaces the whole program folder (old library versions don't linger)
Type: filesandordirs; Name: "{app}\_internal"

[Icons]
Name: "{autoprograms}\TeleStore Drive"; Filename: "{app}\TeleStoreDrive.exe"

[Registry]
; The app adds itself to start with Windows (Settings can turn it off); uninstalling removes that
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: none; ValueName: "TeleStore Drive"; Flags: uninsdeletevalue dontcreatekey

[Run]
Filename: "msiexec.exe"; Parameters: "/i ""{tmp}\winfsp.msi"" /passive /norestart"; StatusMsg: "Installing WinFsp (the drive's driver)…"; Flags: shellexec waituntilterminated; Verb: runas; Check: NeedsWinFsp
; Shown as a "Launch TeleStore Drive" tick box at the end; an update (/SILENT) opens it by itself
Filename: "{app}\TeleStoreDrive.exe"; Description: "{cm:LaunchProgram,TeleStore Drive}"; Flags: nowait postinstall

[UninstallDelete]
; Sign-ins (the Telegram session and the TeleStore token), settings and the cache leave with the app
Type: filesandordirs; Name: "{userappdata}\TeleStore Drive"
Type: filesandordirs; Name: "{localappdata}\TeleStore Drive"

[Code]
function WinFspFolder(): String;
begin
  Result := '';
  if not RegQueryStringValue(HKLM32, 'SOFTWARE\WinFsp', 'InstallDir', Result) then
    RegQueryStringValue(HKLM64, 'SOFTWARE\WinFsp', 'InstallDir', Result);
end;

function NeedsWinFsp(): Boolean;
var
  Folder: String;
begin
  Folder := WinFspFolder();
  Result := (Folder = '') or not FileExists(AddBackslash(Folder) + 'bin\winfsp-x64.dll');
end;
