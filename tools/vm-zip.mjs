// Zip reading/writing and the build mark for the bundled Violentmonkey build.
//
// Why a hand-written zip: the packing and the check must run on Windows and on Linux CI with
// nothing but Node, which ships no zip module. The subset we need is small — stored and deflated
// entries, no zip64, no encryption. Anything else is a zip we did not pack ourselves.
//
// The build mark (build-id.txt) is a hash of the build's own files, so an extension rebuilt from
// changed sources gets a new mark even though the manifest version stays the same; the app compares
// it with the installed copy and reinstalls when it differs (src/crx.rs). The formula below is the
// one the packing script used before it moved here, and the checker repeats it, so a zip is only
// valid when its mark matches the files it carries.
import { createHash } from 'node:crypto';
import { deflateRawSync, inflateRawSync } from 'node:zlib';

const EOCD_SIG = 0x06054b50;
const CENTRAL_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;
// A fixed timestamp (the earliest a zip can express, 1980-01-01 00:00) keeps a repack of unchanged
// files byte-identical, so two builds of the same sources can be compared as files, not just marks.
const DOS_TIME = 0;
const DOS_DATE = 0x21;
// A regular file, 0644. Written as a plain multiplication: `0644 << 16` overflows into a negative
// signed 32-bit number, and the field is unsigned.
const EXTERNAL_ATTR = 0o100644 * 0x10000;

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c;
  }
  return table;
})();

function crc32(bytes) {
  let crc = -1;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ -1) >>> 0;
}

const normalize = (path) => path.replaceAll('\\', '/');

/**
 * Reads a zip into a Map of entry name (forward slashes) to uncompressed bytes.
 * Directory entries are dropped: the app only ever unpacks files.
 */
export function readZip(buffer) {
  if (buffer.length < 22) throw new Error('not a zip: too short');
  let end = -1;
  // The end-of-central-directory record closes the file, followed by an optional comment of up to
  // 64 KB, so the signature is searched for from the end.
  for (let i = buffer.length - 22; i >= 0 && i >= buffer.length - 22 - 0xffff; i--) {
    if (buffer.readUInt32LE(i) === EOCD_SIG) {
      end = i;
      break;
    }
  }
  if (end < 0) throw new Error('not a zip: no end of central directory record');
  const count = buffer.readUInt16LE(end + 10);
  let offset = buffer.readUInt32LE(end + 16);
  const entries = new Map();
  for (let i = 0; i < count; i++) {
    if (buffer.readUInt32LE(offset) !== CENTRAL_SIG) throw new Error(`bad central directory entry #${i}`);
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const size = buffer.readUInt32LE(offset + 24);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = normalize(buffer.toString('utf8', offset + 46, offset + 46 + nameLength));
    offset += 46 + nameLength + extraLength + commentLength;
    if (name.endsWith('/')) continue;
    if (buffer.readUInt32LE(localOffset) !== LOCAL_SIG) throw new Error(`${name}: bad local header`);
    // The local header carries the name and extra field lengths again, and they may differ from
    // the central ones, so the body offset is computed from the local header itself.
    const dataStart =
      localOffset + 30 + buffer.readUInt16LE(localOffset + 26) + buffer.readUInt16LE(localOffset + 28);
    const raw = buffer.subarray(dataStart, dataStart + compressedSize);
    let data;
    if (method === 0) data = raw;
    else if (method === 8) data = inflateRawSync(raw);
    else throw new Error(`${name}: unsupported compression method ${method}`);
    if (data.length !== size) throw new Error(`${name}: expected ${size} bytes, got ${data.length}`);
    entries.set(name, data);
  }
  return entries;
}

/** Packs entries (name to bytes) into a zip with a fixed timestamp, so a repack is byte-stable. */
export function writeZip(entries) {
  const names = [...entries.keys()].map(normalize).sort();
  const locals = [];
  const central = [];
  let offset = 0;
  for (const name of names) {
    const data = entries.get(name);
    if (!data) throw new Error(`no bytes for ${name}`);
    const nameBytes = Buffer.from(name, 'utf8');
    // Deflate only when it pays off: a few tiny files (build-id.txt, an empty locale) grow instead.
    const deflated = deflateRawSync(data, { level: 9 });
    const stored = deflated.length >= data.length;
    const body = stored ? data : deflated;
    const method = stored ? 0 : 8;
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(LOCAL_SIG, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0, 6); // flags
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28); // extra length
    locals.push(local, nameBytes, body);

    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(CENTRAL_SIG, 0);
    entry.writeUInt16LE(20, 4); // version made by
    entry.writeUInt16LE(20, 6); // version needed
    entry.writeUInt16LE(0, 8); // flags
    entry.writeUInt16LE(method, 10);
    entry.writeUInt16LE(DOS_TIME, 12);
    entry.writeUInt16LE(DOS_DATE, 14);
    entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(body.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(nameBytes.length, 28);
    entry.writeUInt16LE(0, 30); // extra length
    entry.writeUInt16LE(0, 32); // comment length
    entry.writeUInt16LE(0, 34); // disk number
    entry.writeUInt16LE(0, 36); // internal attributes
    entry.writeUInt32LE(EXTERNAL_ATTR, 38); // external attributes: a regular file
    entry.writeUInt32LE(offset, 42);
    central.push(entry, nameBytes);

    offset += local.length + nameBytes.length + body.length;
  }
  const centralSize = central.reduce((sum, part) => sum + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(EOCD_SIG, 0);
  end.writeUInt16LE(0, 4); // disk number
  end.writeUInt16LE(0, 6); // disk with the central directory
  end.writeUInt16LE(names.length, 8);
  end.writeUInt16LE(names.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20); // comment length
  return Buffer.concat([...locals, ...central, end]);
}

/**
 * The build mark of a packed build: a hash of every file except the mark itself.
 * `files` is a list of `[relativePath, bytes]`; the paths are sorted here, the same way the checker
 * sorts them, so the mark does not depend on the order a caller happened to find files in.
 */
export function buildId(files) {
  const lines = files
    .map(([path, bytes]) => [normalize(path), bytes])
    .filter(([path]) => path !== 'build-id.txt')
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(
      ([path, bytes]) =>
        `${path} ${bytes.length} ${createHash('sha256').update(bytes).digest('hex').toUpperCase()}\n`,
    );
  return createHash('sha256').update(Buffer.from(lines.join(''), 'utf8')).digest('hex');
}
