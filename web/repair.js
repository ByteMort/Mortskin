// Checks and repairs mods. The reference is always the current WAD the user chose; there is no fixed list of patches.
//
// Every problem has one of three levels:
//   auto : the WAD or the file format leaves no doubt about the right result
//   ask  : several results may be right or the look may change; the default is to leave it alone
//   no   : the information or file that is needed does not exist anywhere
import {
  hashPath, clearSchema, learnSchema, inspectBin, applyBin, textureInfo, ddsToTex, readTexture, encodeTexture, readMesh, readSkeleton,
  readAnimation,
} from './core.js';
import {
  id, magic, modHashes, readFromMod, composeEntries, composePackage, writeFantome, openMod, closeMod, infoBytes, infoField, setInfoField,
  hasInfoText,
} from './fantome.js';
import { F, fieldName } from './hashes.js';
import { t, listOf } from './i18n.js';

const MAX_SKINS = 1000;
const baseName = (path) => path.split('/').pop().toLowerCase();
/** The last two segments, so that `skins/skin12.bin` and `animations/skin12.bin` stay distinct. */
const shortName = (path) => path.split('/').slice(-2).join('/').toLowerCase();
/** Shortens the game's "Skins_Skin0_Skins_Skin1…" names, which run to hundreds of characters. */
const linkName = (link) => link.replace(/((?:Root|Skin\d+)(?:_Skins_Skin\d+){3,})/i, (all) => `${all.split('_Skins_')[0]}…${all.split('_Skins_').pop()} (${all.split('_Skins_').length} skin)`);
const withExtension = (path, extension) => path.replace(/\.[^./]+$/, `.${extension}`);
const isAsset = (text) => /^(assets|data)\/.+\.[a-z0-9]{2,5}$/i.test(text);
const pickable = (list) => list.slice(0, 200);

/** Walks the .bin files of the game WAD to learn field types, file names and where each record lives. */
function studyGame(base, champion) {
  clearSchema();
  const game = { names: new Map(), references: new Set(), bins: new Map() };
  const learnName = (path) => game.names.set(hashPath(path), path);
  const queue = [];
  for (let number = 0; number < MAX_SKINS; number++) {
    const path = `data/characters/${champion.toLowerCase()}/skins/skin${number}.bin`;
    if (base.wad.has(hashPath(path))) queue.push(path);
  }
  while (queue.length) {
    const path = queue.pop();
    const hash = hashPath(path);
    if (game.bins.has(hash) || !base.wad.has(hash)) continue;
    learnName(path);
    const data = base.wad.read(hash);
    learnSchema(data);
    const info = inspectBin(data);
    game.bins.set(hash, { path, objects: info.objects, links: info.links });
    for (const text of info.texts) {
      if (isAsset(text)) learnName(text);
      game.references.add(hashPath(text));
    }
    for (const reference of info.hashes) game.references.add(BigInt(`0x${reference}`));
    for (const link of info.links) {
      learnName(link);
      queue.push(link);
    }
  }
  return game;
}

