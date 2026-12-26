// Mod packages. `.fantome` and `.modpkg` are read into the same structure, so the rest of the app never sees a difference.
// The `.fantome` layout is described in ltk_fantome/DESIGN.md.
import { zipSync, strToU8, strFromU8 } from './vendor/fflate/browser.js';
import { hashPath, openWad, buildWad, readModpkg, rebuildModpkg } from './core.js';
import { readZip } from './zip.js';
import { t } from './i18n.js';

const HEX_NAME = /^[0-9a-f]{16}(\.[^/]*)?$/i;
const WAD_SUFFIX = /\.wad(\.client|\.mobile)?$/i;

export const id = (hash) => hash.toString(16).padStart(16, '0');
export const wadChampion = (name) => name.replace(/\.wad(\.client|\.mobile)?$/i, '').replace(/\.[a-z]{2}_[a-z]{2}$/i, '');

/** Tells the file type from its contents, not from its name. */
export function magic(data) {
  const text = String.fromCharCode(...data.subarray(0, 8));
  if (text.startsWith('\x33\x22\x11\0')) return 'skn';
  if (text.slice(4) === '\xc3\x4f\xfd\x22' || text === 'r3d2sklt') return 'skl';
  if (text === 'r3d2anmd' || text === 'r3d2canm') return 'anm';
  if (text.startsWith('TEX\0')) return 'tex';
  if (text.startsWith('DDS ')) return 'dds';
  if (text.startsWith('PROP') || text.startsWith('PTCH')) return 'bin';
  return null;
}

/** A root file named with 16 hexadecimal digits is named after its own hash. */
const entryHash = (path) => (HEX_NAME.test(path) ? BigInt(`0x${path.slice(0, 16)}`) : hashPath(path));

// ---- info.json ----

const infoKey = (info, name) => Object.keys(info).find((key) => key.toLowerCase() === name.toLowerCase());
export const infoField = (info, name) => {
  const value = info[infoKey(info, name)];
  return typeof value === 'string' || typeof value === 'number' ? String(value) : '';
};
export const hasInfoText = (info, name) => typeof info[infoKey(info, name)] === 'string';
export function setInfoField(info, name, value) {
  info[infoKey(info, name) ?? name] = value;
}

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** Removes extra commas before a closing bracket and leaves strings alone. */
const withoutTrailingCommas = (text) => text.replace(/("(?:[^"\\]|\\.)*")|,(\s*[}\]])/g, (all, string, close) => string ?? close);

/** @returns {{ info: object, state: 'ok' | 'commas' | 'invalid', raw: string }} */
function parseInfo(data) {
  const raw = strFromU8(data).replace(/^\uFEFF/, '');
  for (const [state, text] of [['ok', raw], ['commas', withoutTrailingCommas(raw)]]) {
    try {
      const info = JSON.parse(text);
      if (isObject(info)) return { info, state, raw };
    } catch { /* try the next variant */ }
  }
  return { info: {}, state: 'invalid', raw };
}

// ---- Reading ----

