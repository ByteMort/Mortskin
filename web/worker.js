// The heavy work happens here: reading WADs, decoding models and textures, combining mods, checking and packaging.
import {
  initCore, hashPath, openWad, readMesh, readSkeleton, readAnimation, readTexture, encodeTexture, readBin,
} from './core.js';
import {
  id, magic, openMod, closeMod, readFromMod, isDamaged, composeEntries, writeFantome, wadChampion, infoBytes, infoField, setInfoField,
} from './fantome.js';
import { F, fnv } from './hashes.js';
import { checkMod, planRepair, applyRepair } from './repair.js';
import { createEffects, newEffects } from './effects.js';
import { createSounds, newSounds } from './sounds.js';
import { encodePng } from './png.js';
import { t, message, useLanguage, listOf } from './i18n.js';

const numbered = (name, count) => [name, ...Array.from({ length: count }, (_, i) => `${name}${i + 1}`)];
const CLIP_NAMES = new Map([
  ...['Idle', 'Run', 'Attack', 'Crit', 'Spell', 'Dance', 'Joke', 'Taunt', 'Laugh', 'Death', 'Recall', 'Channel',
    'Respawn', 'Run_Fast', 'Idle_In', 'Turn', 'Passive'].flatMap((name) => numbered(name, 9)),
  ...['Q', 'W', 'E', 'R'].flatMap((key) => numbered(`Spell_${key}`, 3)),
  'Run_Base', 'Run_Slow', 'Run_Haste', 'Run_Homeguard', 'Homeguard', 'Idle_Base', 'Idle1_Base', 'IdleIn', 'Run2Idle',
  'Dance_In', 'Dance_Into', 'Dance_Loop', 'Dance_Windup', 'Joke_In', 'Joke_Loop', 'Taunt_In', 'Taunt_Loop', 'Laugh_In',
  'Laugh_Loop', 'Recall_Winddown', 'Recall_Winddup', 'Winddown', 'Channel_Wndup', 'Channel_Windup', 'Death_Respawn',
  'Stun', 'Knockup', 'Turn_L', 'Turn_R', 'TurnL', 'TurnR', 'Turn180', 'Turn_180', 'Pose', 'Celebrate', 'Joke1_Base',
].map((name) => [fnv(name), name]));


// ---- Session ----

/**
 * edits: hash -> new contents; names: hash -> path of new files; homes: hash -> WAD of files outside the champion's main WAD;
 * voice: the language WAD; bins: cache of parsed .bin files; effects, sounds: see effects.js and sounds.js
 */
const newSession = (mod = null, base = null) => ({
  mod, base, voice: null, edits: new Map(), names: new Map(), homes: new Map(), bins: new Map(), effects: newEffects(skinsSharing), sounds: newSounds(),
});

let main = newSession();
let active = main; // the reading functions always use the active session
let repair = null; // { old, fresh, check, plan }: a check never affects the open skin

function within(session, work) {
  const previous = active;
  active = session;
  try {
    return work();
  } finally {
    active = previous;
  }
}

/** The open skin without edits: `game` is the WAD alone, `mod` is the package itself. */
const originalSession = (source) => (source === 'game'
  ? newSession(null, main.base) : newSession(main.mod, main.base));

function closeWads({ base, voice }) {
  base?.wad.close();
  voice?.wad.close();
}

function useMain(session) {
  main = active = session;
}

function closeRepair() {
  closeMod(repair?.old.mod);
  closeMod(repair?.fresh?.mod);
  repair?.old.base.wad.close();
  repair = null;
}

const modHas = (hash) => Boolean(active.mod && (active.mod.files.has(hash) || active.mod.packed.some((wad) => wad.has(hash))));
const has = (hash) => active.edits.has(hash) || modHas(hash) || Boolean(active.base?.wad.has(hash) || active.voice?.wad.has(hash));

function read(hash) {
  return active.edits.has(hash) ? active.edits.get(hash) : readOriginal(hash);
}

/** The contents before any edit of the user. */
function readOriginal(hash) {
  if (modHas(hash)) return readFromMod(active.mod, hash);
  const source = [active.base, active.voice].find((item) => item?.wad.has(hash));
  return source ? source.wad.read(hash) : null;
}

/** Turns a .bin value into a hash: a path or `{wad: "..."}`. */
function reference(value) {
  if (typeof value === 'string' && value) return hashPath(value);
  if (value?.wad) return BigInt(`0x${value.wad}`) || null;
  return null;
}

const fileName = (value) => (typeof value === 'string' ? value.split('/').pop() : null);