/** @returns {{ issues: object[], notes: string[], context: object }} */
export function checkMod(mod, base, champion, describe) {
  const issues = [];
  const notes = [];
  const report = (level, title, reason, { items = [], input = null, apply = null } = {}) => {
    issues.push({ id: issues.length, level, title, reason, items: pickable(items), count: items.length, input, apply });
  };

  checkContainer(mod, report);
  if (!modHashes(mod).size) report('no', t('repair.emptyTitle'), t('repair.empty'));
  const unreadable = new Set();
  for (const wad of mod.packed) for (const hash of wad.damaged()) unreadable.add(hash);
  const game = studyGame(base, champion);
  if (!game.bins.size) throw new Error(t('repair.noSkins', { champion }));

  const hashes = modHashes(mod);
  const names = new Map(mod.names);
  for (const [hash, path] of game.names) if (hashes.has(hash) && !names.has(hash)) names.set(hash, path);

  // ---- The .bin files of the mod ----
  const content = new Map(); // hash -> content type
  const read = (hash) => readFromMod(mod, hash);
  const bins = new Map();
  for (const hash of hashes) {
    if (unreadable.has(hash)) continue;
    const data = read(hash);
    const kind = magic(data);
    content.set(hash, kind);
    if (kind !== 'bin') continue;
    try {
      bins.set(hash, inspectBin(data));
    } catch (error) {
      unreadable.add(hash);
      console.warn('unreadable bin', id(hash), error.message);
    }
  }
  for (const info of bins.values()) {
    for (const path of [...info.links, ...info.texts.filter(isAsset), ...info.convert]) {
      const hash = hashPath(path);
      if (hashes.has(hash) && !names.has(hash)) names.set(hash, path);
    }
  }
  const nameOf = (hash) => names.get(hash) ?? t('repair.unnamed', { hash: id(hash) });
  const exists = (hash) => (hashes.has(hash) && !unreadable.has(hash)) || base.wad.has(hash);

  if (unreadable.size) {
    const list = [...unreadable];
    report('ask', t('repair.corruptTitle', { count: list.length }),
      t('repair.corrupt'), {
        items: list.map((hash) => t(base.wad.has(hash) ? 'repair.corruptInGame' : 'repair.corruptGone', { name: nameOf(hash) })),
        apply: (plan) => list.forEach((hash) => plan.drop.add(hash)),
      });
  }

  const references = new Set();
  for (const info of bins.values()) {
    for (const text of info.texts) references.add(hashPath(text));
    for (const text of info.convert) references.add(hashPath(text));
    for (const link of info.links) references.add(hashPath(link));
    for (const hash of info.hashes) references.add(BigInt(`0x${hash}`));
  }

  const context = { mod, base, champion, game, hashes, names, bins, unreadable, content, references, exists, nameOf, read, report, notes, describe };
  checkContents(context);
  checkTextures(context);
  checkPaths(context);
  checkBins(context);
  checkModels(context);

  const unnamed = [...hashes].filter((hash) => !references.has(hash) && !base.wad.has(hash) && !names.has(hash)).length;
  if (unnamed) notes.push(t('repair.unnamedNote', { count: unnamed }));
  if (mod.layers.length) notes.push(t('repair.layersNote', { layers: listOf(mod.layers) }));
  return { issues, notes, context };
}

// ---- Package and info.json ----

function checkContainer(mod, report) {
  const { damage, info, format } = mod;
  if (damage.directory) {
    report('auto', t('repair.directoryTitle'), t('repair.directory'), { apply: () => {} });
  }
  if (damage.lost.length) {
    report('ask', t('repair.lostTitle', { count: damage.lost.length }), t('repair.lost'), {
      items: damage.lost,
      apply: (plan) => {
        damage.lost.forEach((name) => plan.dropEntries.add(name));
        plan.rewrite = true;
      },
    });
  }
  // WADs that can be checked file by file are left out here; their damaged files are reported separately.
  const bad = damage.bad.filter((name) => ![...mod.wads.values()].some((wad) => wad.open && wad.packed === name) && name !== mod.infoName);
  if (bad.length) {
    report('ask', t('repair.crcTitle', { count: bad.length }), t('repair.crc'), {
      items: bad, apply: (plan) => bad.forEach((name) => plan.dropEntries.add(name)),
    });
  }
  const wadDamaged = damage.bad.some((name) => [...mod.wads.values()].some((wad) => wad.open && wad.packed === name));
  if (wadDamaged) {
    report('auto', t('repair.wadTitle'), t('repair.wad'), { apply: (plan) => { plan.rewrite = true; } });
  }

  if (format === 'modpkg') return; // the parser has already validated the metadata
  if (damage.bad.includes(mod.infoName) && damage.info === 'ok') {
    report('ask', t('repair.infoCrcTitle'), t('repair.infoCrc'), {
      items: ['Name', 'Author', 'Version', 'Description'].map((name) => `${name}: ${infoField(info, name)}`), apply: () => {},
    });
  }
  if (damage.info === 'commas') {
    report('auto', t('repair.commasTitle'), t('repair.commas'), { apply: () => {} });
  }
  const broken = damage.info === 'missing' || damage.info === 'invalid';
  const ask = [];
  for (const name of ['Name', 'Author', 'Version']) if (!infoField(info, name)) ask.push(name);
  if (broken || ask.length) {
    const title = t({ missing: 'repair.infoMissing', invalid: 'repair.infoInvalid' }[damage.info] ?? 'repair.infoIncomplete');
    report('ask', title, t('repair.info'), {
      items: damage.info === 'invalid' ? [t('repair.infoRaw', { text: damage.infoRaw.slice(0, 400) })] : [],
      input: { type: 'info', fields: ask },
      apply: (plan, answer) => Object.assign(plan.info, answer),
    });
  }
  const numeric = ['Name', 'Author', 'Version'].filter((name) => infoField(info, name) && !hasInfoText(info, name));
  const needsText = [...numeric, ...(hasInfoText(info, 'Description') ? [] : ['Description'])];
  if (needsText.length) {
    report('auto', t('repair.infoTypeTitle'), t('repair.infoType'), {
      items: needsText, apply: (plan) => needsText.forEach((name) => { plan.info[name] = infoField(info, name); }),
    });
  }
}

