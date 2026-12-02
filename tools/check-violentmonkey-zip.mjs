#!/usr/bin/env node
// Checks the packed Violentmonkey build in this repository against what it has to contain.
//
// Usage: node tools/check-violentmonkey-zip.mjs [zip] [--expect-build-id <id>] [--quiet]
//
// What is checked, and why:
//  - the zip opens and carries manifest.json, so the app can install it at all;
//  - build-id.txt is present and equals the mark recomputed from the files the zip carries. A zip
//    assembled from parts of two builds (or edited after packing) passes no other test: the mark is
//    what tells an existing install that the extension changed, so a wrong mark means the app keeps
//    the old build or reinstalls on every start.
//  - the markers below appear in the build. They are the parts of the fork this repository depends
//    on — the isolated world the host owns (`lb-realm`), the wrapped code delivery
//    (`GetWrappedCode`) and the cache decision per document (`persistAcrossSessions`) — so a zip
//    built from upstream Violentmonkey without our patch fails here instead of in the browser.
//
// A zip is not compared byte for byte with a fresh build: webpack output and deflate both vary with
// the Node and pnpm versions, and `pnpm build:mv3` writes the same sources differently on another
// machine. The mark and the markers are what is stable across builds, so they are what is compared.
import { readFile } from 'node:fs/promises';
import { buildId, readZip } from './vm-zip.mjs';

/** Markers of this repository's fork: a build without them is not our extension. */
const MARKERS = ['lb-realm', 'GetWrappedCode', 'persistAcrossSessions'];

const MARK = 'build-id.txt';

async function main() {
  const args = process.argv.slice(2);
  const expectIndex = args.indexOf('--expect-build-id');
  const expected = expectIndex >= 0 ? args.splice(expectIndex, 2)[1] : null;
  const quiet = args.includes('--quiet');
  const zipPath = args.find((arg) => !arg.startsWith('--')) ?? 'assets/violentmonkey.zip';

  const failures = [];
  const fail = (message) => failures.push(message);

  let entries;
  try {
    entries = readZip(await readFile(zipPath));
  } catch (error) {
    console.error(`check-violentmonkey-zip: ${zipPath}: ${error.message}`);
    process.exit(1);
  }

  const manifestBytes = entries.get('manifest.json');
  let version = '?';
  if (!manifestBytes) {
    fail('no manifest.json — the app would refuse the extension');
  } else {
    try {
      version = JSON.parse(manifestBytes.toString('utf8')).version ?? '?';
    } catch {
      fail('manifest.json is not valid JSON');
    }
  }

  const markBytes = entries.get(MARK);
  const mark = markBytes ? markBytes.toString('utf8').trim() : '';
  if (!markBytes) fail(`no ${MARK} — the app cannot tell this build from the installed one`);
  else if (!/^[0-9a-f]{64}$/.test(mark)) fail(`${MARK} is not a sha256 mark: "${mark}"`);

  if (mark) {
    const recomputed = buildId([...entries].filter(([name]) => name !== MARK));
    if (recomputed !== mark) {
      fail(
        `${MARK} does not match the files in the zip: ` +
          `marked ${mark.slice(0, 12)}, files give ${recomputed.slice(0, 12)}`,
      );
    }
  }

  if (expected && mark !== expected) {
    fail(
      `the zip was built from other sources than this commit: ` +
        `committed ${mark.slice(0, 12)}, fresh build ${expected.slice(0, 12)} — run \`make vm\` and commit the zip`,
    );
  }

  // The markers live in the built scripts, so every file is searched as text.
  const text = [...entries.values()].map((bytes) => bytes.toString('latin1')).join('\n');
  for (const marker of MARKERS) {
    if (!text.includes(marker)) fail(`no marker "${marker}" — the build is not this repository's fork`);
  }

  if (failures.length) {
    console.error(`check-violentmonkey-zip: ${zipPath} FAILED`);
    for (const message of failures) console.error(`  - ${message}`);
    process.exit(1);
  }
  if (!quiet) {
    console.log(
      `check-violentmonkey-zip: ${zipPath} OK — Violentmonkey ${version}, ` +
        `${entries.size} files, build ${mark.slice(0, 12)}, markers ${MARKERS.join(', ')}`,
    );
  }
}

main().catch((error) => {
  console.error(`check-violentmonkey-zip: ${error.message}`);
  process.exit(1);
});
