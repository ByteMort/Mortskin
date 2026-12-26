// Sounds of a skin: its events, the audio they play and replacing it. Runs in the worker.
//
// A skin names its sound events in "bank units". Each unit has an event bank (what plays when) and media, which sit in a second
// bank or, for longer audio, in a package (.wpk). Voice lines live in a WAD of their own, one per language.
import { hashPath, soundEvents, soundMedia, soundAudio, soundWem, replaceSound, usePcm } from './core.js';
import { fnv, fnv1 } from './hashes.js';
import { t } from './i18n.js';

const FIELD = Object.fromEntries(['skinAudioProperties', 'bankUnits', 'bankPath', 'events', 'voiceOver', 'name'].map((name) => [name, fnv(name)]));
const PREFETCH = 1; // the start is in the bank, the whole sound in the package

/** Events that the skin does not name come last. */
const byName = (a, b) => !a.name - !b.name || (a.name ?? '').localeCompare(b.name ?? '', 'en', { numeric: true });

/** @param host.skinRecord(champion, number) the SkinCharacterDataProperties of a skin; see effects.js for the rest */
export function createSounds({ session, read, readOriginal, skinRecord, homeOf }) {
  function unitOf(record) {
    const paths = (record[FIELD.bankPath] ?? []).filter((path) => typeof path === 'string');
    const events = paths.find((path) => /_events\.bnk$/i.test(path));
    return events && {
      id: events.toLowerCase(), name: events.split('/').pop().replace(/_events\.bnk$/i, ''),
      voice: record[FIELD.voiceOver] === true || /\/vo\//i.test(events),
      events: hashPath(events), media: paths.filter((path) => path !== events).map(hashPath),
      names: new Map((record[FIELD.events] ?? []).filter((name) => typeof name === 'string').map((name) => [fnv1(name), name])),
    };
  }

  function open(unit) {
    const { units } = session().sounds;
    const data = readOriginal(unit.events);
    if (!data) return null;
    const media = new Map(); // media id -> { size, rate, channels }
    for (const hash of unit.media) {
      const container = readOriginal(hash);
      if (!container) continue;
      for (const item of soundMedia(container).media) {
        // A package holds the whole sound, a bank may only hold its start.
        if (!media.has(item.id) || media.get(item.id).size < item.size) media.set(item.id, item);
      }
    }
    const events = soundEvents(data).events.map((event) => ({
      id: event.id, name: unit.names.get(event.id) ?? null,
      sources: event.sources.filter((source) => media.has(source.id)),
    })).filter((event) => event.sources.length);
    const opened = { ...unit, media, containers: unit.media.filter((hash) => readOriginal(hash)), events: events.sort(byName), bank: unit.events };
    units.set(unit.id, opened);
    return opened;
  }

  function describe(unit) {
    const { edits } = session().sounds;
    return {
      id: unit.id, name: unit.name, voice: unit.voice, missing: false,
      events: unit.events.map((event) => ({
        id: event.id, name: event.name,
        sources: event.sources.map(({ id }) => ({ id, replacedBy: edits.get(`${unit.id}|${id}`)?.name ?? null })),
      })),
    };
  }

  /** Writes the media and the event bank of a unit again, starting from the original files. */
  function rebuild(unit) {
    const { edits, homes, sounds } = session();
    const changes = [...sounds.edits.values()].filter((edit) => edit.unit === unit.id);
    const streams = new Map(unit.events.flatMap((event) => event.sources.map((source) => [source.id, source.stream])));
    const sizes = {};
    const save = (hash, data) => {
      if (!data) return edits.delete(hash);
      edits.set(hash, data);
      const home = homeOf(hash);
      if (home) homes.set(hash, home);
    };
    for (const hash of unit.containers) {
      let data = null;
      for (const { source, wem } of changes) {
        const before = data ?? readOriginal(hash);
        const inBank = String.fromCharCode(...before.subarray(0, 4)) === 'BKHD';
        const item = soundMedia(before).media.find(({ id }) => id === source);
        if (!item) continue;
        const prefix = inBank && streams.get(source) === PREFETCH;
        if (inBank) sizes[source] = prefix ? Math.min(item.size, wem.length) : wem.length;
        else sizes[source] ??= wem.length;
        data = replaceSound(before, source, wem, prefix);
      }
      save(hash, data);
    }
    save(unit.bank, changes.length ? usePcm(readOriginal(unit.bank), sizes) : null);
  }

  const unitById = (key) => session().sounds.units.get(key);

  return {
    list({ champion, number }) {
      const record = number === null ? null : skinRecord(champion, number);
      const units = (record?.[FIELD.skinAudioProperties]?.[FIELD.bankUnits] ?? []).map(unitOf).filter(Boolean);
      return units.map((unit) => {
        const opened = unitById(unit.id) ?? open(unit);
        return opened ? describe(opened) : { id: unit.id, name: unit.name, voice: unit.voice, missing: true, events: [] };
      });
    },

    /** One sound in a format the browser can decode, with what a replacement has to match. */
    audio({ unit: key, source }) {
      const unit = unitById(key);
      let best = null;
      for (const hash of unit.containers) {
        const data = read(hash);
        const item = soundMedia(data).media.find(({ id }) => id === source);
        if (item && (!best || item.size > best.item.size)) best = { data, item };
      }
      const { rate, channels } = unit.media.get(source);
      return { bytes: soundAudio(best.data, source), rate, channels };
    },

    /** `samples`: interleaved 16-bit audio. */
    replace({ unit: key, source, samples, channels, rate, name }) {
      const unit = unitById(key);
      const { edits } = session().sounds;
      const entry = `${key}|${source}`;
      const previous = edits.get(entry);
      edits.set(entry, { unit: key, source, name, wem: soundWem(new Uint8Array(samples.buffer), channels, rate) });
      try {
        rebuild(unit);
      } catch (error) {
        if (previous) edits.set(entry, previous);
        else edits.delete(entry);
        rebuild(unit);
        throw new Error(t('sounds.failed', { error: error.message }));
      }
      return describe(unit);
    },

    reset({ unit: key, source }) {
      const unit = unitById(key);
      session().sounds.edits.delete(`${key}|${source}`);
      rebuild(unit);
      return describe(unit);
    },
  };
}

/** State of the sound edits in a session. */
export const newSounds = () => ({ units: new Map(), edits: new Map() });