function binAt(hash) {
  const { bins } = active;
  if (!bins.has(hash)) {
    let parsed = null;
    try {
      const data = read(hash);
      if (data) parsed = readBin(data, [F.SkinCharacterDataProperties, F.StaticMaterialDef, F.AnimationGraphData]);
    } catch (error) {
      console.warn('unreadable bin', id(hash), error.message);
    }
    bins.set(hash, parsed);
  }
  return bins.get(hash);
}

const skinBinPath = (champion, number) => `data/characters/${champion.toLowerCase()}/skins/skin${number}.bin`;

function skinRecord(champion, number) {
  const root = binAt(hashPath(skinBinPath(champion, number)));
  return root && Object.values(root.objects).find((object) => object.class === F.SkinCharacterDataProperties);
}

/** How many skins of the open champion use a .bin file. */
function skinsSharing(bin) {
  let count = 0;
  for (let number = 0; number < 1000; number++) {
    const root = hashPath(skinBinPath(active.effects.champion, number));
    if (has(root) && (root === bin || binAt(root)?.links.some((link) => hashPath(link) === bin))) count++;
  }
  return count;
}

const host = {
  session: () => active, read, readOriginal, skinPath: skinBinPath, skinRecord,
  /** The language WAD when only that one has the file. */
  homeOf: (hash) => (!modHas(hash) && !active.base?.wad.has(hash) && active.voice?.wad.has(hash) ? active.voice.file.name : null),
};
const effects = createEffects(host);
const sounds = createSounds(host);

/** Collects what a .bin says about a skin; linked .bin files are only opened when needed. */
function describeSkin(champion, number) {
  const root = binAt(hashPath(skinBinPath(champion, number)));
  const skin = skinRecord(champion, number);
  const meshInfo = skin?.[F.skinMeshProperties];
  if (!meshInfo) return null;

  const find = (link) => {
    if (!link?.link) return null;
    if (root.objects[link.link]) return root.objects[link.link];
    for (const path of root.links) {
      const object = binAt(hashPath(path))?.objects[link.link];
      if (object) return object;
    }
    return null;
  };
  const materialTexture = (link) => {
    const samplers = find(link)?.[F.samplerValues] ?? [];
    const pick = (pattern) => samplers.find((sampler) => pattern.test(sampler[F.textureName] ?? '') && sampler[F.texturePath]);
    return (pick(/^diffuse/i) ?? pick(/diffuse/i) ?? pick(/main|color|base/i))?.[F.texturePath];
  };

  const overrides = new Map();
  for (const item of meshInfo[F.materialOverride] ?? []) {
    const texture = item[F.texture] || materialTexture(item[F.material]);
    if (item[F.submesh] && texture) overrides.set(item[F.submesh].toLowerCase(), texture);
  }
  return {
    overrideNames: (meshInfo[F.materialOverride] ?? []).map((item) => item[F.submesh]).filter(Boolean),
    label: typeof skin[F.championSkinName] === 'string' ? skin[F.championSkinName] : '',
    mesh: meshInfo[F.simpleSkin],
    skeleton: meshInfo[F.skeleton],
    texture: meshInfo[F.texture] || materialTexture(meshInfo[F.material]),
    overrides,
    hidden: (meshInfo[F.initialSubmeshToHide] ?? '').toLowerCase().split(/[\s,]+/).filter(Boolean),
    graph: () => find(skin[F.skinAnimationProperties]?.[F.AnimationGraphData]),
  };
}

function clipsOf(info) {
  const clips = new Map();
  for (const [key, clip] of info.graph()?.[F.mClipDataMap]?.map ?? []) {
    if (clip?.class !== F.AtomicClipData) continue;
    const file = clip[F.mAnimationResourceData]?.[F.mAnimationFilePath];
    const hash = reference(file);
    if (!hash || !has(hash)) continue;
    const known = CLIP_NAMES.get(parseInt(key, 16));
    const name = known ?? fileName(file)?.replace(/\.anm$/i, '') ?? `#${key}`;
    if (!clips.has(hash) || (known && !clips.get(hash).known)) clips.set(hash, { id: id(hash), name, known: Boolean(known) });
  }
  return [...clips.values()].sort((a, b) => b.known - a.known || a.name.localeCompare(b.name, 'en', { numeric: true }));
}