// ---- File contents ----

const EXPECTED = { tex: ['tex', 'dds'], dds: ['tex', 'dds'], skn: ['skn'], skl: ['skl'], anm: ['anm'], bin: ['bin'] };

/** Files whose contents do not match their name: empty, wiped or overwritten by another file. */
function checkContents({ base, content, names, references, report }) {
  const wrong = [];
  for (const [hash, kind] of content) {
    const path = names.get(hash);
    const expected = path && EXPECTED[path.split('.').pop().toLowerCase()];
    if (expected && !expected.includes(kind) && (references.has(hash) || base.wad.has(hash))) wrong.push(hash);
  }
  const replaceable = wrong.filter((hash) => base.wad.has(hash));
  const lost = wrong.filter((hash) => !base.wad.has(hash));
  if (replaceable.length) {
    report('ask', t('repair.contentTitle', { count: replaceable.length }), t('repair.content'), {
      items: replaceable.map((hash) => names.get(hash)), apply: (plan) => replaceable.forEach((hash) => plan.drop.add(hash)),
    });
  }
  if (lost.length) {
    report('no', t('repair.contentTitle', { count: lost.length }), t('repair.contentLost'), { items: lost.map((hash) => names.get(hash)) });
  }
}

// ---- Textures ----

function checkTextures({ base, hashes, names, content, references, nameOf, read, report, notes }) {
  const moves = []; // .dds -> .tex without loss
  const lossy = [];
  const rename = []; // named .dds although the contents are .tex
  const wrap = []; // named .tex although the contents are .dds
  const unnamedDds = [];
  const broken = []; // { hash, reason }
  const truncated = [];
  const odd = [];
  let untouched = 0;
  for (const hash of hashes) {
    const kind = content.get(hash);
    if (kind !== 'tex' && kind !== 'dds') continue;
    let info;
    try {
      info = textureInfo(read(hash));
    } catch (error) {
      broken.push({ hash, reason: error.message });
      continue;
    }
    if (info.kind === 'tex' && info.available < info.mips) {
      if (info.available) truncated.push(hash);
      else broken.push({ hash, reason: t('repair.textureCut') });
      continue;
    }
    if (info.error) {
      broken.push({ hash, reason: info.error });
      continue;
    }
    const path = names.get(hash);
    const used = references.has(hash);
    if (kind === 'dds') {
      if (info.cube) {
        untouched++;
        continue;
      }
      if (!path) {
        if (used) unnamedDds.push(hash);
        else untouched++;
        continue;
      }
      if (/\.tex$/i.test(path)) {
        (info.lossless ? wrap : lossy).push({ hash, path, target: path });
        continue;
      }
      const target = withExtension(path, 'tex');
      const targetHash = hashPath(target);
      // If the game still uses .dds the file is in the right place; an existing .tex in the mod is never overwritten.
      if (base.wad.has(hash) || hashes.has(targetHash) || !(used || base.wad.has(targetHash))) {
        untouched++;
        continue;
      }
      (info.lossless ? moves : lossy).push({ hash, path, target });
    } else {
      if (path && /\.dds$/i.test(path) && !base.wad.has(hash) && !hashes.has(hashPath(withExtension(path, 'tex')))) {
        rename.push({ hash, path, target: withExtension(path, 'tex') });
      }
      // Block compression requires multiples of 4, and the game's own files follow that too.
      if (info.block && (info.width % 4 || info.height % 4)) odd.push({ hash, info });
    }
  }

  const convert = (list) => (plan) => {
    for (const { hash, path, target } of list) {
      plan.make.set(hash, (data) => (magic(data) === 'dds' ? ddsToTex(data) : data));
      if (target !== path) plan.moves.set(path.toLowerCase(), target);
    }
  };
  const line = ({ path, target }) => (path === target ? path : `${path} → ${baseName(target)}`);
  if (moves.length) {
    report('auto', t('repair.ddsTitle', { count: moves.length }), t('repair.dds'), { items: moves.map(line), apply: convert(moves) });
  }
  if (rename.length) {
    report('auto', t('repair.renameTitle', { count: rename.length }), t('repair.rename'), { items: rename.map(line), apply: convert(rename) });
  }
  if (wrap.length) {
    report('auto', t('repair.wrapTitle', { count: wrap.length }), t('repair.wrap'), { items: wrap.map(line), apply: convert(wrap) });
  }
  if (lossy.length) {
    report('ask', t('repair.lossyTitle', { count: lossy.length }), t('repair.lossy'), { items: lossy.map(line), apply: convert(lossy) });
  }
  if (unnamedDds.length) {
    report('ask', t('repair.ddsUnnamedTitle', { count: unnamedDds.length }),
      t('repair.ddsUnnamed'), {
        items: unnamedDds.map(nameOf),
        apply: (plan) => unnamedDds.forEach((hash) => plan.make.set(hash, ddsToTex)),
      });
  }
  if (truncated.length) {
    report('ask', t('repair.cutTitle', { count: truncated.length }),
      t('repair.cut'), {
        items: truncated.map(nameOf), apply: (plan) => truncated.forEach((hash) => plan.make.set(hash, rebuildFromMips)),
      });
  }
  if (odd.length) {
    report('ask', t('repair.oddTitle', { count: odd.length }),
      t('repair.odd'), {
        items: odd.map(({ hash, info }) => `${nameOf(hash)}: ${info.width}×${info.height}`),
        apply: (plan) => odd.forEach(({ hash }) => plan.make.set(hash, (data) => {
          const image = readTexture(data);
          const size = (value) => Math.ceil(value / 4) * 4;
          return resizeTexture(image, size(image.width), size(image.height), data);
        })),
      });
  }
  const inGame = broken.filter(({ hash }) => base.wad.has(hash));
  const gone = broken.filter(({ hash }) => !base.wad.has(hash));
  const why = ({ hash, reason }) => `${nameOf(hash)}: ${reason}`;
  if (inGame.length) {
    report('ask', t('repair.brokenTitle', { count: inGame.length }), t('repair.brokenInGame'), {
      items: inGame.map(why), apply: (plan) => inGame.forEach(({ hash }) => plan.drop.add(hash)),
    });
  }
  if (gone.length) report('no', t('repair.brokenTitle', { count: gone.length }), t('repair.brokenGone'), { items: gone.map(why) });
  if (untouched) notes.push(t('repair.ddsNote', { count: untouched }));
}

