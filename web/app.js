// The page: library, opening and closing skins, materials, package details and export.
import { Viewer } from './viewer.js';
import { listSkins, addSkin, deleteSkin, filterSkins } from './library.js';
import { $, element, icon, label, download, safeName } from './dom.js';
import { createRepairDialog } from './repair-ui.js';
import { createEditor } from './editor.js';
import { createEffectsTab } from './effects-ui.js';
import { createSoundsTab } from './sounds-ui.js';
import { createCompare } from './compare.js';
import { pixelsOf } from './png.js';
import { t, say, percent, number, listOf, LANGUAGES, getLanguage, setLanguage, initialLanguage, onLanguageChange } from './i18n.js';

setLanguage(initialLanguage());

// ---- Worker ----

const worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
const calls = new Map();
let nextCall = 0;
worker.onmessage = ({ data }) => {
  const { resolve, reject } = calls.get(data.call);
  calls.delete(data.call);
  if (data.error) reject(new Error(data.error));
  else resolve(data.result);
};
worker.onerror = () => showStatus(t('stage.worker'), true);
const ask = (action, args = {}) => new Promise((resolve, reject) => {
  const call = nextCall++;
  calls.set(call, { resolve, reject });
  worker.postMessage({ call, action, args });
});
ask('setLanguage', { language: getLanguage() });

// ---- State ----

let viewer = null;
try {
  viewer = new Viewer($('view'));
} catch {
  showStatus(t('stage.noWebgl'), true);
}
let library = [];
/**
 * The open skin: { kind: 'mod' | 'game', champion, number, champions, skins, layers, hasBase, libraryId,
 * edited: ids of changed files, unsaved, warning, missingModel, materials, images, selected }.
 */
let session = null;
let cover = null; // a new cover chosen by the user
let coverUrl = null;
let listUrls = [];
let clipRequest = 0;
let tab = 'library';

let statusTimer;
function showStatus(text, isError = false) {
  clearTimeout(statusTimer);
  $('status').textContent = text;
  $('status').classList.toggle('error', isError);
  if (text && isError) statusTimer = setTimeout(() => showStatus(''), 10000);
}

/** Shows that something succeeded for a few seconds. */
function notify(text) {
  showStatus(text);
  statusTimer = setTimeout(() => showStatus(''), 5000);
}

/** Runs one piece of work at a time and shows its error, if any. */
let busy = false;
async function run(text, work) {
  if (busy) return;
  busy = true;
  showStatus(text);
  try {
    await work();
    if ($('status').textContent === text) showStatus('');
  } catch (error) {
    console.error(error);
    showStatus(error.message, true);
  } finally {
    busy = false;
  }
  loadDetail();
}

// ---- Library ----

async function refreshLibrary() {
  library = await listSkins();
  renderFilter();
  renderLibrary();
}

function renderFilter() {
  const champions = [...new Set(library.flatMap((skin) => skin.champions))].sort((a, b) => a.localeCompare(b));
  const selected = $('champion-filter').value;
  $('champion-filter').replaceChildren(new Option(t('library.all'), ''), ...champions.map((name) => new Option(name, name)));
  $('champion-filter').value = champions.includes(selected) ? selected : '';
}

function renderLibrary() {
  listUrls.forEach((url) => URL.revokeObjectURL(url));
  listUrls = [];
  const shown = filterSkins(library, { query: $('search').value, champion: $('champion-filter').value });
  $('library-list').replaceChildren(...shown.map(libraryRow));
  $('library-empty').textContent = shown.length ? '' : t(library.length ? 'library.noMatch' : 'library.empty');
}

