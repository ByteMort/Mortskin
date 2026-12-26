export const $ = (id) => document.getElementById(id);

/** Creates an element. Text is always inserted as text, so nothing from a mod is ever interpreted as HTML. */
export function element(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

/** An icon from the symbols in index.html. */
export function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.classList.add('icon');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
}

/** Gives a button that only shows an icon its name and tooltip. */
export function label(node, text) {
  node.title = text;
  node.setAttribute('aria-label', text);
}

export function download(blob, name) {
  const url = URL.createObjectURL(blob);
  element('a', { href: url, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

export const safeName = (name) => name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim();
