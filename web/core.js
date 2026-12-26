// Thin wrapper around mortskin.wasm. It only runs in the worker because it needs FileReaderSync.
import { t } from './i18n.js';

const sources = new Map();
const reader = new FileReaderSync();
let nextSource = 1;
let wasm;

export async function initCore() {
  const env = {
    // WADs are never loaded as a whole: the requested range is read from the File. There is no write counterpart.
    read_source(id, offset, target, length) {
      const part = sources.get(id).slice(offset, offset + length);
      const data = new Uint8Array(reader.readAsArrayBuffer(part));
      new Uint8Array(wasm.memory.buffer, target, data.length).set(data);
      return data.length;
    },
  };
  const response = await fetch(new URL('./mortskin.wasm', import.meta.url));
  if (!response.ok) throw new Error(t('error.wasm'));
  const { instance } = await WebAssembly.instantiate(await response.arrayBuffer(), { env });
  wasm = instance.exports;
}

function withBytes(arrays, action) {
  const held = arrays.map((data) => {
    const pointer = wasm.alloc(data.length);
    new Uint8Array(wasm.memory.buffer, pointer, data.length).set(data);
    return [pointer, data.length];
  });
  try {
    return action(...held.flat());
  } catch (error) {
    if (error instanceof WebAssembly.RuntimeError) throw new Error(t('error.corrupt'));
    throw error;
  } finally {
    for (const [pointer, length] of held) wasm.dealloc(pointer, length);
  }
}

/** Errors raised by our own Rust code are `@name` and are translated; library errors are passed on as they are. */
const describe = (text) => (text.startsWith('@') ? t(`core.${text.slice(1)}`) : text);

function output(code) {
  const data = new Uint8Array(wasm.memory.buffer, wasm.output_ptr(), wasm.output_len()).slice();
  wasm.output_clear();
  if (code !== 0) throw new Error(describe(new TextDecoder().decode(data)));
  return data;
}

function unpack(packet) {
  const size = new DataView(packet.buffer).getUint32(0, true);
  const header = JSON.parse(new TextDecoder().decode(packet.subarray(4, 4 + size)));
  return { header, body: packet.slice((4 + size + 3) & ~3) };
}

const arrayOf = (Type, body, [start, count]) => new Type(body.buffer, start, count);
const call = (name, data, ...rest) => withBytes([data], (p, n) => output(wasm[name](p, n, ...rest)));

export const hashPath = (path) =>
  withBytes([new TextEncoder().encode(path)], (p, n) => BigInt.asUintN(64, wasm.hash_path(p, n)));

export function openWad(file) {
  const id = nextSource++;
  sources.set(id, file);
  let index;
  try {
    index = output(wasm.wad_open(id, file.size));
  } catch (error) {
    sources.delete(id);
    throw error;
  }
  const view = new DataView(index.buffer);
  const sizes = new Map();
  for (let at = 0; at < index.length; at += 16) {
    sizes.set(view.getBigUint64(at, true), view.getUint32(at + 8, true));
  }
  return {
    sizes,
    has: (hash) => sizes.has(hash),
    read: (hash) => output(wasm.wad_read(id, hash)),
    damaged() {
      const list = output(wasm.wad_damaged(id));
      return new Set(new BigUint64Array(list.buffer, 0, list.length / 8));
    },
    close() {
      wasm.wad_close(id);
      sources.delete(id);
    },
  };
}

/** @param {Map<bigint, Uint8Array>} files */
export function buildWad(files) {
  let size = 0;
  for (const data of files.values()) size += 12 + data.length;
  const input = new Uint8Array(size);
  const view = new DataView(input.buffer);
  let at = 0;
  for (const [hash, data] of files) {
    view.setBigUint64(at, hash, true);
    view.setUint32(at + 8, data.length, true);
    input.set(data, at + 12);
    at += 12 + data.length;
  }
  return call('wad_build', input);
}