function resizeTexture({ pixels, width, height }, newWidth, newHeight, original) {
  const canvas = new OffscreenCanvas(width, height);
  canvas.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(pixels.buffer), width, height), 0, 0);
  const target = new OffscreenCanvas(newWidth, newHeight).getContext('2d');
  target.drawImage(canvas, 0, 0, newWidth, newHeight);
  const data = target.getImageData(0, 0, newWidth, newHeight).data;
  return encodeTexture(new Uint8Array(data.buffer), original, newWidth, newHeight);
}

/** Rebuilds the full size of a cut-off .tex from its intact smaller levels. */
function rebuildFromMips(data) {
  const { width, height, mips, available } = textureInfo(data);
  const level = mips - available;
  // The small levels come first, so with their own size in the header they read as a valid .tex.
  const small = data.slice();
  const view = new DataView(small.buffer);
  view.setUint16(4, Math.max(1, width >> level), true);
  view.setUint16(6, Math.max(1, height >> level), true);
  return resizeTexture(readTexture(small), width, height, data);
}

// ---- File paths ----

function checkPaths({ base, champion, game, hashes, names, bins, references, exists, nameOf, report, notes }) {
  const own = new RegExp(`^(assets/characters|data/characters|data)/${champion}[/_.]`, 'i');
  const byName = new Map(); // file name -> known full paths
  for (const [hash, path] of [...game.names, ...names]) {
    if (!exists(hash)) continue;
    const key = baseName(path);
    byName.set(key, (byName.get(key) ?? new Map()).set(path.toLowerCase(), path));
  }

  // Folders the mod created for itself (e.g. assets/mymod/): a file missing there cannot be in another WAD.
  const root = (path) => path.toLowerCase().split('/').slice(0, 2).join('/');
  const gameRoots = new Set([...game.names.values()].map(root));
  const modRoots = new Set([...hashes].map((hash) => names.get(hash)).filter(Boolean).map(root).filter((path) => !gameRoots.has(path)));

  const swapped = [];
  const missing = [];
  let elsewhere = 0;
  const seen = new Set();
  for (const info of bins.values()) {
    for (const text of [...info.texts, ...info.convert]) {
      const key = text.toLowerCase();
      const hash = hashPath(text);
      if (!isAsset(text) || seen.has(key) || exists(hash)) continue;
      seen.add(key);
      const other = /\.dds$/i.test(text) ? withExtension(text, 'tex') : /\.tex$/i.test(text) ? withExtension(text, 'dds') : null;
      if (other && exists(hashPath(other))) swapped.push({ text, target: other });
      else if (game.references.has(hash)) continue; // the game itself refers to it the same way
      else if (own.test(text) || modRoots.has(root(text))) missing.push(text);
      else elsewhere++;
    }
  }
  if (swapped.length) {
    report('auto', t('repair.extTitle', { count: swapped.length }), t('repair.ext'), {
      items: swapped.map(({ text, target }) => `${text} → ${baseName(target)}`),
      apply: (plan) => swapped.forEach(({ text, target }) => plan.moves.set(text.toLowerCase(), target)),
    });
  }

  const lost = [];
  for (const text of missing) {
    const stem = baseName(text);
    const options = [...new Map([...(byName.get(stem) ?? []), ...((/\.dds$/i.test(text) && byName.get(baseName(withExtension(text, 'tex')))) || [])]).values()];
    if (!options.length) {
      lost.push(text);
      continue;
    }
    report('ask', t('repair.notFoundTitle', { name: stem }), t('repair.notFound', { path: text, count: options.length }), {
      input: { type: 'choice', options: options.map((path) => ({ value: path, label: path })) },
      apply: (plan, answer) => plan.moves.set(text.toLowerCase(), answer),
    });
  }
  if (lost.length) report('no', t('repair.missingTitle', { count: lost.length }), t('repair.missing'), { items: lost });
  if (elsewhere) notes.push(t('repair.elsewhereNote', { count: elsewhere }));

  // Mod files with a known name that nothing uses any more: the game may have moved the file.
  for (const hash of hashes) {
    const path = names.get(hash);
    if (!path || !own.test(path) || !/\.(skn|skl|anm|tex|dds)$/i.test(path) || references.has(hash) || base.wad.has(hash)) continue;
    if (/\.dds$/i.test(path) && base.wad.has(hashPath(withExtension(path, 'tex')))) continue; // handled with the textures
    const options = [...game.names].filter(([target, name]) => base.wad.has(target) && baseName(name) === baseName(path)).map(([, name]) => name);
    if (!options.length) continue;
    report('ask', t('repair.unusedTitle', { name: baseName(path) }), t('repair.unused', { path: nameOf(hash) }), {
      input: { type: 'choice', options: options.map((name) => ({ value: name, label: name })) },
      apply: (plan, answer) => plan.moves.set(path.toLowerCase(), answer),
    });
  }
}

