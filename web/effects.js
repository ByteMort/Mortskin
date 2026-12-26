// Visual effects of a skin: which ones it uses, what they look like and how they are recolored. Runs in the worker.
//
// An effect (VfxSystemDefinitionData) is a list of emitters. Recoloring changes the colors in the .bin and gives the effect
// its own tinted copies of its textures, because textures are often shared with effects that must not change.
import { hashPath, readBin, applyEffects, readStaticMesh, readTexture, encodeTexture } from './core.js';
import { id, magic } from './fantome.js';
import { fnv } from './hashes.js';
import { tint, NEUTRAL } from './paint.js';

const FIELDS = [
  'complexEmitterDefinitionData', 'simpleEmitterDefinitionData', 'particleName', 'resourceMap', 'mResourceResolver',
  'emitterName', 'disabled', 'rate', 'particleLifetime', 'particleLinger', 'lifetime', 'timeBeforeFirstEmission', 'isSingleParticle',
  'birthColor', 'Color', 'birthScale0', 'scale0', 'isUniformScale', 'birthRotation0', 'birthRotationalVelocity0', 'rotation0',
  'birthVelocity', 'birthAcceleration', 'worldAcceleration', 'birthDrag', 'EmitterPosition', 'SpawnShape', 'emitOffset', 'Size', 'radius', 'height',
  'primitive', 'mMesh', 'mSimpleMeshName', 'texture', 'particleColorTexture', 'textureMult', 'alphaErosionDefinition', 'erosionMapName', 'erosionDriveCurve',
  'distortionDefinition', 'texDiv', 'numFrames', 'frameRate', 'startFrame', 'isRandomStartFrame', 'birthUVOffset', 'birthUvScrollRate', 'emitterUvScrollRate',
  'uvScale', 'blendMode', 'pass', 'isDirectionOriented', 'constantValue', 'dynamics', 'times', 'values', 'probabilityTables', 'keyTimes', 'keyValues',
];
const CLASSES = [
  'VfxSystemDefinitionData', 'ResourceResolver', 'SkinCharacterDataProperties', 'VfxPrimitiveArbitraryQuad', 'VfxPrimitiveMesh', 'ValueColor',
];
const NAMES = new Map(FIELDS.map((name) => [String(fnv(name)), name]));
const CLASS_NAMES = new Map(CLASSES.map((name) => [fnv(name), name]));
const NEEDED = ['VfxSystemDefinitionData', 'ResourceResolver', 'SkinCharacterDataProperties'].map(fnv);
const TEXTURE_FOLDER = 'assets/mortskin';

/** Gives the fields of a parsed .bin value their names; fields nobody asks for are dropped. */
function named(value) {
  if (Array.isArray(value)) return value.map(named);
  if (!value || typeof value !== 'object') return value;
  if (value.map) return { map: value.map.map(([key, item]) => [key, named(item)]) };
  if (value.link !== undefined || value.wad) return value;
  const out = { type: CLASS_NAMES.get(value.class) ?? value.class };
  for (const [key, item] of Object.entries(value)) if (NAMES.has(key)) out[NAMES.get(key)] = named(item);
  return out;
}

const reference = (value) => (typeof value === 'string' && value ? hashPath(value) : value?.wad ? BigInt(`0x${value.wad}`) : null);

/** Every texture reference of an emitter. Maps that carry no color (erosion, distortion) are left out. */
function* colorTextures(value) {
  if (Array.isArray(value)) for (const item of value) yield* colorTextures(item);
  else if (typeof value === 'string' ? /\.(tex|dds)$/i.test(value) : value?.wad) yield reference(value);
  else if (value && typeof value === 'object') {
    for (const [name, item] of Object.entries(value)) {
      if (name !== 'alphaErosionDefinition' && name !== 'distortionDefinition') yield* colorTextures(item);
    }
  }
}

const isNeutral = (levels) => Object.keys(NEUTRAL).every((name) => !levels[name]);
const emittersOf = (system) => [...(system.complexEmitterDefinitionData ?? []), ...(system.simpleEmitterDefinitionData ?? [])]
  .filter((emitter) => !emitter.disabled);

/** The most visible colors of an effect, brightest first. */
function swatches(emitters) {
  const colors = new Map();
  const add = (value) => {
    if (!Array.isArray(value)) return;
    const peak = Math.max(value[0], value[1], value[2], 1e-6);
    if (peak < 0.08) return;
    const [r, g, b] = value.map((part) => Math.round((part / Math.max(peak, 1)) * 15) * 17);
    const key = `rgb(${r}, ${g}, ${b})`;
    const range = Math.max(r, g, b) - Math.min(r, g, b);
    colors.set(key, Math.max(colors.get(key) ?? 0, range));
  };
  for (const { birthColor, Color } of emitters) {
    for (const color of [birthColor, Color]) for (const value of [color?.constantValue, ...(color?.dynamics?.values ?? [])]) add(value);
  }
  return [...colors].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([color]) => color);
}

