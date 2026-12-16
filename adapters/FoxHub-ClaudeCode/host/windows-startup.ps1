# SPDX-License-Identifier: AGPL-3.0-only
# Run from this adapter's directory in PowerShell. No administrator rights needed.
# Replace the example paths with explicitly authorized workspace directories.
#   .\host\windows-startup.ps1 install -Project @('D:\', 'D:\Work Space')
#   .\host\windows-startup.ps1 status
#   .\host\windows-startup.ps1 uninstall
# Use one install command. To change the saved paths, uninstall first.
# -StartupDirectory is for offline tests. The default is the current user's Startup folder.
[CmdletBinding()]
param(
    [Parameter(Mandatory,Position=0)][ValidateSet('install','status','uninstall')][string] $Action,
    [string[]] $Project = @(),
    [string] $NodePath,
    [string] $StartupDirectory
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) { throw 'This installer requires Windows.' }

function Get-LocalPath([string] $Path) {
    if ($Path -notmatch '^[A-Za-z]:[\\/]' -or $Path -match '[\x00-\x1F"]') {
        throw 'Expected an absolute local drive path.'
    }
    $full = [IO.Path]::GetFullPath($Path)
    if ($full -eq [IO.Path]::GetPathRoot($full)) { return $full }
    return $full.TrimEnd('\')
}

# The shortcut starts node.exe directly. There is no shell or command string to
# interpret project names. Windows argv needs two slashes before a closing quote
# for each trailing backslash, including the one in a drive root.
function Format-PathArgument([string] $Path) {
    return '"' + ($Path -replace '(\\+)$', '$1$1') + '"'
}

# A marker tied to this copy of the installer and the recorded launch settings.
# An unrelated or manually edited shortcut with the same name must be left alone.
function Get-StartupMarker($Link) {
    $values = @($PSCommandPath, $Link.TargetPath, $Link.Arguments, $Link.WorkingDirectory, $Link.WindowStyle)
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        $hash = $sha.ComputeHash([Text.Encoding]::UTF8.GetBytes([string]::Join([char]0, $values)))
        return 'FoxHub Claude Code project host v1 ' + [Convert]::ToBase64String($hash)
    } finally { $sha.Dispose() }
}

function Write-StartupResult([string] $State, [bool] $Changed) {
    [pscustomobject]@{ state=$State; changed=$Changed; shortcut=$linkPath } | ConvertTo-Json -Compress
}

if (-not $PSBoundParameters.ContainsKey('StartupDirectory')) {
    $StartupDirectory = [Environment]::GetFolderPath([Environment+SpecialFolder]::Startup)
}
$folder = Get-LocalPath $StartupDirectory
if (-not [IO.Directory]::Exists($folder)) { throw 'Startup directory does not exist.' }
$linkPath = [IO.Path]::Combine($folder, 'FoxHub Claude Code Project Host.lnk')
$shell = New-Object -ComObject WScript.Shell
$current = $null
if (Test-Path -LiteralPath $linkPath) {
    $item = Get-Item -LiteralPath $linkPath -Force
    if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'Refusing to manage an unexpected Startup item.'
    }
    $current = $shell.CreateShortcut($linkPath)
    if ($current.Description -cne (Get-StartupMarker $current)) {
        throw 'Refusing to manage an unrelated or modified Startup shortcut.'
    }
}

if ($Action -eq 'status') {
    if ($current) { Write-StartupResult 'installed' $false }
    else { Write-StartupResult 'absent' $false }
    return
}
if ($Action -eq 'uninstall') {
    if ($current) { Remove-Item -LiteralPath $linkPath }
    Write-StartupResult 'absent' ([bool]$current)
    return
}

if (-not $Project -or $Project.Count -eq 0) {
    throw 'Desktop wake requires at least one explicitly authorized project directory.'
}
if (-not $PSBoundParameters.ContainsKey('NodePath')) {
    $NodePath = (Get-Command -Name node.exe -CommandType Application | Select-Object -First 1).Source
}
$node = Get-LocalPath $NodePath
if ([IO.Path]::GetFileName($node) -ine 'node.exe' -or -not [IO.File]::Exists($node)) {
    throw 'Select a local node.exe installation.'
}
$entry = Get-LocalPath ([IO.Path]::Combine($PSScriptRoot, 'project-host.mjs'))
if (-not [IO.File]::Exists($entry)) { throw 'Missing project-host.mjs beside this script.' }
$parts = @((Format-PathArgument $entry), 'login', '--desktop-wake')
foreach ($allowed in $Project) {
    $dir = Get-LocalPath $allowed
    if (-not [IO.Directory]::Exists($dir)) { throw 'Authorized project directory does not exist.' }
    $parts += '--project'
    $parts += Format-PathArgument $dir
}
$arguments = $parts -join ' '
if ($current) {
    if ($current.TargetPath -ine $node -or $current.Arguments -cne $arguments) {
        throw 'Startup configuration differs. Uninstall the existing shortcut before changing it.'
    }
    Write-StartupResult 'installed' $false
    return
}

# Round-trip through the Windows shortcut implementation before publishing.
# File.Move without overwrite also leaves a concurrently created item intact.
$temp = [IO.Path]::Combine([IO.Path]::GetTempPath(), [guid]::NewGuid().ToString('N') + '.lnk')
try {
    $link = $shell.CreateShortcut($temp)
    $link.TargetPath = $node
    $link.Arguments = $arguments
    $link.WorkingDirectory = $PSScriptRoot
    $link.WindowStyle = 7
    $link.Description = Get-StartupMarker $link
    $link.Save()
    $saved = $shell.CreateShortcut($temp)
    if ($saved.TargetPath -ine $node -or $saved.Arguments -cne $arguments -or
        $saved.WorkingDirectory -ine $PSScriptRoot -or $saved.WindowStyle -ne 7 -or
        $saved.Description -cne (Get-StartupMarker $saved)) {
        throw 'Windows did not preserve the complete shortcut settings.'
    }
    [IO.File]::Move($temp, $linkPath)
} finally {
    if ([IO.File]::Exists($temp)) { Remove-Item -LiteralPath $temp }
}
Write-StartupResult 'installed' $true