function readFantome(bytes) {
  const { entries, damage } = readZip(bytes);
  const find = (wanted) => [...entries.keys()].find((name) => name.toLowerCase() === wanted);
  const infoName = find('meta/info.json');
  const hasContent = [...entries.keys()].some((name) => /^(wad|raw)(_[^/]+)?\//i.test(name));
  if (!infoName && !hasContent) throw new Error(t('error.notFantome'));
  const parsed = infoName ? parseInfo(entries.get(infoName)) : { info: {}, state: 'missing', raw: '' };
  return {
    format: 'fantome', entries, info: parsed.info, infoName: infoName ?? 'META/info.json', coverName: find('meta/image.png'),
    damage: { ...damage, info: parsed.state, infoRaw: parsed.raw },
  };
}

async function toPng(image) {
  const bitmap = await createImageBitmap(new Blob([image]));
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  canvas.getContext('2d').drawImage(bitmap, 0, 0);
  bitmap.close();
  return new Uint8Array(await (await canvas.convertToBlob({ type: 'image/png' })).arrayBuffer());
}

async function readPackage(bytes) {
  let pack;
  try {
    pack = readModpkg(bytes);
  } catch (error) {
    throw new Error(t('error.modpkg', { error: error.message }));
  }
  const info = { ...pack.info };
  const extra = pack.layers.filter((layer) => layer.Name !== 'base' || Object.keys(layer.StringOverrides ?? {}).length);
  if (extra.length) info.Layers = Object.fromEntries(extra.map((layer) => [layer.Name, layer]));
  const entries = new Map([['META/info.json', infoBytes(info)]]);
  // .modpkg stores WAD names in lower case; the proper spelling comes from the champion list in its metadata.
  const wadName = (wad) => {
    const champion = pack.champions.find((name) => name.toLowerCase() === wadChampion(wad).toLowerCase());
    return champion ? champion + wad.slice(champion.length) : wad[0].toUpperCase() + wad.slice(1);
  };
  for (const file of pack.files) {
    const folder = file.layer === 'base' ? 'WAD' : `WAD_${file.layer}`;
    entries.set(`${folder}/${wadName(file.wad)}/${file.path || `${id(file.hash)}.${magic(file.data) ?? 'bin'}`}`, file.data);
  }
  let coverName;
  if (pack.cover) {
    try {
      entries.set('META/image.png', await toPng(pack.cover));
      coverName = 'META/image.png';
    } catch { /* a broken cover must not keep the mod from opening */ }
  }
  return {
    format: 'modpkg', entries, info, infoName: 'META/info.json', coverName, packageFiles: pack.files.map(({ hash, layer, wad }) => ({ hash, layer, wad })),
    damage: { directory: false, bad: [], lost: pack.errors.map((item) => item.path), info: 'ok', infoRaw: '' },
  };
}

/** Opens a package. Contents are read by hash through `files` (loose files) and `packed` (packed WADs). */
export async function openMod(bytes) {
  const isPackage = strFromU8(bytes.subarray(0, 8), true) === '_modpkg_';
  const mod = isPackage ? await readPackage(bytes) : readFantome(bytes);
  Object.assign(mod, { bytes, wads: new Map(), raw: new Map(), files: new Map(), names: new Map(), packed: [], contents: null });
  const layers = new Set();
  for (const name of mod.entries.keys()) {
    const [top, ...rest] = name.split('/');
    if (/^raw$/i.test(top) && rest.length) mod.raw.set(rest.join('/'), name);
    const layer = /^wad_([a-z0-9_-]+)$/i.exec(top);
    if (layer) layers.add(layer[1]);
    if (!/^wad$/i.test(top) || !rest.length) continue;
    const key = rest[0].toLowerCase();
    if (!mod.wads.has(key)) mod.wads.set(key, { name: rest[0], packed: null, open: null, files: new Map() });
    if (rest.length === 1) mod.wads.get(key).packed = name;
    else mod.wads.get(key).files.set(rest.slice(1).join('/'), name);
  }
  mod.layers = [...layers];
  const add = (path, entry) => {
    const hash = entryHash(path);
    mod.files.set(hash, entry);
    if (!HEX_NAME.test(path)) mod.names.set(hash, path);
  };
  for (const wad of mod.wads.values()) {
    for (const [path, entry] of wad.files) add(path, entry);
    if (!wad.packed) continue;
    try {
      wad.open = openWad(new Blob([mod.entries.get(wad.packed)]));
      mod.packed.push(wad.open);
    } catch (error) {
      mod.damage.lost.push(wad.packed);
      mod.damage.wadError = error.message;
    }
  }
  for (const [path, entry] of mod.raw) add(path, entry);
  if (mod.damage.wadError && !mod.files.size && !mod.packed.length) {
    throw new Error(t('error.packedWad', { error: mod.damage.wadError }));
  }
  return mod;
}

export const closeMod = (mod) => mod?.packed.forEach((wad) => wad.close());
export const modHashes = (mod) => new Set([...mod.files.keys(), ...mod.packed.flatMap((wad) => [...wad.sizes.keys()])]);
export const isDamaged = ({ damage }) => damage.directory || damage.bad.length > 0 || damage.lost.length > 0 || damage.info !== 'ok';

export function readFromMod(mod, hash) {
  const entry = mod.files.get(hash);
  if (entry) return mod.entries.get(entry);
  return mod.packed.find((wad) => wad.has(hash))?.read(hash) ?? null;
}

// ---- Writing ----

export const infoBytes = (info) => strToU8(JSON.stringify(info, null, 2));

/** Finds the WAD of the mod that new files for `name` belong to. Language WADs only match by their full name. */
function targetWad(wads, name) {
  const lower = name.toLowerCase();
  return wads.find((wad) => wad.name.toLowerCase() === lower)
    ?? wads.find((wad) => wad.name.replace(WAD_SUFFIX, '').toLowerCase() === lower.replace(WAD_SUFFIX, ''));
}

/**
 * Applies changes to a package; every entry that is not touched stays as it is.
 * @param {Map<bigint, Uint8Array | null>} changes `null` removes the file
 * @param {Map<bigint, string>} names known paths of new files
 * @param {Map<bigint, string>} homes WAD names of new files that do not belong in the champion's main WAD
 */
export function composeEntries(mod, changes, names, champion, homes = new Map()) {
  const entries = new Map(mod?.entries);
  const added = new Map([...changes].filter(([, data]) => data));
  const setEntry = (path, entry) => {
    const hash = entryHash(path);
    if (!changes.has(hash)) return;
    if (changes.get(hash)) entries.set(entry, changes.get(hash));
    else entries.delete(entry);
    added.delete(hash);
  };
  const wads = [...(mod?.wads.values() ?? [])];
  for (const [path, entry] of mod?.raw ?? []) setEntry(path, entry);
  for (const wad of wads) {
    for (const [path, entry] of wad.files) setEntry(path, entry);
    for (const hash of wad.open?.sizes.keys() ?? []) if (changes.get(hash)) added.delete(hash);
  }

  const extras = new Map(); // WAD of the mod -> files to add to it
  const fresh = new Map(); // name of a new WAD -> its files
  for (const [hash, data] of added) {
    const name = homes.get(hash) ?? `${champion}.wad.client`;
    const wad = targetWad(wads, name);
    const [group, key] = wad ? [extras, wad] : [fresh, name];
    if (!group.has(key)) group.set(key, new Map());
    group.get(key).set(hash, data);
  }
  for (const [name, files] of fresh) entries.set(`WAD/${name}`, buildWad(files));
  for (const wad of wads) {
    const extra = extras.get(wad) ?? new Map();
    if (wad.open) {
      const hashes = [...wad.open.sizes.keys()];
      if (!extra.size && !hashes.some((hash) => changes.has(hash))) continue;
      const files = new Map(extra);
      for (const hash of hashes) {
        const data = changes.has(hash) ? changes.get(hash) : wad.open.read(hash);
        if (data) files.set(hash, data);
      }
      entries.set(wad.packed, buildWad(files));
    } else if (extra.size) {
      if (wad.packed) entries.delete(wad.packed); // a WAD that could not be opened at all
      for (const [hash, data] of extra) {
        entries.set(`WAD/${wad.name}/${names.get(hash) ?? `${id(hash)}.${magic(data) ?? 'bin'}`}`, data);
      }
    }
  }
  return entries;
}

export function writeFantome(entries) {
  const files = {};
  for (const [name, data] of entries) {
    // A packed WAD is already compressed; it is stored as is so that readers can seek in it.
    files[name] = [data, { level: /^wad(_[^/]+)?\/[^/]+$/i.test(name) ? 0 : 6 }];
  }
  return zipSync(files);
}

/** Writes a `.modpkg` again in its own format. */
export function composePackage(mod, changes, names, champion) {
  const set = [];
  const remove = [];
  for (const [hash, data] of changes) {
    const places = mod.packageFiles.filter((file) => file.hash === hash && file.layer === 'base');
    if (!places.length && data) places.push({ layer: 'base', wad: `${champion.toLowerCase()}.wad.client` });
    for (const { layer, wad } of places) {
      if (data) set.push({ layer, wad, hash: id(hash), path: names.get(hash) ?? '', data });
      else remove.push({ layer, wad, hash: id(hash) });
    }
  }
  return rebuildModpkg(mod.bytes, { set, remove });
}
