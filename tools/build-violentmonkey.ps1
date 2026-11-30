# Builds the Violentmonkey fork and packs it into assets/violentmonkey.zip, which LiteBrowser
# embeds at compile time (see src/crx.rs). The fork itself lives in its own repository.
param(
    [string]$ForkDir = '',
    [string]$Target = 'https://github.com/violentmonkey/violentmonkey'
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
if (-not $ForkDir) { $ForkDir = Join-Path (Split-Path -Parent $root) 'violentmonkey' }
$zip = Join-Path $root 'assets\violentmonkey.zip'
$dist = Join-Path $ForkDir 'dist-mv3'

if (-not (Test-Path (Join-Path $ForkDir 'package.json'))) {
    Write-Host "No Violentmonkey fork at $ForkDir."
    Write-Host "Clone it first: git clone $Target `"$ForkDir`""
    exit 1
}

Push-Location $ForkDir
try {
    # The fork's own lockfile decides the toolchain, so an existing node_modules is reused.
    if (-not (Test-Path 'node_modules')) { cmd /c 'pnpm install --frozen-lockfile'; if ($LASTEXITCODE) { exit $LASTEXITCODE } }
    cmd /c 'pnpm build:mv3'
    if ($LASTEXITCODE) { exit $LASTEXITCODE }
} finally {
    Pop-Location
}

if (-not (Test-Path (Join-Path $dist 'manifest.json'))) { throw "The build left no manifest in $dist" }

Add-Type -AssemblyName System.IO.Compression.FileSystem
if (Test-Path $zip) { Remove-Item $zip -Force }
[System.IO.Compression.ZipFile]::CreateFromDirectory($dist, $zip, [System.IO.Compression.CompressionLevel]::Optimal, $false)

$manifest = Get-Content (Join-Path $dist 'manifest.json') -Raw | ConvertFrom-Json
$size = '{0:N1} MB' -f ((Get-Item $zip).Length / 1MB)
Write-Host "Packed Violentmonkey $($manifest.version) into $zip ($size)"
