#Requires -Version 7.0
param([switch]$WithRuntime)
$ErrorActionPreference = 'Stop'
if (!$IsWindows) { throw 'Windows x64 build required.' }
$gui = Split-Path $PSScriptRoot
$release = Join-Path $gui 'src-tauri/target/release'
$version = (Get-Content "$gui/package.json" -Raw | ConvertFrom-Json).version
$name = "GENAI-Login-$version-windows-x64"
$output = New-Item -Force -ItemType Directory "$release/bundle/portable"
$destination = Join-Path $output.FullName "$name.zip"
$tempZip = "$destination.$([guid]::NewGuid()).tmp"
$config = if ($WithRuntime) { 'target/desktop.json' } else { 'bundle.windows.json' }
$manifest = Get-Content "$gui/src-tauri/$config" -Raw | ConvertFrom-Json -AsHashtable
$archive = [IO.Compression.ZipFile]::Open($tempZip, 'Create')
function Add-PortableFile([string]$Source, [string]$Relative) {
    $entry = "$name/" + $Relative.Replace('\','/')
    [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive, $Source, $entry)
}
try {
    Add-PortableFile "$release/genai-login-gui.exe" 'genai-login-gui.exe'
    Add-PortableFile "$gui/../../LICENSE" 'LICENSE'
    Add-PortableFile "$gui/../../README.md" 'README.md'
    foreach ($target in $manifest.bundle.resources.Values) {
        $item = Get-Item -LiteralPath (Join-Path $release $target)
        if (!$item.PSIsContainer) {
            Add-PortableFile $item.FullName $target
            continue
        }
        # Enumerate the clean npm install, excluding stale files from earlier Tauri builds.
        $source = Join-Path "$gui/.." $target
        foreach ($file in Get-ChildItem -LiteralPath $source -Recurse -File -Force) {
            $relative = [IO.Path]::GetRelativePath($source, $file.FullName)
            Add-PortableFile $file.FullName "$target$relative"
        }
    }
} finally {
    $archive.Dispose()
}
[IO.File]::Move($tempZip, $destination, $true)
Get-FileHash -LiteralPath $destination -Algorithm SHA256