/** Identifies the files of a mod by their contents. Only needed when there is no .bin. */
function modContents() {
  const { mod } = active;
  if (!mod) return [];
  if (!mod.contents) {
    mod.contents = [];
    for (const [hash, entry] of mod.files) {
      const data = mod.entries.get(entry);
      mod.contents.push({ hash, kind: magic(data), name: entry.split('/').pop(), size: data.length });
    }
    let unreadable = 0;
    for (const wad of mod.packed) {
      for (const hash of wad.sizes.keys()) {
        try {
          const data = wad.read(hash);
          mod.contents.push({ hash, kind: magic(data), name: id(hash), size: data.length });
        } catch {
          unreadable++;
        }
      }
    }
    if (unreadable) console.warn(`${unreadable} unreadable WAD entries`);
  }
  return mod.contents;
}

function championsOf(mod) {
  const names = new Map();
  const add = (name) => { if (!names.has(name.toLowerCase())) names.set(name.toLowerCase(), name); };
  for (const wad of mod.wads.values()) add(wadChampion(wad.name));
  for (const path of mod.raw.keys()) {
    const match = /characters\/([^/]+)\//i.exec(path);
    if (match) add(match[1]);
  }
  return [...names.values()];
}

function summary(mod) {
  const { info } = mod;
  return {
    name: infoField(info, 'Name'),
    author: infoField(info, 'Author'),
    version: infoField(info, 'Version'),
    description: infoField(info, 'Description'),
    champions: championsOf(mod),
    layers: mod.layers,
    format: mod.format,
    damaged: isDamaged(mod),
    cover: mod.coverName ? new Blob([mod.entries.get(mod.coverName)], { type: 'image/png' }) : null,
  };
}

const bytesOf = async (file) => new Uint8Array(await file.arrayBuffer());

function openBase(file) {
  if (!/\.wad(\.client)?$/i.test(file.name)) throw new Error(t('error.wadType'));
  try {
    return { wad: openWad(file), champion: wadChampion(file.name), file };
  } catch (error) {
    throw new Error(t('error.wad', { error: error.message }));
  }
}

function decodeTexture(hash) {
  try {
    const data = read(hash);
    if (!data) return null;
    return { id: id(hash), ...readTexture(data, 2048), edited: active.edits.has(hash), fromMod: modHas(hash) };
  } catch (error) {
    return { id: id(hash), error: error.message };
  }
}

/** What the model part of a check needs to know about a skin. */
function skinSetup(champion, number) {
  const info = describeSkin(champion, number);
  return info && {
    mesh: reference(info.mesh),
    skeleton: reference(info.skeleton),
    overrides: info.overrideNames,
    clips: clipsOf(info).map((clip) => BigInt(`0x${clip.id}`)),
  };
}

