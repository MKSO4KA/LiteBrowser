#!/usr/bin/env sh
# Builds the Violentmonkey fork and packs it into assets/violentmonkey.zip, which LiteBrowser embeds
# at compile time (see src/crx.rs). The PowerShell script does the same on Windows; both end in
# tools/pack-violentmonkey.mjs, so the build mark and the zip are produced by one implementation.
#
# Usage: tools/build-violentmonkey.sh [fork dir]
#
# The fork lives in its own repository. A checkout next to this one (../violentmonkey) is used when
# no directory is given; a checkout of only `patches/violentmonkey-host-eval.patch` on the documented
# base commit works just as well, which is what CI does.
set -eu

root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
fork=${1:-$root/../violentmonkey}
zip=$root/assets/violentmonkey.zip
dist=$fork/dist-mv3

if [ ! -f "$fork/package.json" ]; then
    echo "No Violentmonkey fork at $fork." >&2
    echo "Clone it first, or apply patches/violentmonkey-host-eval.patch to a checkout of the base" >&2
    echo "commit named in README.md, and pass that checkout as the argument." >&2
    exit 1
fi

# The fork's lockfile decides the toolchain. An existing node_modules is reused for a fast rebuild;
# CI starts without one, so it gets the frozen install that a release build needs.
if [ ! -d "$fork/node_modules" ]; then
    (cd "$fork" && pnpm install --frozen-lockfile)
fi
(cd "$fork" && pnpm build:mv3)

if [ ! -f "$dist/manifest.json" ]; then
    echo "The build left no manifest in $dist" >&2
    exit 1
fi

node "$root/tools/pack-violentmonkey.mjs" "$dist" "$zip"
node "$root/tools/check-violentmonkey-zip.mjs" "$zip"
