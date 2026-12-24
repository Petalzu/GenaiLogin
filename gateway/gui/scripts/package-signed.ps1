#Requires -Version 7.0
[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidatePattern('^[0-9A-Fa-f]{40}$')][string]$Thumbprint,
    [Parameter(Mandatory)][uri]$TimestampUrl
)
$ErrorActionPreference = 'Stop'
if (!$IsWindows) { throw 'This build requires Windows.' }
if (!$TimestampUrl.IsAbsoluteUri -or $TimestampUrl.Scheme -notin 'http','https') {
    throw 'Specify the RFC 3161 timestamp service issued by your certificate provider.'
}
$cert = Get-Item -LiteralPath "Cert:\CurrentUser\My\$Thumbprint" -ErrorAction Stop
$usage = $cert.Extensions | Where-Object {
    $_ -is [System.Security.Cryptography.X509Certificates.X509EnhancedKeyUsageExtension]
} | ForEach-Object { $_.EnhancedKeyUsages }
if (!$cert.HasPrivateKey -or !$cert.Verify() -or
    '1.3.6.1.5.5.7.3.3' -notin $usage.Value) {
    throw 'A trusted code signing certificate with a private key is required.'
}
$signTool = (Get-Command signtool.exe -ErrorAction Stop).Source
function Assert-TrustedSignature([string]$Path) {
    $signature = Get-AuthenticodeSignature -LiteralPath $Path
    if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Thumbprint -ne $Thumbprint -or
        !$signature.TimeStamperCertificate) { throw "Signature verification failed for $Path" }
}

Push-Location (Join-Path $PSScriptRoot '..')
try {
    $version = (Get-Content package.json -Raw | ConvertFrom-Json).version
    cargo.exe build --locked --release --manifest-path ../Cargo.toml
    if ($LASTEXITCODE) { throw 'Gateway build failed.' }
    $staging = "target/signed-$([guid]::NewGuid())"
    $directory = New-Item -ItemType Directory -Path "src-tauri/$staging"
    $gateway = Join-Path $directory.FullName 'genai-login-gateway.exe'
    Copy-Item -LiteralPath '../target/release/genai-login-gateway.exe' -Destination $gateway
    & $signTool sign /sha1 $Thumbprint /fd SHA256 /tr $TimestampUrl.AbsoluteUri /td SHA256 $gateway
    if ($LASTEXITCODE) { throw 'Gateway signing failed.' }
    Assert-TrustedSignature $gateway
    $config = Get-Content src-tauri/bundle.windows.json -Raw | ConvertFrom-Json -AsHashtable
    $config.bundle.resources.Remove('../../target/release/genai-login-gateway.exe')
    $config.bundle.resources["$staging/genai-login-gateway.exe"] = 'genai-login-gateway.exe'
    $config.bundle.windows = @{
        certificateThumbprint = $Thumbprint
        digestAlgorithm = 'sha256'
        timestampUrl = $TimestampUrl.AbsoluteUri
        tsp = $true
    }
    $file = Join-Path $directory.FullName 'signing.json'
    $config | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $file -Encoding utf8NoBOM
    npm.cmd run tauri -- build --config $file -- --locked
    if ($LASTEXITCODE) { throw 'Signed desktop build failed.' }
    $release = 'src-tauri/target/release'
    Assert-TrustedSignature "$release/genai-login-gui.exe"
    Assert-TrustedSignature "$release/bundle/msi/GENAI Login_${version}_x64_en-US.msi"
    Assert-TrustedSignature "$release/bundle/nsis/GENAI Login_${version}_x64-setup.exe"
    Write-Host 'Verified the gateway, desktop app and both Windows x64 installers.'
} finally {
    Pop-Location
}
