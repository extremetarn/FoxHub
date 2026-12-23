# SPDX-License-Identifier: AGPL-3.0-only
#Requires -Version 7.2
[CmdletBinding()]
param(
    [string]$Dotnet = 'dotnet',
    [string]$NodeDirectory,
    [string]$OutputDirectory = (Join-Path $PSScriptRoot '../artifacts'),
    [uri]$SourceUrl
)
$ErrorActionPreference = 'Stop'
if (-not $IsWindows) { throw 'Build the Windows x64 desktop package on Windows.' }
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$version = (Get-Content -Raw -LiteralPath (Join-Path $root 'package.json') | ConvertFrom-Json).version
if (!$SourceUrl) { $SourceUrl = "https://github.com/extremetarn/FoxHub/tree/v$version" }
if ($SourceUrl.Scheme -ne 'https') { throw 'Use a public HTTPS URL for the corresponding source.' }
$out = [IO.Path]::GetFullPath($OutputDirectory)
$work = Join-Path $out ("build-" + [guid]::NewGuid().ToString('N'))
$publish = Join-Path $work 'publish'
$bundle = Join-Path $work 'FoxHub'
$zip = Join-Path $out "FoxHub-$version-windows-x64.zip"
if (Test-Path -LiteralPath $zip) { throw "Use a new output directory. File already exists at $zip" }
foreach ($dir in @('runtime','licenses','hub/examples')) {
    [IO.Directory]::CreateDirectory((Join-Path $bundle $dir)) | Out-Null
}

# Official Windows x64 distribution from nodejs.org/dist/v24.22.1/SHASUMS256.txt.
$nodeVersion = '24.22.1'
$nodeSha = 'D702DAA815EABBFF763C7D3808E235CF031CF2CA70211B56847BC72F51E240E5'
if (!$NodeDirectory) {
    $archive = Join-Path $work 'node.zip'
    Invoke-WebRequest "https://nodejs.org/dist/v$nodeVersion/node-v$nodeVersion-win-x64.zip" -OutFile $archive
    if ((Get-FileHash $archive).Hash -ne 'D2046D28C2C3DCD211AC5145C0BF30E2047EF9DFB306693C8C6E2ECCD8B95FA5') {
        throw 'Unexpected Node.js distribution checksum.'
    }
    Expand-Archive -LiteralPath $archive -DestinationPath $work
    $NodeDirectory = Join-Path $work "node-v$nodeVersion-win-x64"
}
$node = Join-Path $NodeDirectory 'node.exe'
if ((Get-FileHash $node).Hash -ne $nodeSha) { throw 'Unexpected node.exe checksum.' }
Copy-Item -LiteralPath $node -Destination (Join-Path $bundle 'runtime/node.exe')
Copy-Item -LiteralPath (Join-Path $NodeDirectory 'LICENSE') -Destination (Join-Path $bundle 'licenses/Node.js.txt')