function libraryRow(skin) {
  const name = skin.name || skin.fileName;
  let picture = element('span', { className: 'blank', textContent: name.slice(0, 1).toUpperCase() });
  if (skin.cover) {
    const url = URL.createObjectURL(skin.cover);
    listUrls.push(url);
    picture = element('img', { src: url, alt: '' });
  }
  const words = element('span', { className: 'words' },
    element('span', { textContent: name, title: name }),
    element('small', { textContent: [skin.champions.join(', '), skin.author].filter(Boolean).join(' · ') }));
  if (skin.damaged) words.append(element('small', { className: 'tag', textContent: t('library.damaged') }));
  const open = element('button', { className: 'open', onclick: () => run(t('library.openingSkin'), () => openLibrarySkin(skin)) }, picture, words);

  const inspect = element('button', { onclick: () => checkSkin(skin) }, icon('check'));
  label(inspect, t('library.check'));
  const remove = element('button', { className: 'delete' }, icon('delete'));
  label(remove, t('library.deleteLabel', { name }));
  remove.onclick = () => {
    if (!remove.classList.contains('sure')) {
      remove.classList.add('sure');
      remove.replaceChildren(t('common.sure'));
      setTimeout(() => { remove.classList.remove('sure'); remove.replaceChildren(icon('delete')); }, 3000);
      return;
    }
    run(t('library.deleting'), async () => {
      await deleteSkin(skin.id);
      if (session?.libraryId === skin.id) session.libraryId = null;
      await refreshLibrary();
    });
  };
  const row = element('li', {}, open, element('div', { className: 'row-actions' }, inspect, remove));
  row.classList.toggle('active', session?.libraryId === skin.id);
  return row;
}

const checkSkin = (skin) => { if (!busy) repairDialog.open(skin, Boolean(session?.unsaved)); };
const compare = viewer && createCompare({ ask, viewer });
if (!compare) $('compare').hidden = true;
const repairDialog = createRepairDialog({
  ask,
  onToggle: (open) => { if (viewer) viewer.paused = open; },
  async addToLibrary(file) {
    await addSkin(file, await ask('inspect', { file }));
    await refreshLibrary();
  },
});

async function addFiles(files) {
  const problems = [];
  let last = null;
  for (const file of files) {
    try {
      const { id } = await addSkin(file, await ask('inspect', { file }));
      last = id;
    } catch (error) {
      problems.push(`${file.name}: ${error.message}`);
    }
  }
  await refreshLibrary();
  selectTab('library');
  const skin = library.find((item) => item.id === last);
  if (skin) await openLibrarySkin(skin);
  if (problems.length) throw new Error(problems.join(' '));
}

// ---- Opening and closing skins ----

function begin(next) {
  compare?.close();
  session = { edited: new Set(), unsaved: false, number: null, skins: [], layers: [], ...next };
  cover = null;
  viewer?.clear();
  $('placeholder').hidden = true;
  $('need-model').hidden = true;
  $('toolbar').hidden = true;
  $('details').hidden = false;
  effectsTab.clear();
  soundsTab.clear();
  clearMaterials();
  $('parts').replaceChildren();
  selectDetail('textures');
  renderLibrary();
}

const mayDiscard = () => !session?.unsaved || confirm(t('top.discard'));

function markUnsaved(unsaved = true) {
  session.unsaved = unsaved;
  renderHeader();
}

async function openLibrarySkin(skin) {
  if (!mayDiscard()) return;
  const summary = await ask('openMod', { file: skin.file });
  begin({ kind: 'mod', champions: summary.champions, champion: summary.champions[0] ?? '', libraryId: skin.id, layers: summary.layers });
  fillPackage(summary);
  $('mod-champion').hidden = summary.champions.length < 2;
  $('mod-champion').replaceChildren(...summary.champions.map((name) => new Option(name, name)));
  await showSkins();
}

async function openGameWad(file) {
  if (!mayDiscard()) return;
  const { champion } = await ask('openBase', { file, keepMod: false });
  begin({ kind: 'game', champion, champions: [champion], hasBase: true });
  selectTab('game');
  $('mod-champion').hidden = true;
  fillPackage({ name: `${champion} skin` });
  await showSkins();
}

/** Closes the open skin, frees its files and returns to the empty page. */
async function closeSkin() {
  if (!mayDiscard()) return;
  compare?.close();
  clipRequest++;
  effectsTab.clear();
  soundsTab.clear();
  viewer?.clear();
  clearMaterials();
  session = null;
  cover = null;
  showCover(null);
  for (const id of ['details', 'toolbar', 'need-model', 'skins']) $(id).hidden = true;
  $('light').hidden = true;
  $('light-toggle').setAttribute('aria-expanded', false);
  $('placeholder').hidden = false;
  renderHeader();
  renderLibrary();
  await ask('closeSkin');
}

