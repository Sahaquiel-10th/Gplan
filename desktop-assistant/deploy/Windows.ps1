# Run via managed deployment in the interactive standard user's context.
[CmdletBinding()]
param(
    [ValidateSet("Provision","Run","Code","Remove")][string] $Mode = "Provision",
    [string] $Server,
    [string] $Node = (Join-Path $PSScriptRoot "..\runtime\node.exe"),
    [string] $Codex = (Join-Path $PSScriptRoot "..\runtime\bin\codex.exe"),
    [ValidateSet("mxc","elevated")][string] $Sandbox = "mxc",
    [string] $Folder = (Join-Path $env:USERPROFILE "Xiaoxiang-Work"),
    [string] $Profile = "device"
)
$ErrorActionPreference = "Stop"
$owner = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object Security.Principal.WindowsPrincipal($owner)
if ($owner.IsSystem -or $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw "Deploy in the assigned employee's non-elevated session."
}
if ($Profile -notmatch "^[a-zA-Z0-9_-]{1,64}$") { throw "Invalid profile" }
$Base = Join-Path $env:LOCALAPPDATA "XiaoxiangAssistant"
$State = Join-Path $Base $Profile
$Config = Join-Path $State "config.json"
$Entry = Join-Path $PSScriptRoot "..\agent.mjs"
$Startup = Join-Path ([Environment]::GetFolderPath("Startup")) "Xiaoxiang Assistant.lnk"
$CodeLabel = -join ([char[]](0x5C0F,0x8C61,0x7535,0x8111,0x52A9,0x624B,0x914D,0x5BF9,0x7801))
$Shortcut = Join-Path ([Environment]::GetFolderPath("Programs")) ($CodeLabel + ".lnk")
if ($Mode -eq "Remove") {
    foreach ($item in @($Startup,$Shortcut)) { if (Test-Path -LiteralPath $item) { Remove-Item -LiteralPath $item } }
    return
}
if ($Mode -eq "Provision") {
    if (!$Server) { throw "Provide -Server https://your-workbench" }
    $Node = (Resolve-Path -LiteralPath $Node).Path
    $Codex = (Resolve-Path -LiteralPath $Codex).Path
    [void](New-Item -ItemType Directory -Force -Path $State)
    $AdminSid = "*S-1-5-32-544"
    $UserSid = "*" + $owner.User.Value
    & icacls.exe $State /inheritance:r /grant:r "${UserSid}:(OI)(CI)F" "${AdminSid}:(OI)(CI)F" "*S-1-5-18:(OI)(CI)F" | Out-Null
    if ($LASTEXITCODE) { throw "Failed to restrict assistant directory" }
    $Settings = @{server=$Server; stateDir=$State; folder=$Folder; codex=$Codex; windowsSandbox=$Sandbox}
    $Settings | ConvertTo-Json | Set-Content -LiteralPath $Config -Encoding UTF8
    & $Node $Entry --config $Config --register-only
    if ($LASTEXITCODE) { throw "Registration failed. Check package, server and enrollment key." }
    Remove-Item Env:COMPUTER_ENROLLMENT_KEY -ErrorAction SilentlyContinue
    $Shell = New-Object -ComObject WScript.Shell
    foreach ($Link in @(@{path=$Startup; action="Run"}, @{path=$Shortcut; action="Code"})) {
        $Item = $Shell.CreateShortcut($Link.path)
        $Item.TargetPath = Join-Path $PSHOME "powershell.exe"
        $Item.Arguments = '-NoProfile -WindowStyle Hidden -File "' + $PSCommandPath + '" -Mode ' + $Link.action + ' -Node "' + $Node + '" -Profile ' + $Profile
        $Item.WorkingDirectory = $PSScriptRoot
        $Item.Save()
    }
}
if ($Mode -eq "Code") {
    & $Node $Entry --config $Config --show-code
    if ($LASTEXITCODE) { throw "Cannot request pairing code" }
}
# agent.pid prevents a second process from receiving work.
Start-Process -FilePath $Node -ArgumentList ('"' + $Entry + '" --config "' + $Config + '"') -WorkingDirectory $PSScriptRoot -WindowStyle Hidden