export function readMesh(data) {
  const { header, body } = unpack(call('mesh', data));
  return {
    position: arrayOf(Float32Array, body, header.position),
    normal: arrayOf(Float32Array, body, header.normal),
    uv: arrayOf(Float32Array, body, header.uv),
    bones: arrayOf(Uint16Array, body, header.bones),
    weights: arrayOf(Float32Array, body, header.weights),
    index: arrayOf(Uint32Array, body, header.index),
    ranges: header.ranges,
    direct: header.direct,
  };
}

export const readSkeleton = (data) => unpack(call('skeleton', data)).header;

export function readAnimation(data) {
  const { header, body } = unpack(call('animation', data));
  return {
    ...header,
    times: arrayOf(Float32Array, body, header.times),
    values: arrayOf(Float32Array, body, header.values),
  };
}

export function readTexture(data, maxSize = 0) {
  const { header, body } = unpack(call('texture', data, maxSize));
  return { ...header, pixels: body };
}

export const encodeTexture = (pixels, original, width, height) =>
  withBytes([pixels, original], (p, n, o, m) => output(wasm.encode_tex(p, n, o, m, width, height)));

export const readBin = (data, classes = []) =>
  withBytes([data, new Uint8Array(new Uint32Array(classes).buffer)], (p, n, c, m) =>
    unpack(output(wasm.bin(p, n, c, m))).header);

// ---- .modpkg ----

export function readModpkg(data) {
  const { header, body } = unpack(call('modpkg_open', data));
  const part = (at, size) => body.slice(at, at + size);
  return {
    ...header,
    files: header.files.map((file) => ({ ...file, hash: BigInt(`0x${file.hash}`), data: part(file.at, file.size) })),
    cover: header.cover && part(...header.cover),
  };
}

/** `set`: [{ layer, wad, hash, path, data }], `remove`: [{ layer, wad, hash }]; hashes are 16 hexadecimal digits. */
export function rebuildModpkg(bytes, { set, remove }) {
  const body = new Uint8Array(set.reduce((size, item) => size + item.data.length, 0));
  let at = 0;
  const items = set.map(({ data, ...item }) => {
    body.set(data, at);
    at += data.length;
    return { ...item, at: at - data.length, size: data.length };
  });
  return withBytes([bytes, new TextEncoder().encode(JSON.stringify({ set: items, remove })), body], (...args) =>
    output(wasm.modpkg_rebuild(...args)));
}

// ---- Checking and repairing ----

export const clearSchema = () => wasm.schema_clear();
export const learnSchema = (data) => call('schema_learn', data);
export const inspectBin = (data) => unpack(call('bin_inspect', data)).header;
export const applyBin = (data, game, edits) =>
  withBytes([data, game, new TextEncoder().encode(JSON.stringify(edits))], (...args) => output(wasm.bin_apply(...args)));
export const textureInfo = (data) => unpack(call('texture_info', data)).header;
export const ddsToTex = (data) => call('dds_to_tex', data);

// ---- Effects ----

/** `edits`: { record hash: { hue, saturation, brightness, textures: { path hash: new path } } } */
export const applyEffects = (data, edits) =>
  withBytes([data, new TextEncoder().encode(JSON.stringify(edits))], (...args) => output(wasm.effects_apply(...args)));

export function readStaticMesh(data) {
  const { header, body } = unpack(call('static_mesh', data));
  return { position: arrayOf(Float32Array, body, header.position), uv: arrayOf(Float32Array, body, header.uv) };
}

// ---- Sounds ----

export const soundEvents = (data) => unpack(call('sound_events', data)).header;
export const soundMedia = (data) => unpack(call('sound_media', data)).header;
export const soundAudio = (data, id) => call('sound_audio', data, id);
export const soundWem = (samples, channels, rate) => call('sound_wem', samples, channels, rate);
export const replaceSound = (data, id, wem, prefix) =>
  withBytes([data, wem], (p, n, w, m) => output(wasm.sound_replace(p, n, w, m, id, prefix ? 1 : 0)));
export const usePcm = (data, sizes) =>
  withBytes([data, new TextEncoder().encode(JSON.stringify(sizes))], (...args) => output(wasm.sound_use_pcm(...args)));