// ---- .bin structure ----

function checkBins({ champion, game, bins, exists, nameOf, report, notes }) {
  const at = (plan, hash) => {
    if (!plan.bins.has(hash)) plan.bins.set(hash, { samplers: false, convert: false, removeLinks: new Set(), addLinks: [], objects: [], fields: [] });
    return plan.bins.get(hash);
  };
  const structure = [];
  const convert = [];
  const samplers = [];
  const nameless = [];
  const other = [];
  for (const [hash, info] of bins) {
    if (info.convert.length) convert.push([hash, info.convert.length]);
    if (info.samplers) samplers.push([hash, info.samplers]);
    if (info.nameless) nameless.push(t('repair.records', { name: nameOf(hash), count: info.nameless }));
    for (const item of info.other) other.push(t('repair.fieldChanged', { name: nameOf(hash), field: fieldName(item.field), have: item.have, want: item.want }));
    structure.push(hash);
  }
  if (samplers.length) {
    report('auto', t('repair.samplerTitle'), t('repair.sampler'), {
      items: samplers.map(([hash, count]) => t('repair.records', { name: nameOf(hash), count })),
      apply: (plan) => samplers.forEach(([hash]) => { at(plan, hash).samplers = true; }),
    });
  }
  if (convert.length) {
    report('auto', t('repair.pathTitle'), t('repair.path'), {
      items: convert.map(([hash, count]) => t('repair.paths', { name: nameOf(hash), count })),
      apply: (plan) => convert.forEach(([hash]) => { at(plan, hash).convert = true; }),
    });
  }
  if (nameless.length) report('no', t('repair.roleTitle'), t('repair.role'), { items: nameless });
  if (other.length) report('no', t('repair.typeTitle'), t('repair.type'), { items: other });

  for (const hash of structure) checkAgainstGame(hash);

  function checkAgainstGame(hash) {
    const info = bins.get(hash);
    const current = game.bins.get(hash);
    const own = new RegExp(`^data/(characters/${champion}/|${champion}_)`, 'i');
    const dead = info.links.filter((link) => !exists(hashPath(link)));
    const surelyDead = dead.filter((link) => own.test(link));
    const unsure = dead.filter((link) => !own.test(link));
    const isShared = (link) => /_multi_skins_/i.test(link);
    const fresh = (current?.links ?? []).filter((link) => isShared(link) && !info.links.some((old) => old.toLowerCase() === link.toLowerCase()));

    // A link is certainly needed when a record the mod refers to exists only in the game's new shared files.
    const reachable = new Set();
    const visit = (path, seen) => {
      const target = hashPath(path);
      if (seen.has(target)) return;
      seen.add(target);
      const bin = bins.get(target) ?? game.bins.get(target);
      if (!bin) return;
      for (const object of Object.keys(bin.objects)) reachable.add(object);
      for (const link of bin.links) visit(link, seen);
    };
    for (const object of Object.keys(info.objects)) reachable.add(object);
    const seen = new Set([hash]);
    for (const link of info.links) visit(link, seen);
    const wanted = info.objectLinks.map(String).filter((object) => !reachable.has(object));
    const needed = fresh.filter((link) => wanted.some((object) => game.bins.get(hashPath(link))?.objects[object]));

    if (surelyDead.length) {
      const legacy = surelyDead.some((link) => /_skins_/i.test(link)) && fresh.length > 0;
      const add = [...(legacy ? fresh : needed)];
      report('auto', t('repair.deadTitle', { name: shortName(nameOf(hash)) }),
        t(legacy ? 'repair.deadLegacy' : 'repair.dead'), {
          items: [...surelyDead.map((link) => `− ${linkName(link)}`), ...add.map((link) => `+ ${linkName(link)}`)],
          apply: (plan) => {
            surelyDead.forEach((link) => at(plan, hash).removeLinks.add(link));
            at(plan, hash).addLinks.push(...add);
          },
        });
      if (legacy) needed.length = fresh.length = 0;
    }
    if (needed.length) {
      report('auto', t('repair.neededTitle', { name: shortName(nameOf(hash)) }), t('repair.needed'), {
        items: needed.map((link) => `+ ${linkName(link)}`), apply: (plan) => at(plan, hash).addLinks.push(...needed),
      });
    }
    const optional = fresh.filter((link) => !needed.includes(link));
    if (optional.length) {
      report('ask', t('repair.optionalTitle', { name: shortName(nameOf(hash)) }),
        t('repair.optional'), {
          items: optional.map((link) => `+ ${linkName(link)}`), apply: (plan) => at(plan, hash).addLinks.push(...optional),
        });
    }
    if (unsure.length) {
      notes.push(t('repair.unsureNote', { name: shortName(nameOf(hash)), count: unsure.length }));
    }
    if (!current) return;

    const objects = Object.keys(current.objects).filter((object) => !info.objects[object]);
    const fields = [];
    for (const [object, { class: type, fields: want }] of Object.entries(current.objects)) {
      const have = info.objects[object];
      if (have?.class !== type) continue;
      for (const field of want) if (!have.fields.includes(field)) fields.push([Number(object), field, type]);
    }
    if (objects.length || fields.length) {
      report('ask', t('repair.recordsTitle', { name: shortName(nameOf(hash)) }),
        t('repair.recordsWhy'), {
          items: [
            ...fields.map(([, field, type]) => t('repair.fieldItem', { class: fieldName(type), field: fieldName(field) })),
            ...objects.map((object) => t('repair.recordItem', { class: fieldName(current.objects[object].class), name: fieldName(object) })),
          ],
          apply: (plan) => {
            at(plan, hash).objects.push(...objects.map(Number));
            at(plan, hash).fields.push(...fields.map(([object, field]) => [object, field]));
          },
        });
    }
  }
}