function renderHeader() {
  const shown = Boolean(session);
  $('open-skin').hidden = $('skin-actions').hidden = !shown;
  if (!shown) return;
  const skin = session.skins.find((item) => item.number === session.number);
  $('open-name').textContent = $('package').elements.Name.value.trim() || session.champion || t('common.skin');
  $('open-detail').textContent = [session.champion, skin && skinLabel(skin)].filter(Boolean).join(' · ');
  $('open-unsaved').hidden = !session.unsaved;
}

/** Reads the skins of the champion and opens the first suitable one. */
async function showSkins() {
  const skins = await ask('listSkins', { champion: session.champion });
  session.skins = skins;
  renderSkins();
  if (session.kind === 'game' && !skins.length) throw new Error(t('game.none'));
  const first = skins.find((skin) => skin.number === session.number)
    ?? skins.find((skin) => session.kind === 'mod' && skin.changed) ?? skins[0];
  await loadSkin(first?.number ?? null);
}

const skinLabel = (skin) => (skin.number === 0 ? t('game.defaultSkin') : skin.label || t('common.skin'));

function renderSkins() {
  const skins = session?.skins ?? [];
  $('skins').hidden = !skins.length || (session.kind === 'game') !== (tab === 'game');
  if (!skins.length) return;
  $('skins-title').textContent = t('skins.title', { champion: session.champion, count: skins.length });
  $('skin-list').replaceChildren(...skins.map((skin) => {
    const words = element('span', { className: 'words' }, element('span', { textContent: `${skin.number}. ${skinLabel(skin)}` }));
    if (session.kind === 'mod' && skin.changed) words.append(element('small', { className: 'tag', textContent: t('skins.changed') }));
    const row = element('li', {}, element('button', {
      className: 'open', onclick: () => run(t('common.loadingModel'), () => loadSkin(skin.number)),
    }, words));
    row.classList.toggle('active', skin.number === session.number);
    return row;
  }));
}

async function loadSkin(skinNumber) {
  session.number = skinNumber;
  renderSkins();
  renderHeader();
  const skin = await ask('loadSkin', { champion: session.champion, number: skinNumber });
  session.missingModel = Boolean(skin.missingModel);
  session.warning = skin.warning ?? '';
  $('need-model').hidden = !skin.missingModel;
  $('toolbar').hidden = Boolean(skin.missingModel);
  renderNotices();
  effectsTab.clear();
  soundsTab.clear();
  if (skin.missingModel) {
    viewer?.clear();
    compare?.close();
    clearMaterials();
    $('parts').replaceChildren();
    return;
  }
  viewer?.show(skin);
  session.materials = skin.submeshes.map((part, index) => ({ name: part.name, index, parts: [index], image: part.texture }));
  session.images = new Map(skin.textures.map((item) => [item.id, skinImage(item)]));
  renderMaterials();
  selectMaterial(Math.max(session.materials.findIndex((_, index) => !isHidden(index)), 0));
  renderParts();
  await compare?.load(session);
  await showClips(skin.clips);
}

/** Texts that depend on the open skin and on the language. */
function renderNotices() {
  const champion = session.champion || t('stage.champion');
  $('need-model-text').textContent = session.kind === 'mod' ? t('stage.noModelMod', { champion }) : t('stage.noModelGame');
  $('warning').textContent = say(session.warning);
  $('warning-box').hidden = !session.warning;
  $('complete').hidden = session.kind !== 'mod';
  $('layers').hidden = !session.layers.length;
  $('layers').textContent = t('pack.layers', { layers: listOf(session.layers) });
  $('export-hint').textContent = t(session.kind === 'mod' ? 'pack.keepsRest' : 'pack.onlyChanges');
}

function renderParts() {
  $('parts').replaceChildren(...session.materials.map((part, index) => {
    const box = element('input', { type: 'checkbox', checked: !isHidden(index) });
    box.onchange = () => {
      if (viewer) viewer.parts[index].visible = box.checked;
      compare?.syncParts();
      updateMaterial();
    };
    return element('li', {}, element('label', {}, box, part.name || t('materials.part', { number: index + 1 })));
  }));
}

