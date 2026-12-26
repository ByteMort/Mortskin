// Side-by-side comparison: the original on the left, the main view on the right. Camera, animation, light and parts are shared.
import { $ } from './dom.js';
import { Viewer, linkCameras } from './viewer.js';
import { t, say } from './i18n.js';

const SOURCES = { mod: ['game', 'mod'], game: ['game'] };
const isIdle = ({ name }) => /^idle(?!_?in)/i.test(name);

export function createCompare({ ask, viewer }) {
  let original = null; // the second view, created when it is first opened
  let link = null;
  let open = false;
  let clips = [];
  let light = null;

  function layout(on) {
    open = on;
    $('versus-view').hidden = $('versus-bar').hidden = $('versus-new').hidden = !on;
    if (!on) $('versus-missing').hidden = true;
    $('compare').setAttribute('aria-pressed', on);
    document.querySelector('main').classList.toggle('comparing', on);
    viewer.resize();
  }

  function explain(text, needsWad = false) {
    $('versus-missing').hidden = !text;
    $('versus-text').textContent = text;
    $('versus-wad-button').hidden = !needsWad;
  }

  /** Fills the left side with the original state of the skin in the main view. */
  async function load(session) {
    if (!open) return;
    const options = SOURCES[session.kind];
    session.versus ??= session.kind === 'mod' && !session.hasBase && session.edited.size ? 'mod' : options[0];
    $('versus-source').replaceChildren(...options.map((value) => new Option(t(`compare.${value}`), value)));
    $('versus-source').value = session.versus;
    $('versus-source').disabled = options.length < 2;
    original.clear();
    clips = [];
    explain('');
    $('versus-note').textContent = '';
    const { champion, number, versus: source } = session;
    const skin = await ask('originalSkin', { champion, number, source });
    if (skin.needsWad) return explain(t('compare.needsWad', { champion: champion || t('stage.champion') }), true);
    if (skin.missingModel) return explain(t('compare.noModel'));
    original.show(skin);
    $('versus-note').textContent = source === 'mod' ? say(skin.warning) : '';
    ({ clips } = skin);
    syncParts();
    link.align(viewer);
  }

  /** Parts with the same name are shown or hidden on both sides. */
  function syncParts() {
    if (!open) return;
    const shown = new Map(viewer.parts.map((part) => [part.userData.label, part.visible]));
    for (const part of original.parts) part.visible = shown.get(part.userData.label) ?? part.visible;
  }

  /** Prepares the matching animation for the left side; the returned function starts it. */
  async function prepareClip(selected, session) {
    if (!open || !original.parts.length) return () => {};
    const same = selected && (clips.find(({ id }) => id === selected.id)
      ?? clips.find(({ name }) => name.toLowerCase() === selected.name.toLowerCase()));
    const match = same ?? (selected ? clips.find(isIdle) : null);
    const animation = match ? await ask('originalClip', { clip: match.id, source: session.versus }).catch(() => null) : null;
    return () => {
      original.play(animation);
      if (selected && !same) $('versus-note').textContent = t(match ? 'compare.idle' : 'compare.noClip');
      else $('versus-note').textContent = '';
    };
  }

  function syncPlayback() {
    if (!open) return;
    original.playing = viewer.playing;
    original.speed = viewer.speed;
  }

  return {
    get isOpen() { return open; },
    load,
    prepareClip,
    syncParts,
    syncPlayback,
    async show(session, selected) {
      original ??= new Viewer($('versus-view'));
      link ??= linkCameras(viewer, original);
      original.paused = false;
      layout(true);
      original.resize();
      if (light) original.setLight(light);
      viewer.frame();
      try {
        await load(session);
        (await prepareClip(selected, session))();
        original.seek(viewer.time);
        syncPlayback();
      } catch (error) {
        this.close();
        throw error;
      }
    },
    close() {
      if (!open) return;
      original.clear();
      original.paused = true;
      layout(false);
    },
    rewind() { if (open) original.rewind(); },
    /** Shows the names of the sources in the current language. */
    relabel() { for (const option of $('versus-source').options) option.text = t(`compare.${option.value}`); },
    align() { if (open) link.align(viewer); },
    /** The left view and its name while the comparison is open. */
    snapshot() {
      return open && original.parts.length ? { image: original.snapshot(), label: $('versus-source').selectedOptions[0].text } : null;
    },
    setLight(settings) {
      light = settings;
      original?.setLight(settings);
    },
  };
}