const actions = {
  setLanguage: ({ language }) => useLanguage(language),

  /** Closes the open skin and frees its files. */
  closeSkin() {
    closeMod(main.mod);
    closeWads(main);
    useMain(newSession());
  },

  /** Metadata and cover only, before a file is added to the library. */
  async inspect({ file }) {
    const mod = await openMod(await bytesOf(file));
    closeMod(mod);
    return summary(mod);
  },

  async openMod({ file }) {
    const mod = await openMod(await bytesOf(file));
    closeMod(main.mod);
    closeWads(main);
    useMain(newSession(mod));
    return summary(mod);
  },

  /** `keepMod`: the WAD was chosen to complete the mod that is open. */
  openBase({ file, keepMod }) {
    const base = openBase(file);
    if (keepMod) {
      main.base?.wad.close();
      const { mod, voice, edits, names, homes, effects: effectEdits, sounds: soundEdits } = main;
      effectEdits.bins.clear();
      useMain({ ...newSession(mod, base), voice, edits, names, homes, effects: effectEdits, sounds: soundEdits });
    } else {
      closeMod(main.mod);
      closeWads(main);
      useMain(newSession(null, base));
    }
    return { champion: base.champion };
  },

  /** Adds the language WAD, which holds the voice lines. */
  openVoice({ file }) {
    const voice = openBase(file);
    main.voice?.wad.close();
    main.voice = voice;
    return { champion: voice.champion };
  },

  listEffects: (args) => effects.list(args),
  loadEffect: (args) => effects.load(args),
  recolorEffects: (args) => effects.recolor(args),
  resetEffects: (args) => effects.reset(args),
  replaceEffectTexture: (args) => effects.replaceTexture(args),
  listSounds: (args) => sounds.list(args),
  loadSound: (args) => sounds.audio(args),
  replaceSound: (args) => sounds.replace(args),
  resetSound: (args) => sounds.reset(args),

  listSkins({ champion }) {
    const skins = [];
    for (let number = 0; number < 1000; number++) {
      const hash = hashPath(skinBinPath(champion, number));
      if (!has(hash)) continue;
      const info = describeSkin(champion, number);
      if (!info) continue;
      const used = [info.mesh, info.skeleton, info.texture, ...info.overrides.values()].map(reference);
      skins.push({
        number,
        label: info.label,
        changed: modHas(hash) || used.some((item) => item && modHas(item)),
      });
    }
    return skins;
  },

  loadSkin({ champion, number }) {
    const info = number === null ? null : describeSkin(champion, number);
    const contents = info ? [] : modContents();
    let meshData = null;
    let skeletonData = null;
    if (info) {
      const mesh = reference(info.mesh);
      const skeleton = reference(info.skeleton);
      meshData = mesh && read(mesh);
      skeletonData = skeleton && read(skeleton);
    }
    if (!info) {
      const largest = (kind) => contents.filter((item) => item.kind === kind).sort((a, b) => b.size - a.size)[0];
      const mesh = largest('skn');
      const skeleton = largest('skl');
      meshData = mesh && read(mesh.hash);
      skeletonData = skeleton && read(skeleton.hash);
    }
    if (!meshData) return { missingModel: true };

    let mesh;
    try {
      mesh = readMesh(meshData);
    } catch (error) {
      throw new Error(t('error.model', { error: error.message }));
    }
    let skeleton = null;
    let warning = '';
    if (skeletonData) {
      try {
        skeleton = readSkeleton(skeletonData);
      } catch (error) {
        warning = message('warn.skeleton', { error: error.message });
      }
    }

    const textures = new Map();
    const use = (hash) => {
      if (!hash) return null;
      if (!textures.has(hash)) textures.set(hash, decodeTexture(hash));
      return textures.get(hash) ? id(hash) : null;
    };
    let submeshes;
    if (info) {
      submeshes = mesh.ranges.map((range) => {
        const name = range.name.toLowerCase();
        return { ...range, texture: use(reference(info.overrides.get(name) ?? info.texture)), hidden: info.hidden.includes(name) };
      });
    } else {
      // Without a .bin the match is unknown: use the texture named like the submesh, otherwise the largest one.
      const images = contents.filter((item) => item.kind === 'tex' || item.kind === 'dds').sort((a, b) => b.size - a.size);
      submeshes = mesh.ranges.map((range) => {
        const match = images.find((item) => item.name.toLowerCase().includes(range.name.toLowerCase()));
        return { ...range, texture: use((match ?? images[0])?.hash), hidden: /recall/i.test(range.name) };
      });
      warning ||= message('warn.noBin');
    }
    const missing = submeshes.filter((item) => !item.texture && !item.hidden).length;
    if (missing) warning ||= message('warn.missing', { count: missing });

    return {
      mesh, skeleton, submeshes, warning,
      textures: [...textures.values()].filter(Boolean),
      clips: info && skeleton ? clipsOf(info) : contents.filter((item) => item.kind === 'anm')
        .map((item) => ({ id: id(item.hash), name: item.name.replace(/\.anm$/i, '') })),
    };
  },

  loadClip({ clip }) {
    return readAnimation(read(BigInt(`0x${clip}`)));
  },

  /** Replaces a texture with `pixels` (from PNG/JPG) or `file` (.tex/.dds). The output keeps the original format. */
  async replaceTexture({ texture, pixels, width, height, file }) {
    const hash = BigInt(`0x${texture}`);
    const original = read(hash);
    let data;
    if (file) {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const decoded = readTexture(bytes);
      const same = original && String.fromCharCode(...bytes.subarray(0, 4)) === String.fromCharCode(...original.subarray(0, 4));
      data = same ? bytes : encodeTexture(decoded.pixels, original ?? new Uint8Array(), decoded.width, decoded.height);
    } else {
      data = encodeTexture(new Uint8Array(pixels.buffer), original ?? new Uint8Array(), width, height);
    }
    main.edits.set(hash, data);
    return decodeTexture(hash);
  },

  /** `full`: original size for editing, otherwise the size used by the preview. */
  textureImage({ texture, full }) {
    const hash = BigInt(`0x${texture}`);
    return full ? readTexture(read(hash)) : decodeTexture(hash);
  },

  /** The texture of the open skin at its original size, including edits. */
  texturePng: ({ texture }) => encodePng(readTexture(read(BigInt(`0x${texture}`)))),

  resetTexture({ texture }) {
    const hash = BigInt(`0x${texture}`);
    main.edits.delete(hash);
    return decodeTexture(hash);
  },

  async exportFantome({ info, cover, champion }) {
    const { mod, edits, names, homes } = main;
    if (!mod && !edits.size) throw new Error(t('error.nothingChanged'));
    const entries = composeEntries(mod, edits, new Map([...(mod?.names ?? []), ...names]), champion, homes);
    const newInfo = structuredClone(mod?.info ?? {});
    for (const [name, value] of Object.entries(info)) setInfoField(newInfo, name, value);
    entries.delete(mod?.infoName);
    entries.set('META/info.json', infoBytes(newInfo));
    if (cover) {
      if (mod?.coverName) entries.delete(mod.coverName);
      entries.set('META/image.png', await bytesOf(cover));
    }
    const bytes = writeFantome(entries);
    closeMod(await openMod(bytes)); // verify our own output by reading it back before it is handed out
    return new Blob([bytes], { type: 'application/octet-stream' });
  },

  // ---- Side-by-side comparison ----

  originalSkin({ champion, number, source }) {
    if (source === 'game' && !main.base) return { needsWad: true };
    if (source === 'game' && number === null) return { missingModel: true };
    return within(originalSession(source), () => actions.loadSkin({ champion, number }));
  },
  originalClip: ({ clip, source }) => within(originalSession(source), () => actions.loadClip({ clip })),

  // ---- Checking and repairing ----

  /** The WAD that is already open is offered again when it fits the mod. */
  currentBase: ({ champions }) =>
    (main.base && champions.some((name) => name.toLowerCase() === main.base.champion.toLowerCase()) ? main.base.file : null),

  async checkMod({ file, wad }) {
    closeRepair();
    const base = openBase(wad);
    let mod;
    try {
      mod = await openMod(await bytesOf(file));
      const champions = championsOf(mod);
      const champion = champions.find((name) => name.toLowerCase() === base.champion.toLowerCase());
      if (champions.length && !champion) {
        throw new Error(t('check.wrongChampion', { champions: listOf(champions), base: base.champion, first: champions[0] }));
      }
      const old = newSession(mod, base);
      const gameOnly = newSession(null, base);
      const describe = {
        mod: (number) => within(old, () => skinSetup(base.champion, number)),
        game: (number) => within(gameOnly, () => skinSetup(base.champion, number)),
      };
      const check = checkMod(mod, base, base.champion, describe);
      repair = { old, fresh: null, check, plan: null };
      return {
        issues: check.issues.map(({ apply, ...issue }) => ({ ...issue, fixable: Boolean(apply) })),
        notes: check.notes,
        champion: base.champion,
        format: mod.format,
      };
    } catch (error) {
      closeMod(mod);
      base.wad.close();
      throw error;
    }
  },

  planRepair({ answers }) {
    const { plan, lines } = planRepair(repair.check, answers);
    repair.plan = plan;
    return lines;
  },

  /** Applies only the plan the user has seen. */
  async applyRepair() {
    if (!repair.plan) throw new Error(t('check.reviewFirst'));
    const { bytes, format, note, repaired, dropped } = await applyRepair(repair.check, repair.plan);
    closeMod(repair.fresh?.mod);
    const { base } = repair.old;
    repair.fresh = newSession(repaired, base);
    const again = checkMod(repaired, base, base.champion, {
      mod: (number) => within(repair.fresh, () => skinSetup(base.champion, number)),
      game: (number) => within(newSession(null, base), () => skinSetup(base.champion, number)),
    });
    return {
      blob: new Blob([bytes], { type: 'application/octet-stream' }), format, note, dropped, name: infoField(repaired.info, 'Name'),
      remaining: again.issues.map(({ level, title, reason }) => ({ level, title, reason })),
    };
  },

  compareSkins: () => within(repair.fresh, () => actions.listSkins({ champion: repair.fresh.base.champion })),
  compareSkin: ({ which, number }) =>
    within(repair[which], () => actions.loadSkin({ champion: repair[which].base.champion, number })),
  compareClip: ({ which, clip }) => within(repair[which], () => (has(BigInt(`0x${clip}`)) ? actions.loadClip({ clip }) : null)),
  closeRepair,
};

const ready = initCore();
let queue = Promise.resolve();
onmessage = ({ data: { call, action, args } }) => {
  // Requests run one after another; otherwise a half-opened mod could be read.
  queue = queue.then(async () => {
    try {
      await ready;
      postMessage({ call, result: await actions[action](args) });
    } catch (error) {
      const crashed = error instanceof WebAssembly.RuntimeError;
      postMessage({ call, error: crashed ? t('error.crash') : error.message || String(error) });
    }
  });
};