/**
 * @param host.session() the open session @param host.readOriginal(hash) contents of a file without edits
 * @param host.skinPath(champion, number) path of a skin's .bin
 */
export function createEffects({ session, readOriginal, skinPath }) {
  /** Parsed records of a .bin, without edits. */
  function records(hash) {
    const cache = session().effects.bins;
    if (!cache.has(hash)) {
      const data = readOriginal(hash);
      const parsed = data && readBin(data, NEEDED);
      cache.set(hash, parsed && { links: parsed.links.map(hashPath), objects: parsed.objects });
    }
    return cache.get(hash);
  }

  /** The .bin files a skin can reach, its own first. */
  function reachable(root) {
    const found = new Set();
    const queue = [root];
    while (queue.length) {
      const hash = queue.shift();
      if (found.has(hash)) continue;
      const bin = records(hash);
      if (!bin) continue;
      found.add(hash);
      queue.push(...bin.links);
    }
    return [...found];
  }

  function locate(bins, record) {
    for (const bin of bins) if (records(bin).objects[record]) return bin;
    return null;
  }

  const systemOf = (bin, record) => named(records(bin).objects[record]);

  function describe(record, bin) {
    const system = systemOf(bin, record);
    const emitters = emittersOf(system);
    const levels = session().effects.edits.get(record)?.levels ?? NEUTRAL;
    const colors = swatches(emitters).map((color) => {
      const pixel = new Uint8ClampedArray([...color.match(/\d+/g).map(Number), 255]);
      tint(pixel, pixel, levels);
      return `rgb(${pixel[0]}, ${pixel[1]}, ${pixel[2]})`;
    });
    return {
      id: record, name: (system.particleName ?? '').split('/').pop() || `#${Number(record).toString(16)}`,
      count: emitters.length, colors, levels, edited: session().effects.edits.has(record),
    };
  }

  /** Path of the copy an effect gets of a texture. Effects with the same settings share it. */
  const copyPath = (hash, tag) => `${TEXTURE_FOLDER}/${session().effects.champion.toLowerCase()}/${id(hash)}_${tag}.tex`;

  /** Writes the edits of all effects in `bins` again, starting from the original files. */
  function rebuild(bins) {
    const { edits, names, effects } = session();
    const files = new Set(); // generated textures that are still used
    const perBin = new Map([...bins].map((bin) => [bin, {}]));
    for (const [record, { bin, levels, textures }] of effects.edits) {
      const paths = {};
      const tag = `h${levels.hue}s${levels.saturation}b${levels.brightness}`.replaceAll('-', 'm');
      const used = new Set(emittersOf(systemOf(bin, record)).flatMap((emitter) => [...colorTextures(emitter)]));
      for (const hash of used) {
        const replaced = textures.get(hash);
        if (!replaced && isNeutral(levels)) continue;
        const path = copyPath(hash, replaced ? `${replaced.tag}_${tag}` : tag);
        const target = hashPath(path);
        if (!effects.files.has(target)) {
          const source = replaced?.data ?? readOriginal(hash);
          if (!source || !['tex', 'dds'].includes(magic(source))) continue;
          let data = source;
          if (!isNeutral(levels) || magic(source) === 'dds') {
            const image = readTexture(source);
            const pixels = new Uint8ClampedArray(image.pixels.buffer);
            tint(pixels, pixels, levels);
            data = encodeTexture(new Uint8Array(pixels.buffer), source, image.width, image.height);
          }
          edits.set(target, data);
          names.set(target, path);
          effects.files.add(target);
        }
        files.add(target);
        paths[id(hash)] = path;
      }
      // Colors and textures are multiplied in the game, so the brightness is changed in the textures only.
      if (perBin.has(bin)) perBin.get(bin)[record] = { ...levels, brightness: 0, textures: paths };
    }
    for (const file of effects.files) {
      if (files.has(file)) continue;
      edits.delete(file);
      effects.files.delete(file);
    }
    for (const [bin, changes] of perBin) {
      if (Object.keys(changes).length) edits.set(bin, applyEffects(readOriginal(bin), changes));
      else edits.delete(bin);
    }
    session().bins.clear(); // parsed copies of the changed .bin files
  }

  function edit(chosen, change) {
    const { effects } = session();
    const bins = new Set();
    for (const record of chosen) {
      const bin = effects.bin.get(record);
      const current = effects.edits.get(record) ?? { bin, levels: NEUTRAL, textures: new Map() };
      const next = change(current);
      if (isNeutral(next.levels) && !next.textures.size) effects.edits.delete(record);
      else effects.edits.set(record, next);
      bins.add(bin);
    }
    rebuild(bins);
    return chosen.map((record) => describe(record, effects.bin.get(record)));
  }

  return {
    /** The effects of a skin, as its resource resolver names them. */
    list({ champion, number }) {
      if (number === null) return [];
      const { effects } = session();
      effects.champion = champion;
      const root = hashPath(skinPath(champion, number));
      const bins = reachable(root);
      if (!bins.length) return [];
      const skin = Object.values(records(root).objects).map(named).find((object) => object.type === 'SkinCharacterDataProperties');
      const resolver = skin?.mResourceResolver?.link;
      const home = resolver && locate(bins, resolver);
      const links = home ? named(records(home).objects[resolver]).resourceMap?.map.map(([, value]) => value?.link) ?? [] : [];
      const found = [];
      for (const link of new Set(links)) {
        const record = String(link);
        const bin = link && locate(bins, record);
        if (!bin || !emittersOf(systemOf(bin, record)).length) continue;
        effects.bin.set(record, bin);
        found.push(describe(record, bin));
      }
      return found.sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }));
    },

    /** Everything the preview needs: emitters, textures and meshes. Color levels are left out: the preview applies them itself. */
    load({ effect }) {
      const { effects } = session();
      const bin = effects.bin.get(effect);
      const own = effects.edits.get(effect);
      const system = systemOf(bin, effect);
      const contents = (hash) => own?.textures.get(hash)?.data ?? readOriginal(hash);
      const textures = new Map();
      const meshes = new Map();
      const texture = (value) => {
        const hash = reference(value);
        if (!hash) return null;
        const key = id(hash);
        if (!textures.has(key)) {
          let image = null;
          try {
            const data = contents(hash);
            if (data) image = readTexture(data, 512);
          } catch { /* the layer is drawn without it */ }
          textures.set(key, image);
        }
        return textures.get(key) ? key : null;
      };
      const mesh = (value) => {
        const hash = reference(value);
        if (!hash) return null;
        const key = id(hash);
        if (!meshes.has(key)) {
          let shape = null;
          try {
            const data = readOriginal(hash);
            if (data && magic(data) !== 'skn') shape = readStaticMesh(data);
          } catch { /* the layer is not drawn */ }
          meshes.set(key, shape);
        }
        return meshes.get(key) ? key : null;
      };
      const emitters = emittersOf(system).map((emitter) => ({
        ...emitter,
        maps: {
          main: texture(emitter.texture), color: texture(emitter.particleColorTexture), mult: texture(emitter.textureMult?.textureMult),
          erosion: texture(emitter.alphaErosionDefinition?.erosionMapName),
        },
        mesh: emitter.primitive?.type === 'VfxPrimitiveMesh' ? mesh(emitter.primitive.mMesh?.mSimpleMeshName) : null,
      }));
      const present = (map) => [...map].filter(([, value]) => value).map(([key, value]) => ({ id: key, ...value }));

      // Textures are listed by their original so that an edit can be traced back and undone.
      const list = [...new Set(emittersOf(system).flatMap((emitter) => [...colorTextures(emitter)]))].flatMap((hash) => {
        const source = contents(hash);
        if (!source || !['tex', 'dds'].includes(magic(source))) return [];
        try {
          return [{ id: id(hash), replaced: Boolean(own?.textures.has(hash)), ...readTexture(source, 128) }];
        } catch {
          return [];
        }
      });
      return { ...describe(effect, bin), emitters, textures: present(textures), meshes: present(meshes), list, sharedBy: effects.shared(bin) };
    },

    recolor: ({ effects, levels }) => edit(effects, (current) => ({ ...current, levels })),
    reset: ({ effects }) => edit(effects, () => ({ levels: NEUTRAL, textures: new Map() })),

    /** Replaces a texture in one effect; `source` is null to go back to the original. */
    async replaceTexture({ effect, texture, pixels, width, height, file, remove }) {
      const hash = BigInt(`0x${texture}`);
      let data = null;
      if (!remove) {
        const original = readOriginal(hash);
        const image = file ? readTexture(new Uint8Array(await file.arrayBuffer())) : { pixels: new Uint8Array(pixels.buffer), width, height };
        data = encodeTexture(image.pixels, original, image.width, image.height);
      }
      return edit([effect], (current) => {
        const textures = new Map(current.textures);
        if (data) textures.set(hash, { data, tag: `${effect}n${session().effects.counter++}` });
        else textures.delete(hash);
        return { ...current, textures };
      });
    },
  };
}

/** State of the effect edits in a session. `shared(bin)` counts the skins that use a file. */
export const newEffects = (shared = () => 0) => ({
  champion: '', bins: new Map(), bin: new Map(), edits: new Map(), files: new Set(), counter: 1, shared,
});
