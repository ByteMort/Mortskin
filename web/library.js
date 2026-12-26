// The mod library (.fantome and .modpkg). The files themselves are stored in IndexedDB as Blobs.
import { t, getLanguage } from './i18n.js';

const wait = (request) => new Promise((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

let database;
function open() {
  database ??= new Promise((resolve, reject) => {
    const request = indexedDB.open('skin-library', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('skins', { keyPath: 'id' });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  return database;
}

const store = async (mode) => (await open()).transaction('skins', mode).objectStore('skins');

export async function listSkins() {
  const skins = await wait((await store('readonly')).getAll());
  return skins.sort((a, b) => b.addedAt - a.addedAt);
}

/**
 * Adds a file. The same file is never added twice because its id is the SHA-256 of its contents.
 * `made` marks a skin saved by this app; such an entry may be replaced later through `replaces`, a downloaded mod never is.
 */
export async function addSkin(file, summary, { made = false, replaces = null } = {}) {
  const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
  const id = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  if (await wait((await store('readonly')).getKey(id))) return { id, added: false };
  const { name, author, version, description, champions, cover, format, damaged } = summary;
  const skin = {
    id, name, author, version, description, champions, cover, format, damaged,
    fileName: file.name, file: new Blob([file]), size: file.size, addedAt: Date.now(), made,
  };
  const transaction = (await open()).transaction('skins', 'readwrite');
  transaction.objectStore('skins').add(skin);
  if (replaces) transaction.objectStore('skins').delete(replaces);
  await new Promise((resolve, reject) => {
    transaction.oncomplete = resolve;
    transaction.onabort = transaction.onerror = () => reject(
      transaction.error?.name === 'QuotaExceededError' ? new Error(t('library.full')) : transaction.error,
    );
  });
  return { id, added: true };
}

export const deleteSkin = async (id) => wait((await store('readwrite')).delete(id));

export function filterSkins(skins, { query, champion }) {
  const words = query.toLocaleLowerCase(getLanguage()).split(/\s+/).filter(Boolean);
  return skins.filter((skin) => {
    if (champion && !skin.champions.includes(champion)) return false;
    const text = [skin.name, skin.author, skin.description, ...skin.champions].join(' ').toLocaleLowerCase(getLanguage());
    return words.every((word) => text.includes(word));
  });
}
