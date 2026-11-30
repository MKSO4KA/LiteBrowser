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

# A manifest version alone does not change when the fork's code does, so a rebuilt extension
# would never replace the copy an existing install already unpacked. The id below is a hash of the
# build's own files; the app compares it on startup and reinstalls when it differs.
$files = Get-ChildItem $dist -Recurse -File | Where-Object { $_.Name -ne 'build-id.txt' } | Sort-Object FullName
$sha = [System.Security.Cryptography.SHA256]::Create()
$buffer = New-Object System.Text.StringBuilder
foreach ($file in $files) {
    $relative = $file.FullName.Substring($dist.Length).Replace('\', '/')
    $hash = [System.BitConverter]::ToString($sha.ComputeHash([System.IO.File]::ReadAllBytes($file.FullName))).Replace('-', '')
    [void]$buffer.Append("$relative $($file.Length) $hash`n")
}
$buildId = [System.BitConverter]::ToString(
    $sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($buffer.ToString()))).Replace('-', '').ToLower()
Set-Content -Path (Join-Path $dist 'build-id.txt') -Value $buildId -NoNewline -Encoding ascii

Add-Type -AssemblyName System.IO.Compression.FileSystem
if (Test-Path $zip) { Remove-Item $zip -Force }
[System.IO.Compression.ZipFile]::CreateFromDirectory($dist, $zip, [System.IO.Compression.CompressionLevel]::Optimal, $false)

$manifest = Get-Content (Join-Path $dist 'manifest.json') -Raw | ConvertFrom-Json
$size = '{0:N1} MB' -f ((Get-Item $zip).Length / 1MB)
Write-Host "Packed Violentmonkey $($manifest.version) build $($buildId.Substring(0, 12)) into $zip ($size)"
