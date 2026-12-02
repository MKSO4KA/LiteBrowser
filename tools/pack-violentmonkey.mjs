#!/usr/bin/env node
// Packs a built Violentmonkey folder into the zip LiteBrowser embeds, writing the build mark first.
//
// Usage: node tools/pack-violentmonkey.mjs <built folder> <output zip>
//
// Both tools/build-violentmonkey.ps1 and tools/build-violentmonkey.sh end here, so the mark and the
// zip are produced by one implementation no matter which platform built the extension. Keeping the
// formula in one place is what makes the mark of a fresh build comparable with the mark of the zip
// committed in this repository — the CI check in .github/workflows/build.yml relies on that.
import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { buildId, writeZip } from './vm-zip.mjs';

const MARK = 'build-id.txt';

/** Every file under `dir`, as `[relativePath, bytes]` with forward slashes. */
async function collect(dir) {
  const files = [];
  async function walk(current) {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile()) files.push([relative(dir, path).split(sep).join('/'), await readFile(path)]);
    }
  }
  await walk(dir);
  // Sorted by path so the order of `readdir` never leaks into the packed zip.
  return files.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

async function main() {
  const [dist, zip] = process.argv.slice(2);
  if (!dist || !zip) {
    console.error('usage: node tools/pack-violentmonkey.mjs <built folder> <output zip>');
    process.exit(2);
  }
  await stat(join(dist, 'manifest.json')).catch(() => {
    throw new Error(`${dist} has no manifest.json — run pnpm build:mv3 first`);
  });

  const files = await collect(dist);
  const id = buildId(files);
  // No trailing newline: src/crx.rs trims the mark before comparing it.
  await writeFile(join(dist, MARK), id, 'ascii');

  const entries = new Map(files);
  entries.set(MARK, Buffer.from(id, 'ascii'));
  await writeFile(zip, writeZip(entries));

  const manifest = JSON.parse(await readFile(join(dist, 'manifest.json'), 'utf8'));
  const size = (await stat(zip)).size;
  console.log(
    `Packed Violentmonkey ${manifest.version} build ${id.slice(0, 12)} into ${zip} ` +
      `(${files.length + 1} files, ${(size / 1024 / 1024).toFixed(2)} MB)`,
  );
}

main().catch((error) => {
  console.error(`pack-violentmonkey: ${error.message}`);
  process.exit(1);
});