// ---- Animation ----

/** Fills the list and plays the idle animation. */
async function showClips(clips) {
  $('clips').replaceChildren(new Option(t('common.noAnimation'), ''), ...clips.map((clip) => new Option(clip.name, clip.id)));
  const idle = clips.find((clip) => /^idle_?1?(_base)?$/i.test(clip.name))
    ?? clips.find((clip) => /^idle(?!_?in)/i.test(clip.name));
  $('clips').value = idle?.id ?? '';
  await playClip();
}

async function playClip() {
  const request = ++clipRequest;
  const clip = $('clips').value;
  const [animation, playOriginal] = await Promise.all([
    clip ? ask('loadClip', { clip }) : null,
    compare?.prepareClip(selectedClip(), session),
  ]);
  if (request !== clipRequest) return;
  viewer?.play(animation);
  playOriginal?.();
  $('play').disabled = $('stop').disabled = !clip;
  setPlaying(true); // choosing an animation while paused starts it
}

const selectedClip = () => ($('clips').value ? { id: $('clips').value, name: $('clips').selectedOptions[0].text } : null);

function setPlaying(playing) {
  if (viewer) viewer.playing = playing;
  compare?.syncPlayback();
  $('play').replaceChildren(icon(playing ? 'pause' : 'play'));
  label($('play'), t(playing ? 'toolbar.pause' : 'toolbar.play'));
}

function renderSpeeds() {
  const chosen = $('speed').value || '1';
  $('speed').replaceChildren(...[0.1, 0.25, 0.5, 1, 1.5, 2, 3].map((speed) => new Option(`${number(speed)}×`, speed)));
  $('speed').value = chosen;
}

// ---- Light ----

const DEFAULT_LIGHT = { shaded: false, brightness: 100, angle: 20 }; // the game draws skins unlit
const light = { ...DEFAULT_LIGHT };

function applyLight() {
  $('light-shaded').checked = light.shaded;
  $('light-brightness').value = light.brightness;
  $('light-brightness-text').textContent = percent(light.brightness);
  $('light-angle').value = light.angle;
  $('light-angle-text').textContent = `${light.angle}°`;
  $('light-angle').disabled = !light.shaded; // the direction has no effect on unlit materials
  const settings = { shaded: light.shaded, brightness: light.brightness / 100, angle: light.angle };
  viewer?.setLight(settings);
  compare?.setLight(settings);
}

// ---- Materials ----
// session.materials: [{ name, index, parts: [part number], image }], session.images: image -> texture that is shown

const material = $('material'); // the editing area, which is moved into the selected row

/** A small copy of a texture. */
function thumbnail({ pixels, width, height }) {
  const scale = Math.min(1, 256 / Math.max(width, height));
  const canvas = new OffscreenCanvas(Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale)));
  const image = new OffscreenCanvas(width, height);
  image.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(pixels), width, height), 0, 0);
  canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
  return canvas;
}

function paint(canvas, picture) {
  canvas.width = picture?.width ?? 1;
  canvas.height = picture?.height ?? 1;
  if (picture) canvas.getContext('2d').drawImage(picture, 0, 0);
}

function clearMaterials() {
  if (session) session.materials = null;
  $('textures-section').append(material);
  material.hidden = true;
  $('materials').replaceChildren();
}

/** What the list keeps of a texture; the pixels themselves are only needed for the thumbnail. */
function skinImage({ pixels, ...item }) {
  return item.error ? item : {
    ...item, picture: thumbnail({ pixels, ...item }), uneven: item.edited && Boolean(item.fullWidth % 4 || item.fullHeight % 4),
  };
}

function imageText(image) {
  if (!image) return t('materials.missing');
  if (image.error) return t('materials.unreadable', { error: image.error });
  const state = image.edited ? t('materials.changed') : image.fromMod ? t('materials.fromMod') : '';
  return [`${image.fullWidth}×${image.fullHeight} ${image.format}`, state].filter(Boolean).join(', ');
}

