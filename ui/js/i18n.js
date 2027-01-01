/**
 * Lightweight client i18n loader supporting English ("en") and Indonesian ("id").
 */

const dictionaries = new Map();
let activeLang = 'en';

export const SUPPORTED_LANGUAGES = ['en', 'id'];

export async function loadLanguage(lang) {
  const target = SUPPORTED_LANGUAGES.includes(lang) ? lang : 'en';
  if (!dictionaries.has(target)) {
    const res = await fetch(`/i18n/${target}.json`, { cache: 'no-cache' });
    if (!res.ok) {
      throw new Error(`Failed to load language dictionary "${target}".`);
    }
    const data = await res.json();
    dictionaries.set(target, data);
  }
  activeLang = target;
  document.documentElement.lang = target;
  return target;
}

export function getLanguage() {
  return activeLang;
}

/**
 * Translate a dictionary key using active language with English fallback.
 * @param {string} key
 * @returns {string}
 */
export function t(key) {
  const current = dictionaries.get(activeLang);
  if (current && Object.prototype.hasOwnProperty.call(current, key)) {
    return current[key];
  }
  const fallback = dictionaries.get('en');
  if (fallback && Object.prototype.hasOwnProperty.call(fallback, key)) {
    return fallback[key];
  }
  return key;
}
