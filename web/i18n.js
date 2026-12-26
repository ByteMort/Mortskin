// Translations. The worker imports this module too, so nothing here may assume that a document exists.
import en from './locales/en.js';
import tr from './locales/tr.js';
import ru from './locales/ru.js';

const LOCALES = { tr, en, ru };
const STORAGE_KEY = 'language';
export const LANGUAGES = [['tr', 'Türkçe'], ['en', 'English'], ['ru', 'Русский']];

let language = 'en';
let plurals = new Intl.PluralRules(language);
const listeners = [];

const lookup = (locale, key) => key.split('.').reduce((node, part) => node?.[part], locale);

/**
 * Returns the text of `key`. `{name}` is replaced by `params.name`; an entry that is an object holds plural forms
 * and is chosen by `params.count`.
 */
export function t(key, params = {}) {
  let text = lookup(LOCALES[language], key) ?? lookup(en, key);
  if (text && typeof text === 'object') text = text[plurals.select(params.count)] ?? text.other;
  if (typeof text !== 'string') return key;
  return text.replace(/\{(\w+)\}/g, (all, name) => (name in params ? String(params[name]) : all));
}

/** A translatable text that can cross the worker boundary and be shown in whatever language is active later. */
export const message = (key, params) => ({ key, params });
export const say = (item) => (item?.key ? t(item.key, item.params) : item ?? '');

export const percent = (value) => new Intl.NumberFormat(language, { style: 'percent' }).format(value / 100);
export const number = (value) => new Intl.NumberFormat(language).format(value);
/** Joins names the way the language does: "a, b and c" or "a, b or c". */
export const listOf = (items, type = 'conjunction') => new Intl.ListFormat(language, { type }).format(items);

export const getLanguage = () => language;
export const onLanguageChange = (listener) => listeners.push(listener);

/** Changes the active language without storing it. */
export function useLanguage(next) {
  if (!LOCALES[next]) return;
  language = next;
  plurals = new Intl.PluralRules(next);
}

/** The stored choice, otherwise the closest match for the browser's languages. */
export function initialLanguage() {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (LOCALES[stored]) return stored;
  } catch { /* storage is blocked; fall through to the browser's languages */ }
  for (const tag of navigator.languages ?? []) {
    const code = tag.slice(0, 2).toLowerCase();
    if (LOCALES[code]) return code;
    if (code === 'az') return 'tr';
  }
  return 'en';
}

/** Fills every element that names a key: `data-i18n` for its text, `data-i18n-<attribute>` for an attribute. */
export function translatePage(root = document) {
  document.documentElement.lang = language;
  document.title = t('app.name');
  for (const node of root.querySelectorAll('[data-i18n]')) node.textContent = t(node.dataset.i18n);
  for (const [name, attribute] of [['i18nTitle', 'title'], ['i18nLabel', 'aria-label'], ['i18nPlaceholder', 'placeholder'], ['i18nAlt', 'alt']]) {
    const selector = `[data-${name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}]`;
    for (const node of root.querySelectorAll(selector)) node.setAttribute(attribute, t(node.dataset[name]));
  }
}

/** Switches the page to `next`, remembers the choice and lets the views render again. */
export function setLanguage(next) {
  useLanguage(next);
  try {
    localStorage.setItem(STORAGE_KEY, language);
  } catch { /* the choice lasts until the page is closed */ }
  translatePage();
  listeners.forEach((listener) => listener(language));
}
