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

# The build mark and the zip are written by the Node script that the shell build and the CI check
# use as well, so a zip packed here is the same one packed on any other platform: the mark is a hash
# of the build's own files (a manifest version does not change when the fork's code does), and the
# zip is packed with a fixed timestamp so two packs of the same build are byte-identical.
node (Join-Path $PSScriptRoot 'pack-violentmonkey.mjs') $dist $zip
if ($LASTEXITCODE) { exit $LASTEXITCODE }