// ---- Model, skeleton and materials ----

function checkModels({ base, champion, bins, nameOf, read, content, hashes, report, describe, unreadable }) {
  const open = (hash) => (hashes.has(hash) && !unreadable.has(hash) ? read(hash) : base.wad.has(hash) ? base.wad.read(hash) : null);
  for (const [hash, kind] of content) {
    if (kind !== 'skn' && kind !== 'skl' && kind !== 'anm') continue;
    try {
      ({ skn: readMesh, skl: readSkeleton, anm: readAnimation })[kind](read(hash));
    } catch (error) {
      report('no', t('repair.decodeTitle', { name: shortName(nameOf(hash)) }), t('repair.decode', { error: error.message, kind }));
    }
  }
  const done = new Set();
  for (let number = 0; number < MAX_SKINS; number++) {
    const path = `data/characters/${champion.toLowerCase()}/skins/skin${number}.bin`;
    const hash = hashPath(path);
    if (!bins.has(hash)) continue;
    const skin = describe.mod(number);
    if (!skin?.mesh) continue;
    const key = `${skin.mesh}|${skin.skeleton}|${skin.overrides.join()}`;
    if (done.has(key)) continue;
    done.add(key);
    const meshData = open(skin.mesh);
    const skeletonData = skin.skeleton && open(skin.skeleton);
    if (!meshData || !skeletonData) continue; // a missing file is reported separately
    let mesh;
    let skeleton;
    try {
      mesh = readMesh(meshData);
      skeleton = readSkeleton(skeletonData);
    } catch {
      continue;
    }
    const label = `skin${number}`;
    const ids = new Set(skeleton.joints.map((joint) => joint.id));
    const bad = new Set();
    for (let i = 0; i < mesh.bones.length; i++) {
      if (!mesh.weights[i]) continue;
      const bone = mesh.bones[i];
      if (!ids.has(mesh.direct || !skeleton.influences.length ? bone : skeleton.influences[bone])) bad.add(bone);
    }
    if (bad.size) {
      report('no', t('repair.bonesTitle', { skin: label }),
        t('repair.bones', { count: bad.size, total: skeleton.joints.length }),
        { items: [...bad].map((bone) => t('repair.bone', { bone })) });
    }
    checkMaterials(label, hash, mesh, skin, describe.game(number)?.overrides ?? []);
    checkAnimations(label, skin, skeleton);
  }

  function checkMaterials(label, hash, mesh, skin, inGame) {
    const parts = mesh.ranges.map((range) => range.name);
    const known = new Set(parts.map((name) => name.toLowerCase()));
    const orphans = skin.overrides.filter((name) => !known.has(name.toLowerCase()) && !inGame.includes(name));
    if (!orphans.length) return;
    const covered = new Set(skin.overrides.map((name) => name.toLowerCase()));
    const free = parts.filter((name) => !covered.has(name.toLowerCase()));
    for (const name of orphans) {
      report('ask', t('repair.materialTitle', { name }),
        t('repair.material', { skin: label }), {
          input: { type: 'choice', options: free.map((part) => ({ value: part, label: part })) },
          apply: (plan, answer) => {
            if (!plan.submeshes.has(hash)) plan.submeshes.set(hash, new Map());
            plan.submeshes.get(hash).set(name, answer);
          },
        });
    }
  }

  function checkAnimations(label, skin, skeleton) {
    const joints = new Set(skeleton.joints.map((joint) => joint.hash));
    const strangers = [];
    let total = 0;
    for (const animation of skin.clips) {
      const data = open(animation);
      if (!data || magic(data) !== 'anm') continue;
      try {
        const moved = readAnimation(data).joints;
        total++;
        const missing = moved.filter((joint) => !joints.has(joint)).length;
        if (moved.length && missing / moved.length > 0.5) strangers.push(t('repair.animItem', { name: nameOf(animation), count: moved.length, missing }));
      } catch { /* undecodable files are reported above */ }
    }
    if (strangers.length) {
      report('no', t('repair.animTitle', { count: strangers.length, total, skin: label }),
        t('repair.anim'), { items: strangers });
    }
  }
}