const materialName = ({ name, index }) => name || t('materials.item', { number: index + 1 });

function renderMaterials() {
  $('textures-section').append(material); // keep it while the rows are replaced
  $('materials').replaceChildren(...session.materials.map((item, index) => {
    const name = materialName(item);
    const words = element('span', { className: 'words' }, element('span', { textContent: name, title: name }), element('small'));
    return element('li', {}, element('button', { type: 'button', className: 'open', onclick: () => selectMaterial(index, true) }, element('canvas'), words));
  }));
  updateRows();
}

const isHidden = (index) => Boolean(viewer) && session.materials[index].parts.every((part) => !viewer.parts[part].visible);

function updateRows() {
  [...$('materials').children].forEach((row, index) => {
    const image = session.images.get(session.materials[index].image);
    paint(row.querySelector('canvas'), image?.picture);
    row.querySelector('small').textContent = imageText(image);
  });
}

function selectMaterial(index, flash = false) {
  session.selected = index;
  [...$('materials').children].forEach((row, at) => {
    row.classList.toggle('active', at === index);
    row.firstChild.setAttribute('aria-pressed', at === index);
    if (at === index) row.append(material);
  });
  updateMaterial();
  if (flash) viewer?.highlight(session.materials[index].parts);
}

function updateMaterial() {
  const chosen = session?.materials?.[session.selected];
  material.hidden = !chosen;
  if (!chosen) return;
  const image = session.images.get(chosen.image);
  const sharing = session.materials.filter((other) => other !== chosen && other.image === chosen.image).map(materialName);
  $('material-image').hidden = !image?.picture;
  paint($('material-image'), image?.picture);
  $('material-note').textContent = [
    !image && t('materials.needsWad'),
    image && sharing.length && t('materials.shared', { names: listOf(sharing) }),
    image?.uneven && t('materials.uneven'),
    isHidden(session.selected) && t('materials.hidden'),
  ].filter(Boolean).join(' ');
  $('material-load').hidden = !image;
  $('material-edit').hidden = $('material-save').hidden = !image?.picture;
  $('material-reset').hidden = !image?.edited;
}

/** Shows a changed texture on the model and in the list. */
function setImage(item) {
  viewer?.setTexture(item);
  session.images.set(item.id, skinImage(item));
  noteEdit(item.id, item.edited);
  updateRows();
  updateMaterial();
}

/** Keeps track of what differs from the opened skin; a game skin without any edit has nothing to save. */
function noteEdit(key, edited) {
  if (edited) session.edited.add(key);
  else session.edited.delete(key);
  markUnsaved(session.kind === 'mod' || session.edited.size > 0);
}

/** Loads an image into the selected material and returns the name of the material. */
async function loadMaterial(file) {
  const chosen = session.materials[session.selected];
  if (!session.images.has(chosen.image)) throw new Error(t('materials.cannotLoad'));
  const source = /\.(tex|dds)$/i.test(file.name) ? { file } : await readImage(file);
  setImage(await ask('replaceTexture', { texture: chosen.image, ...source }));
  return materialName(chosen);
}

async function resetMaterial() {
  setImage(await ask('resetTexture', { texture: session.materials[session.selected].image }));
}

/** Opens the editor with the texture of the selected material; the model follows every change. */
async function editMaterial() {
  const chosen = session.materials[session.selected];
  const id = chosen.image;
  let map;
  editor.open(materialName(chosen), await ask('textureImage', { texture: id, full: true }), {
    refresh: () => { if (map) map.needsUpdate = true; },
    preview: (live) => { map = viewer?.setTexture({ id, ...live }); },
    apply: async (result) => setImage(await ask('replaceTexture', { texture: id, ...result })),
    cancel: async () => { viewer?.setTexture(await ask('textureImage', { texture: id })); },
  });
}

const editor = createEditor({
  run,
  onToggle(open) {
    if (open) compare?.close(); // the editor uses the left half too
    $('details').hidden = open;
    $('choose').inert = $('skin-actions').inert = open; // no other skin while a texture is being edited
    document.querySelector('main').classList.toggle('editing', open);
    if (!viewer) return;
    viewer.clearHighlight();
    viewer.resize();
    if (open) viewer.frame();
  },
});

