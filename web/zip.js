// Zip reading. The bundled library gives up on a damaged file and does not verify CRCs, so the directory is read here;
// fflate only does the decompression.
import { inflateSync, Inflate } from './vendor/fflate/browser.js';
import { t } from './i18n.js';

const MAX_UNPACKED = 1.5 * 1024 ** 3;
const LOCAL = 0x04034b50;
const CENTRAL = 0x02014b50;
const END = 0x06054b50;
const DESCRIPTOR = 0x08074b50;

const TABLE = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  return value;
});
function crc32(data) {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) crc = TABLE[(crc ^ data[i]) & 255] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function decodeName(bytes) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('latin1').decode(bytes);
  }
}

function centralRecords(bytes, view) {
  for (let end = bytes.length - 22; end >= Math.max(0, bytes.length - 65557); end--) {
    if (view.getUint32(end, true) !== END) continue;
    const count = view.getUint16(end + 10, true);
    let at = view.getUint32(end + 16, true);
    const records = [];
    for (let i = 0; i < count; i++) {
      if (at + 46 > bytes.length || view.getUint32(at, true) !== CENTRAL) return null;
      const nameSize = view.getUint16(at + 28, true);
      const local = view.getUint32(at + 42, true);
      if (local + 30 > bytes.length || view.getUint32(local, true) !== LOCAL) return null;
      records.push({
        name: decodeName(bytes.subarray(at + 46, at + 46 + nameSize)),
        method: view.getUint16(at + 10, true),
        crc: view.getUint32(at + 16, true),
        packed: view.getUint32(at + 20, true),
        size: view.getUint32(at + 24, true),
        start: local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true),
      });
      at += 46 + nameSize + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
    }
    return records;
  }
  return null;
}

/** Finds the record headers one by one when the directory is missing or damaged. */
function scanRecords(bytes, view) {
  const records = [];
  let at = 0;
  while (at + 30 <= bytes.length) {
    if (view.getUint32(at, true) !== LOCAL) {
      at++;
      continue;
    }
    const start = at + 30 + view.getUint16(at + 26, true) + view.getUint16(at + 28, true);
    const record = {
      name: decodeName(bytes.subarray(at + 30, at + 30 + view.getUint16(at + 26, true))),
      method: view.getUint16(at + 8, true),
      crc: view.getUint32(at + 14, true),
      packed: view.getUint32(at + 18, true),
      size: view.getUint32(at + 22, true),
      start,
    };
    if (view.getUint16(at + 6, true) & 8 && !record.packed) {
      // The sizes follow the data: look for the descriptor whose size matches its own position.
      record.packed = Math.max(0, bytes.length - start);
      record.size = null;
      for (let next = start; next + 16 <= bytes.length; next++) {
        if (view.getUint32(next, true) === DESCRIPTOR && view.getUint32(next + 8, true) === next - start) {
          record.crc = view.getUint32(next + 4, true);
          record.packed = next - start;
          record.size = view.getUint32(next + 12, true);
          break;
        }
      }
    }
    records.push(record);
    at = Math.max(start + record.packed, at + 4);
  }
  return records;
}

/** Returns what can be decompressed before the error in cut-off or corrupt data. */
function inflatePrefix(source) {
  const parts = [];
  const stream = new Inflate((part) => parts.push(part));
  try {
    for (let at = 0; at < source.length; at += 65536) stream.push(source.subarray(at, at + 65536), false);
  } catch { /* keep what was decompressed so far */ }
  const data = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let at = 0;
  for (const part of parts) {
    data.set(part, at);
    at += part.length;
  }
  return data;
}

/**
 * @returns {{ entries: Map<string, Uint8Array>, damage: { directory: boolean, bad: string[], lost: string[] } }}
 * `bad`: readable entries with a wrong checksum, `lost`: entries that cannot be read at all.
 */
export function readZip(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  let records = centralRecords(bytes, view);
  const damage = { directory: !records, bad: [], lost: [] };
  records ??= scanRecords(bytes, view);
  const entries = new Map();
  let total = 0;
  for (const { name: rawName, method, crc, packed, size, start } of records) {
    const name = rawName.replaceAll('\\', '/');
    if (name.endsWith('/')) continue;
    total += size ?? 0;
    if (packed === 0xffffffff || total > MAX_UNPACKED) throw new Error(t('error.tooBig'));
    const source = bytes.subarray(start, start + packed);
    let data = null;
    try {
      if (method === 0) data = source.slice();
      else if (method === 8) data = inflateSync(source, size === null ? undefined : { out: new Uint8Array(size) });
    } catch {
      // The files in a packed WAD can be checked one by one, so even a cut-off WAD is worth keeping.
      data = /^wad(_[^/]+)?\/[^/]+$/i.test(name) ? inflatePrefix(source) : null;
      if (!data?.length) data = null;
    }
    if (!data) {
      damage.lost.push(name);
      continue;
    }
    if (crc32(data) !== crc) damage.bad.push(name);
    entries.set(name, data);
  }
  return { entries, damage };
}