// ---- Repair ----

/** Collects the changes for the chosen problems in one plan and lists what will be done. */
export function planRepair(check, answers) {
  const { context } = check;
  const plan = {
    info: {}, drop: new Set(), dropEntries: new Set(), make: new Map(), moves: new Map(), bins: new Map(), submeshes: new Map(), rewrite: false,
  };
  const lines = [];
  for (const issue of check.issues) {
    const answer = answers[issue.id];
    if (!issue.apply || answer === undefined || answer === false || answer === '') continue;
    if (issue.input?.type === 'info') {
      const empty = issue.input.fields.find((name) => !answer[name]?.trim());
      if (empty) throw new Error(t('repair.fillInfo'));
    }
    if (issue.input?.type === 'choice' && !issue.input.options.some((option) => option.value === answer)) throw new Error(t('repair.badChoice'));
    issue.apply(plan, answer);
    const detail = issue.input?.type === 'choice' ? [`→ ${answer}`]
      : issue.input?.type === 'info' ? Object.entries(answer).map(([name, value]) => `${name}: ${value}`) : issue.items;
    lines.push({ title: issue.title, items: detail, count: Math.max(issue.count, detail.length) });
  }
  if (!lines.length) throw new Error(t('repair.nothing'));
  if (context.unreadable.size && !plan.drop.size) throw new Error(t('repair.needDrop'));
  const infoIssue = check.issues.find((issue) => issue.input?.type === 'info');
  if (infoIssue && !Object.keys(plan.info).length) throw new Error(t('repair.needInfo'));
  return { plan, lines };
}

