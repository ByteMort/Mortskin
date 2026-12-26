// The "Sounds" tab: the sound events of the open skin, listening to them and replacing them with the user's own audio.
import { $, element, icon, label } from './dom.js';
import { t, listOf } from './i18n.js';

const LONGEST = 60; // seconds; replacements are stored uncompressed

/**
 * @param host.ask calls the worker @param host.run shows progress and errors @param host.session() the open skin
 * @param host.deliver(blob, name) hands a file to the user @param host.changed(key, edited) is told about every edit
 */
export function createSoundsTab({ ask, run, session, deliver, changed }) {
  let units = null; // null: not read yet
  let context = null;
  let playing = null;
  const opened = new Set(); // events whose sounds are shown

  const nameOf = (event) => (!event.name ? t('sounds.unnamed', { id: event.id.toString(16) }) : event.name.replace(/^Play_(sfx|vo)_/i, '').replace(new RegExp(`^${session().champion}_(${session().champion})?`, 'i'), '').replaceAll('_', ' ')
    || event.name);

  function clear() {
    stop();
    units = null;
    opened.clear();
    $('sound-units').replaceChildren();
    $('sounds-search').value = '';
    $('voice').hidden = true;
  }

  /** Reads the sounds of the open skin. */
  async function load() {
    units = []; // also stays so after an error
    const { champion, number } = session();
    units = await ask('listSounds', { champion, number });
    render();
  }

  async function addVoice(file) {
    const { champion } = await ask('openVoice', { file });
    await load();
    if (units.some((unit) => unit.voice && unit.missing)) throw new Error(t('sounds.wrongVoice', { champion }));
  }

  function render() {
    if (!units) return;
    const words = $('sounds-search').value.trim().toLowerCase().split(/\s+/);
    const place = $('sounds').scrollTop;
    const matches = (event) => words.every((word) => nameOf(event).toLowerCase().includes(word));
    $('sound-units').replaceChildren(...units.filter((unit) => !unit.missing).flatMap((unit) => {
      const shown = unit.events.filter(matches);
      if (!shown.length) return [];
      return [element('section', {},
        element('h3', { textContent: t(unit.voice ? 'sounds.voice' : 'sounds.effects'), title: unit.name }),
        element('ul', { className: 'list' }, ...shown.map((event) => rowOf(unit, event))))];
    }));
    $('sounds').scrollTop = place;
    const present = units.some((unit) => !unit.missing);
    $('sounds-empty').textContent = present ? ($('sound-units').children.length ? '' : t('sounds.noMatch'))
      : t(units.some((unit) => !unit.voice) || !session().hasBase ? 'sounds.needsWad' : 'sounds.none');
    $('voice').hidden = !units.some((unit) => unit.voice && unit.missing);
    $('voice-text').textContent = t('sounds.voiceHint', { file: `${session().champion}.<${t('sounds.code')}>.wad.client` });
  }

  function rowOf(unit, event) {
    const key = `${unit.id}|${event.id}`;
    const edited = event.sources.some((source) => source.replacedBy);
    const state = [t('sounds.variants', { count: event.sources.length }), edited && t('common.edited')].filter(Boolean).join(', ');
    const words = element('span', { className: 'words' },
      element('span', { textContent: nameOf(event), title: event.name ?? '' }), element('small', { textContent: state }));
    const play = element('button', { type: 'button', className: 'square', onclick: () => {
      const source = event.sources[Math.floor(Math.random() * event.sources.length)]; // the game picks one at random too
      listen(unit, source);
    } }, icon('play'));
    label(play, t('sounds.play'));
    const open = element('button', { type: 'button', className: 'open', onclick: () => {
      if (!opened.delete(key)) opened.add(key);
      render();
    } }, words);
    open.setAttribute('aria-expanded', opened.has(key));
    const row = element('li', {}, open, element('div', { className: 'row-actions' }, play));
    if (opened.has(key)) row.append(element('ul', { className: 'variants' }, ...event.sources.map((source, index) => variantOf(unit, event, source, index))));
    row.classList.toggle('active', opened.has(key));
    return row;
  }

  function variantOf(unit, event, source, index) {
    const action = (name, text, onclick) => {
      const button = element('button', { type: 'button', onclick }, icon(name));
      label(button, t(text));
      return button;
    };
    const input = element('input', { type: 'file', accept: 'audio/*,.wav,.mp3,.ogg,.flac,.m4a' });
    input.onchange = () => { if (input.files[0]) run(t('sounds.replacing'), () => replace(unit, source, input.files[0])); };
    input.setAttribute('aria-label', t('sounds.replace'));
    const load = element('label', { className: 'button' }, icon('upload'), input);
    load.title = t('sounds.replace');
    const others = unit.events.filter((other) => other !== event && other.sources.some(({ id }) => id === source.id)).map(nameOf);
    const words = element('span', { className: 'words' },
      element('span', { textContent: source.replacedBy ?? t('sounds.variant', { number: index + 1 }) }));
    if (others.length) {
      const text = t('sounds.shared', { names: listOf(others) });
      words.append(element('small', { textContent: text, title: text }));
    }
    const buttons = [
      action('play', 'sounds.play', () => listen(unit, source)), load,
      action('download', 'sounds.download', () => run(t('sounds.preparing'), () => save(unit, event, source, index))),
    ];
    if (source.replacedBy) buttons.push(action('undo', 'sounds.reset', () => run(t('materials.reverting'), () => reset(unit, source))));
    const row = element('li', {}, words, element('div', { className: 'row-actions' }, ...buttons));
    row.classList.toggle('edited', Boolean(source.replacedBy));
    return row;
  }

  function stop() {
    playing?.stop();
    playing = null;
  }

  const listen = (unit, source) => run(t('sounds.opening'), async () => {
    stop();
    context ??= new AudioContext();
    await context.resume();
    const { bytes } = await ask('loadSound', { unit: unit.id, source: source.id });
    playing = context.createBufferSource();
    playing.buffer = await context.decodeAudioData(bytes.buffer);
    playing.connect(context.destination);
    playing.start();
  });

  async function save(unit, event, source, index) {
    const { bytes } = await ask('loadSound', { unit: unit.id, source: source.id });
    const type = bytes[0] === 0x4f ? 'ogg' : 'wav'; // "OggS" or "RIFF"
    deliver(new Blob([bytes], { type: `audio/${type}` }), `${event.name ?? event.id.toString(16)}_${index + 1}.${type}`);
  }

  /** Decodes an audio file and converts it to the rate and channels of the sound it replaces. */
  async function convert(file, { rate, channels }) {
    let audio;
    try {
      audio = await new OfflineAudioContext(1, 1, rate).decodeAudioData(await file.arrayBuffer());
    } catch {
      throw new Error(t('sounds.notAudio', { file: file.name }));
    }
    if (audio.duration > LONGEST) throw new Error(t('sounds.tooLong', { count: LONGEST }));
    const offline = new OfflineAudioContext(channels, Math.max(1, Math.ceil(audio.duration * rate)), rate);
    const source = offline.createBufferSource();
    source.buffer = audio;
    source.connect(offline.destination);
    source.start();
    const mixed = await offline.startRendering();
    const samples = new Int16Array(mixed.length * channels);
    for (let channel = 0; channel < channels; channel++) {
      mixed.getChannelData(channel).forEach((value, at) => {
        samples[at * channels + channel] = Math.round(Math.max(-1, Math.min(1, value)) * 32767);
      });
    }
    return samples;
  }

  function update(unit, source, edited) {
    units = units.map((item) => (item.id === unit.id ? unit : item));
    changed(`sound:${unit.id}|${source.id}`, edited);
    render();
  }

  async function replace(unit, source, file) {
    const { rate, channels } = await ask('loadSound', { unit: unit.id, source: source.id });
    const samples = await convert(file, { rate, channels });
    update(await ask('replaceSound', { unit: unit.id, source: source.id, samples, rate, channels, name: file.name }), source, true);
  }

  async function reset(unit, source) {
    update(await ask('resetSound', { unit: unit.id, source: source.id }), source, false);
  }

  $('sounds-search').oninput = render;
  $('sounds-stop').onclick = stop;
  $('voice-wad').onchange = () => {
    const [file] = $('voice-wad').files;
    if (file) run(t('common.openWad'), () => addVoice(file));
    $('voice-wad').value = '';
  };

  return { get loaded() { return Boolean(units); }, load, clear, stop, relabel: render };
}
