// The "Effects" tab: the effects of the open skin, a preview on the stage, recoloring and replacing textures.
import { Effect } from './particles.js';
import { $, element, icon, label } from './dom.js';
import { t, percent } from './i18n.js';
import { tint } from './paint.js';

const LEVELS = ['hue', 'saturation', 'brightness'];
const NEUTRAL = { hue: 0, saturation: 0, brightness: 0 };
const isNeutral = (levels) => LEVELS.every((name) => !levels[name]);

/**
 * @param host.ask calls the worker @param host.run shows progress and errors @param host.viewer @param host.session() the open skin
 * @param host.readImage(file) pixels of an image file @param host.changed(key, edited) is told about every edit
 * @param host.play() makes sure the stage is not paused
 */
export function createEffectsTab({ ask, run, viewer, session, readImage, changed, play }) {
  const box = $('effect'); // the editing area, which is moved into the selected row
  let effects = null; // null: not read yet
  let selected = null; // { ...effect, sharedBy, list, skipped }

  const nameOf = (effect) => {
    const { champion } = session();
    const short = effect.name.toLowerCase().startsWith(`${champion.toLowerCase()}_`) ? effect.name.slice(champion.length + 1) : effect.name;
    return short.replaceAll('_', ' ');
  };

  function clear() {
    effects = null;
    stop();
    $('effects-section').append(box);
    $('effect-list').replaceChildren();
    $('effects-search').value = '';
    $('effects-empty').textContent = '';
  }

  function stop() {
    selected = null;
    box.hidden = true;
    viewer?.setEffect(null);
    setModel(true);
  }

  function setModel(visible) {
    $('effect-model').checked = visible;
    viewer?.showModel(visible);
  }

  /** Reads the effects of the open skin. */
  async function load() {
    effects = []; // also stays so after an error
    const { champion, number } = session();
    effects = await ask('listEffects', { champion, number });
    render();
  }

  function render() {
    if (!effects) return;
    $('effects-section').append(box); // keep it while the rows are replaced
    const words = $('effects-search').value.trim().toLowerCase().split(/\s+/);
    const shown = effects.filter((effect) => words.every((word) => nameOf(effect).toLowerCase().includes(word)));
    $('effect-list').replaceChildren(...shown.map(rowOf));
    $('effects-empty').textContent = effects.length ? (shown.length ? '' : t('effects.noMatch')) : t('effects.none');
    showReset();
    placeBox();
  }

  const showReset = () => { $('effects-reset').hidden = !effects.some((effect) => effect.edited); };

  function rowOf(effect) {
    const colors = element('span', { className: 'colors' }, ...effect.colors.map((color) => {
      const dot = element('i');
      dot.style.background = color;
      return dot;
    }));
    const state = [t('effects.layers', { count: effect.count }), effect.edited && t('common.edited')].filter(Boolean).join(', ');
    const words = element('span', { className: 'words' },
      element('span', { textContent: nameOf(effect), title: effect.name }), element('small', { textContent: state }));
    const row = element('li', {}, element('button', {
      type: 'button', className: 'open', onclick: () => (selected?.id === effect.id ? close() : run(t('effects.loading'), () => select(effect.id))),
    }, colors, words));
    row.dataset.effect = effect.id;
    row.firstChild.setAttribute('aria-expanded', selected?.id === effect.id);
    return row;
  }

  function placeBox() {
    for (const row of $('effect-list').children) {
      const active = row.dataset.effect === selected?.id;
      row.classList.toggle('active', active);
      row.firstChild.setAttribute('aria-expanded', active);
      if (active) row.append(box);
    }
    box.hidden = !box.closest('#effect-list');
  }

  function close() {
    stop();
    placeBox();
  }

  async function select(effect) {
    const { emitters, textures, meshes, ...info } = await ask('loadEffect', { effect });
    const preview = viewer && new Effect({ emitters, textures, meshes });
    selected = { ...info, skipped: preview?.skipped ?? 0 };
    viewer?.setEffect(preview);
    preview?.tint(info.levels);
    play();
    showLevels(info.levels);
    renderBox();
    placeBox();
  }

  function renderBox() {
    if (!selected) return;
    const others = selected.sharedBy - 1;
    $('effect-note').textContent = [
      others > 0 && t('effects.shared', { count: others }), selected.skipped && t('effects.skipped', { count: selected.skipped }),
    ].filter(Boolean).join(' ');
    $('effect-textures').replaceChildren(...selected.list.map((item) => {
      const canvas = element('canvas', { width: item.width, height: item.height });
      const input = element('input', { type: 'file', accept: '.png,.jpg,.jpeg,.webp,.tex,.dds' });
      input.onchange = () => { if (input.files[0]) run(t('materials.loading'), () => replace(item, input.files[0])); };
      const load = element('label', { className: 'button' }, canvas, input);
      load.title = t('effects.replace');
      input.setAttribute('aria-label', t('effects.replace'));
      const tile = element('li', {}, load);
      if (item.replaced) {
        const undo = element('button', { type: 'button', className: 'quiet', onclick: () => run(t('materials.reverting'), () => replace(item, null)) }, icon('undo'));
        label(undo, t('materials.reset'));
        tile.append(undo);
      }
      return tile;
    }));
    $('effect-reset').hidden = !selected.edited;
    paintTextures();
  }

  /** Shows the images with the chosen colors. */
  function paintTextures() {
    [...$('effect-textures').querySelectorAll('canvas')].forEach((canvas, index) => {
      const { pixels, width, height } = selected.list[index];
      const image = new ImageData(width, height);
      image.data.set(pixels);
      tint(image.data, image.data, levels()); // leaves alpha alone
      canvas.getContext('2d').putImageData(image, 0, 0);
    });
  }

  const levels = () => Object.fromEntries(LEVELS.map((name) => [name, Number($(`effect-${name}`).value)]));

  function showLevels(values) {
    for (const name of LEVELS) $(`effect-${name}`).value = values[name];
    showNumbers();
  }

  function showNumbers() {
    const { hue, saturation, brightness } = levels();
    $('effect-hue-text').textContent = `${hue}°`;
    $('effect-saturation-text').textContent = percent(saturation);
    $('effect-brightness-text').textContent = percent(brightness);
    $('effect-all').disabled = isNeutral(levels());
  }

  /** Takes over what the worker says about the changed effects. */
  function update(changes) {
    for (const change of changes) {
      effects[effects.findIndex(({ id }) => id === change.id)] = change;
      if (selected?.id === change.id) Object.assign(selected, change);
      changed(`effect:${change.id}`, change.edited);
      // Only the text of the row is replaced, so the list keeps its place and the sliders keep the focus.
      const row = [...$('effect-list').children].find((item) => item.dataset.effect === change.id);
      row?.firstChild.replaceWith(rowOf(change).firstChild);
    }
    showReset();
    if (selected) $('effect-reset').hidden = !selected.edited;
  }

  async function replace(item, file) {
    const effect = selected.id;
    const source = !file ? { remove: true } : /\.(tex|dds)$/i.test(file.name) ? { file } : await readImage(file);
    update(await ask('replaceEffectTexture', { effect, texture: item.id, ...source }));
    await select(effect);
  }

  // The worker handles one request after the other, so an older answer can never overwrite a newer one.
  async function recolor() {
    const effect = selected.id;
    const chosen = levels();
    const open = effects;
    const changes = await ask('recolorEffects', { effects: [effect], levels: chosen });
    if (open === effects) update(changes);
  }

  function reset(which) {
    return run(t('materials.reverting'), async () => {
      update(await ask('resetEffects', { effects: which }));
      if (selected && which.includes(selected.id)) await select(selected.id);
    });
  }

  for (const name of LEVELS) {
    $(`effect-${name}`).oninput = () => {
      showNumbers();
      paintTextures();
      viewer?.effect?.tint(levels());
    };
    $(`effect-${name}`).onchange = () => recolor().catch((error) => run('', () => { throw error; }));
  }
  $('effects-search').oninput = render;
  $('effect-replay').onclick = () => viewer?.effect?.restart();
  $('effect-model').onchange = () => setModel($('effect-model').checked);
  $('effect-reset').onclick = () => reset([selected.id]);
  $('effects-reset').onclick = () => reset(effects.filter((effect) => effect.edited).map(({ id }) => id));
  $('effect-all').onclick = () => run(t('effects.recoloringAll'), async () => {
    update(await ask('recolorEffects', { effects: effects.map(({ id }) => id), levels: levels() }));
  });

  return { get loaded() { return Boolean(effects); }, load, clear, close, relabel() { render(); renderBox(); if (selected) showNumbers(); } };
}