/** Applies the plan, writes the new package and verifies it by opening it again. The original bytes never change. */
export async function applyRepair(check, plan) {
  const { mod, base, champion, game, names, bins, read } = check.context;
  const changes = new Map();
  const newNames = new Map(names);
  for (const hash of plan.drop) changes.set(hash, null);
  for (const [hash, make] of plan.make) changes.set(hash, make(read(hash)));

  const movedHash = new Map();
  for (const [from, to] of plan.moves) {
    const source = hashPath(from);
    const target = hashPath(to);
    movedHash.set(source, target);
    if (!mod.files.has(source) && !mod.packed.some((wad) => wad.has(source))) continue; // only the reference changes
    changes.set(target, changes.get(source) ?? read(source));
    changes.set(source, null);
    newNames.set(target, to);
  }

  for (const [hash, info] of bins) {
    if (plan.drop.has(hash)) continue;
    const want = plan.bins.get(hash);
    const moved = (text) => plan.moves.get(text.toLowerCase());
    const submeshes = plan.submeshes.get(hash) ?? new Map();
    const rename = Object.fromEntries(info.texts.filter(moved).map((text) => [text, moved(text)]));
    for (const [from, to] of submeshes) rename[from] = to;
    const rehash = Object.fromEntries(info.hashes.filter((item) => movedHash.has(BigInt(`0x${item}`)))
      .map((item) => [item, id(movedHash.get(BigInt(`0x${item}`)))]));
    const convert = want?.convert ? Object.fromEntries(info.convert.map((text) => [text, id(hashPath(moved(text) ?? text))])) : {};
    let links = null;
    if (want?.removeLinks.size || want?.addLinks.length) {
      links = [...new Set([...info.links.filter((link) => !want.removeLinks.has(link)), ...want.addLinks])];
    }
    const nothing = !want && !Object.keys(rename).length && !Object.keys(rehash).length;
    if (nothing) continue;
    const current = game.bins.has(hash) ? base.wad.read(hash) : new Uint8Array();
    changes.set(hash, applyBin(read(hash), current, {
      samplers: want?.samplers ?? false, convert, rename, rehash, links, objects: want?.objects ?? [], fields: want?.fields ?? [],
    }));
  }
  if (plan.rewrite && !changes.size) {
    const [first] = mod.packed[0]?.sizes.keys() ?? [];
    if (first !== undefined) changes.set(first, read(first)); // an unchanged file is enough to have the WAD rewritten
  }

  let bytes = null;
  let format = mod.format;
  let note = '';
  if (mod.format === 'modpkg') {
    try {
      bytes = composePackage(mod, changes, newNames, champion);
    } catch (error) {
      format = 'fantome';
      note = t('repair.fallback', { error: error.message });
    }
  }
  if (!bytes) {
    const entries = composeEntries(mod, changes, newNames, champion);
    for (const name of plan.dropEntries) entries.delete(name);
    const info = structuredClone(mod.info);
    for (const [name, value] of Object.entries(plan.info)) setInfoField(info, name, value);
    entries.delete(mod.infoName);
    entries.set('META/info.json', infoBytes(info));
    bytes = writeFantome(entries);
  }

  const repaired = await openMod(bytes);
  if (!modHashes(repaired).size) {
    closeMod(repaired);
    throw new Error(t('repair.nothingLeft'));
  }
  for (const [hash, data] of changes) {
    const written = readFromMod(repaired, hash);
    const same = data ? written?.length === data.length && written.every((byte, index) => byte === data[index]) : !written;
    if (!same) {
      closeMod(repaired);
      throw new Error(t('repair.verify', { name: names.get(hash) ?? id(hash) }));
    }
  }
  return { bytes, format, note, repaired, dropped: plan.drop.size + plan.dropEntries.size };
}