async function readImage(file) {
  let bitmap;
  try {
    // Without premultiplied alpha the color of transparent pixels survives.
    bitmap = await createImageBitmap(file, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
  } catch {
    throw new Error(t('materials.notImage', { file: file.name }));
  }
  const { width, height } = bitmap;
  if (width > 4096 || height > 4096) throw new Error(t('materials.tooLarge'));
  const image = pixelsOf(bitmap);
  bitmap.close();
  return image;
}

// ---- Effects and sounds ----

const effectsTab = createEffectsTab({ ask, run, viewer, session: () => session, readImage, changed: noteEdit, play: () => setPlaying(true) });
const soundsTab = createSoundsTab({ ask, run, session: () => session, deliver, changed: noteEdit });

// ---- PNG downloads ----

const workName = () => $('package').elements.Name.value.trim() || 'skin';

function deliver(blob, name) {
  download(blob, name);
  notify(t('common.downloaded', { file: name }));
}

async function downloadTexture() {
  const chosen = session.materials[session.selected];
  deliver(await ask('texturePng', { texture: chosen.image }), `${safeName(`${workName()} - ${materialName(chosen)}`)}.png`);
}

/** The current view of the model; both sides next to each other while comparing. */
async function downloadScreenshot() {
  if (!viewer) throw new Error(t('stage.noWebgl'));
  const old = compare.snapshot();
  const shots = old ? [old, { image: viewer.snapshot(), label: t('common.new') }] : [{ image: viewer.snapshot() }];
  const gap = old ? 4 : 0;
  const canvas = new OffscreenCanvas(
    shots.reduce((sum, { image }) => sum + image.width, gap), Math.max(...shots.map(({ image }) => image.height)));
  const context = canvas.getContext('2d');
  context.fillStyle = '#15181c';
  context.fillRect(0, 0, canvas.width, canvas.height);
  let x = 0;
  for (const { image, label: title } of shots) {
    context.drawImage(image, x, 0);
    if (title) {
      context.font = '600 30px "Segoe UI", system-ui, sans-serif';
      context.fillStyle = '#e9ebee';
      context.fillText(title, x + 32, 58, image.width - 64);
    }
    x += image.width;
    if (x < canvas.width) {
      context.fillStyle = '#2b2f36';
      context.fillRect(x, 0, gap, canvas.height);
      x += gap;
    }
  }
  deliver(await canvas.convertToBlob({ type: 'image/png' }),
    `${safeName(`${workName()} - ${t(old ? 'toolbar.comparisonFile' : 'toolbar.imageFile')}`)}.png`);
}

// ---- Package ----

function fillPackage({ name = '', author = '', version = '1.0.0', description = '', cover: image = null }) {
  const form = $('package').elements;
  form.Name.value = name;
  form.Author.value = author;
  form.Version.value = version;
  form.Description.value = description;
  showCover(image);
  renderNotices();
  renderHeader();
}

function showCover(image) {
  if (coverUrl) URL.revokeObjectURL(coverUrl);
  coverUrl = image ? URL.createObjectURL(image) : null;
  $('cover').hidden = !image;
  if (image) $('cover').src = coverUrl;
  else $('cover').removeAttribute('src');
}

async function setCover(image) {
  const bitmap = await createImageBitmap(image).catch(() => { throw new Error(t('pack.badCover')); });
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  canvas.getContext('2d').drawImage(bitmap, 0, 0);
  bitmap.close();
  cover = await canvas.convertToBlob({ type: 'image/png' }); // META/image.png is always a PNG
  showCover(cover);
  markUnsaved();
}

/** Builds the .fantome of the open skin. */
async function buildPackage() {
  const form = $('package').elements;
  const info = {};
  for (const name of ['Name', 'Author', 'Version', 'Description']) info[name] = form[name].value.trim();
  if (!info.Name) {
    selectDetail('package');
    form.Name.focus();
    throw new Error(t('top.nameNeeded'));
  }
  // Mod managers expect these fields to be filled in.
  info.Author ||= 'Unknown';
  info.Version ||= '1.0.0';
  const blob = await ask('exportFantome', { info, cover, champion: session.champion });
  return { name: info.Name, file: new File([blob], `${safeName(`${info.Name} ${info.Version}`)}.fantome`) };
}

async function exportSkin() {
  const { file } = await buildPackage();
  markUnsaved(false);
  deliver(file, file.name);
}

/** Saves the skin in the library. Only an entry this app saved before is replaced, never a mod the user added. */
async function saveToLibrary() {
  const { name, file } = await buildPackage();
  const current = library.find((item) => item.id === session.libraryId);
  const { id } = await addSkin(file, await ask('inspect', { file }), { made: true, replaces: current?.made ? current.id : null });
  session.libraryId = id;
  markUnsaved(false);
  await refreshLibrary();
  notify(t(current && !current.made ? 'top.savedCopy' : 'top.saved', { name }));
}

// ---- Events ----

function selectTab(name) {
  tab = name;
  for (const item of ['library', 'game']) {
    $(`tab-${item}`).setAttribute('aria-selected', item === name);
    $(item).hidden = item !== name;
  }
  renderSkins();
}

const DETAILS = ['textures', 'effects', 'sounds', 'package'];
let detail = DETAILS[0];
function selectDetail(name) {
  detail = name;
  for (const item of DETAILS) {
    $(`tab-${item}`).setAttribute('aria-selected', item === name);
    $(item).hidden = item !== name;
  }
  if (name !== 'effects') effectsTab.close();
  if (name !== 'sounds') soundsTab.stop();
}

/** Reads effects and sounds when their tab is shown. Also called after other work, so that a tab opened meanwhile is not left empty. */
function loadDetail() {
  const shown = { effects: effectsTab, sounds: soundsTab }[detail];
  if (session && shown && !shown.loaded) run(t(`${detail}.reading`), shown.load);
}

const onFiles = (id, text, work) => {
  $(id).onchange = () => {
    const files = [...$(id).files];
    $(id).value = '';
    if (files.length) run(t(text), () => work(files));
  };
};
const completeWithWad = async ([file]) => {
  const { champion } = await ask('openBase', { file, keepMod: true });
  session.hasBase = true;
  // The WAD's champion wins when the package names none, or spells it differently.
  const other = session.champion && session.champion.toLowerCase() !== champion.toLowerCase();
  session.champion = champion;
  await showSkins();
  if (other) showStatus(t('stage.wrongWad', { champion }), true);
};

$('tab-library').onclick = () => selectTab('library');
$('tab-game').onclick = () => selectTab('game');
for (const name of DETAILS) {
  $(`tab-${name}`).onclick = () => {
    selectDetail(name);
    loadDetail();
  };
}
$('search').oninput = $('champion-filter').onchange = renderLibrary;
onFiles('add-mod', 'common.openPackage', addFiles);
onFiles('open-wad', 'common.openWad', ([file]) => openGameWad(file));
onFiles('base-wad', 'common.openWad', completeWithWad);
onFiles('complete-wad', 'common.openWad', completeWithWad);
onFiles('versus-wad', 'common.openWad', completeWithWad);
onFiles('material-file', 'materials.loading', ([file]) => loadMaterial(file));
onFiles('cover-file', 'pack.readingCover', ([file]) => setCover(file));
$('close-skin').onclick = () => run(t('top.closing'), closeSkin);
$('save-skin').onclick = () => run(t('top.saving'), saveToLibrary);
$('export').onclick = () => run(t('top.exporting'), exportSkin);
$('material-edit').onclick = () => run(t('materials.opening'), editMaterial);
$('material-save').onclick = () => run(t('materials.preparing'), downloadTexture);
$('material-reset').onclick = () => run(t('materials.reverting'), resetMaterial);
$('screenshot').onclick = () => run(t('toolbar.preparingImage'), downloadScreenshot);
$('cover-capture').onclick = () => run(t('pack.capturing'), async () => { if (viewer) await setCover(await viewer.capture()); });
$('mod-champion').onchange = () => {
  session.champion = $('mod-champion').value;
  session.number = null;
  run(t('skins.reading'), showSkins);
};
$('clips').onchange = () => playClip().catch((error) => showStatus(t('toolbar.clipFailed', { error: error.message }), true));
$('play').onclick = () => setPlaying(!viewer?.playing);
$('stop').onclick = () => {
  viewer?.rewind();
  compare?.rewind();
  setPlaying(false);
};
$('speed').onchange = () => {
  if (viewer) viewer.speed = Number($('speed').value);
  compare?.syncPlayback();
};
$('reframe').onclick = () => {
  viewer?.frame();
  compare?.align();
};
$('compare').onclick = () => (compare.isOpen ? compare.close()
  : run(t('compare.opening'), () => compare.show(session, selectedClip())));
$('versus-source').onchange = () => run(t('compare.loading'), async () => {
  session.versus = $('versus-source').value;
  await compare.load(session);
  await playClip();
});
$('light-toggle').onclick = () => {
  $('light').hidden = !$('light').hidden;
  $('light-toggle').setAttribute('aria-expanded', !$('light').hidden);
};
$('light').oninput = () => {
  light.shaded = $('light-shaded').checked;
  light.brightness = Number($('light-brightness').value);
  light.angle = Number($('light-angle').value);
  applyLight();
};
$('light').onreset = (event) => {
  event.preventDefault();
  Object.assign(light, DEFAULT_LIGHT);
  applyLight();
};
$('package').onsubmit = (event) => event.preventDefault();
$('package').oninput = (event) => { if (event.target.type !== 'file') markUnsaved(); };

addEventListener('beforeunload', (event) => { if (session?.unsaved || editor.changed) event.preventDefault(); });

const main = document.querySelector('main');
/** A dropped WAD completes the open mod when the page is asking for one. */
const wantsWad = () => !$('need-model').hidden || (!$('versus-missing').hidden && !$('versus-wad-button').hidden);
addEventListener('dragover', (event) => { event.preventDefault(); main.classList.add('drop'); });
addEventListener('dragleave', (event) => { if (!event.relatedTarget) main.classList.remove('drop'); });
addEventListener('drop', (event) => {
  event.preventDefault();
  main.classList.remove('drop');
  if (repairDialog.isOpen) return;
  if (editor.isOpen) return showStatus(t('editor.finish'), true);
  const files = [...event.dataTransfer.files];
  const mods = files.filter((file) => /\.(fantome|modpkg|zip)$/i.test(file.name));
  const wad = files.find((file) => /\.wad(\.client)?$/i.test(file.name));
  const image = files.find((file) => /\.(png|jpe?g|webp|tex|dds)$/i.test(file.name));
  if (mods.length) run(t('common.openPackage'), () => addFiles(mods));
  else if (wad) run(t('common.openWad'), () => (wantsWad() ? completeWithWad([wad]) : openGameWad(wad)));
  else if (image && session?.materials?.length) {
    run(t('materials.loading'), async () => {
      const name = await loadMaterial(image);
      selectDetail('textures');
      notify(t('materials.loaded', { file: image.name, name }));
    });
  } else if (files.length) showStatus(t(image ? 'drop.needSkin' : 'drop.unsupported'), true);
});

// ---- Language ----

/** Renders every text that is not marked in the HTML. */
function renderTexts() {
  const [before, after] = t('game.hint').split('{file}');
  $('game-hint').replaceChildren(before, element('b', { textContent: '.wad.client' }), after);
  renderSpeeds();
  setPlaying(viewer?.playing ?? false);
  applyLight();
  renderFilter();
  renderLibrary();
  renderHeader();
  if (!session) return;
  renderSkins();
  renderNotices();
  $('clips').options[0].text = t('common.noAnimation');
  compare?.relabel();
  effectsTab.relabel();
  soundsTab.relabel();
  if (!session.materials) return;
  renderMaterials();
  selectMaterial(session.selected);
  renderParts();
}

$('language').replaceChildren(...LANGUAGES.map(([code, name]) => new Option(name, code)));
$('language').value = getLanguage();
$('language').onchange = () => setLanguage($('language').value);
onLanguageChange((language) => {
  ask('setLanguage', { language });
  showStatus('');
  renderTexts();
});

renderTexts();
run(t('library.opening'), refreshLibrary);