$project = Join-Path $root 'foxhub-app/FoxHubApp.csproj'
& $Dotnet publish $project -c Release -r win-x64 --self-contained true -o $publish --nologo `
    -p:PublishSingleFile=true -p:IncludeNativeLibrariesForSelfExtract=true `
    -p:EnableCompressionInSingleFile=true -p:PublishTrimmed=false `
    -p:DebugSymbols=false -p:DebugType=None -p:IncludeSourceRevisionInInformationalVersion=false
if ($LASTEXITCODE -ne 0) { throw 'Desktop publish failed.' }
Copy-Item -LiteralPath (Join-Path $publish 'FoxHub.exe') -Destination $bundle
if ((Get-Item (Join-Path $bundle 'FoxHub.exe')).VersionInfo.ProductVersion -ne $version) {
    throw 'Desktop and service versions must match.'
}
$assets = Get-Content -Raw -LiteralPath (Join-Path $root 'foxhub-app/obj/project.assets.json') | ConvertFrom-Json -AsHashtable
$nuget = @($assets.packageFolders.Keys)[0]
$target = $assets.project.frameworks.Values | Select-Object -First 1
function Copy-Notice([string]$package, [string]$file, [string]$to) {
    $key = $target.downloadDependencies | Where-Object { $_.name -eq $package } | Select-Object -First 1
    if ($key) {
        $ver = $key.version.TrimStart('[').Split(',')[0]
        $path = Join-Path $nuget $package $ver $file
    } else {
        $lib = $assets.libraries.Keys | Where-Object { $_.StartsWith("$package/") } | Select-Object -First 1
        if (!$lib) { throw "Missing dependency in restore metadata: $package" }
        $path = Join-Path $nuget $assets.libraries[$lib].path $file
    }
    Copy-Item -LiteralPath $path -Destination (Join-Path $bundle "licenses/$to.txt")
}
Copy-Notice 'Microsoft.NETCore.App.Runtime.win-x64' 'LICENSE.TXT' 'dotnet'
Copy-Notice 'Microsoft.NETCore.App.Runtime.win-x64' 'THIRD-PARTY-NOTICES.TXT' 'dotnet-notices'
Copy-Notice 'Microsoft.WindowsDesktop.App.Runtime.win-x64' 'LICENSE' 'WindowsDesktop'
Copy-Notice 'Microsoft.Web.WebView2' 'LICENSE.txt' 'WebView2'
Copy-Notice 'Microsoft.Web.WebView2' 'NOTICE.txt' 'WebView2-notices'

# Only the application files below can enter the portable archive.
$files = @(
    'archives.mjs','attachments.mjs','codex-executable.mjs','adapter-policy.mjs','adapter-validate.mjs','agent.mjs','cards.mjs','checkpoint-input.mjs',
    'codex-adapter.mjs','codex-catalog.mjs','codex-desktop-client.mjs','codex-project-session.mjs',
    'codex-dispatcher.mjs','codex-hub-wake.mjs','codex-lifecycle.mjs','codex-rpc.mjs',
    'config.mjs','handoff.mjs','mcp.mjs','mcp-images.mjs','projects.mjs','retry.mjs','server.mjs','LICENSE',
    'colleague-memory.mjs','private-markdown.mjs','colleague-tools.mjs','read-rule.mjs',
    'codex-unread-hook.mjs','codex-hooks.mjs',
    'git-panel.mjs','git-remote.mjs','git-sync.mjs','panel/git.js','panel/git.css',
    'panel/index.html','panel/i18n.js','panel/fr.json','panel/ja.json','panel/it.json','panel/ru.json',
    'panel/app.js','panel/style.css','panel/mark.png','panel/valley.svg',
    'examples/demo.mjs','examples/echo.mjs','examples/project-host.mjs','examples/agent-plugin.mjs',
    'docs/agents.md','adapters/CONTRACT.md'
)
foreach ($file in $files) {
    $dest = Join-Path $bundle 'hub' $file
    [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($dest)) | Out-Null
    Copy-Item -LiteralPath (Join-Path $root $file) -Destination $dest
}
foreach ($file in @('LICENSE','zcode-extension/.zcode-plugin/plugin.json','zcode-extension/extension/main.mjs')) {
    $dest = Join-Path $bundle $file
    [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($dest)) | Out-Null
    Copy-Item -LiteralPath (Join-Path $root $file) -Destination $dest
}
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'stop.mjs') -Destination (Join-Path $bundle 'hub/stop.mjs')
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'Quick Start.txt') -Destination $bundle
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'Codex Hooks.cmd') -Destination $bundle
Set-Content -LiteralPath (Join-Path $bundle 'SOURCE.txt') -Encoding utf8 -Value $SourceUrl.AbsoluteUri
foreach ($item in @(@('Demo','examples\demo.mjs'),@('Stop FoxHub','stop.mjs'))) {
    @('@echo off', ('"%~dp0runtime\node.exe" "%~dp0hub\' + $item[1] + '"'), 'if errorlevel 1 pause') |
        Set-Content -LiteralPath (Join-Path $bundle ($item[0]+'.cmd')) -Encoding ascii
}
[IO.Compression.ZipFile]::CreateFromDirectory($bundle, $zip, [IO.Compression.CompressionLevel]::Optimal, $true)
$sum = (Get-FileHash -LiteralPath $zip).Hash.ToLowerInvariant()
Set-Content -LiteralPath "$zip.sha256" -Encoding ascii -Value "$sum  $([IO.Path]::GetFileName($zip))"
Get-Item -LiteralPath $zip, "$zip.sha256" | Select-Object FullName, Length
