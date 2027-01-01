/**
 * Safe DOM helper utilities.
 * Uses textContent exclusively for dynamic strings to prevent XSS injection
 * from future narrative, character, or AI-generated content.
 */

const SVG_NS = 'http://www.w3.org/2000/svg';

/**
 * Create an element with optional attributes, dataset, event listeners, and children.
 * String children are always attached as text nodes (never parsed as HTML).
 * @param {string} tag
 * @param {Record<string, any>} [props]
 * @param {Array<Node | string | null | undefined | false>} [children]
 * @returns {HTMLElement}
 */
export function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'className') {
      node.className = String(value);
    } else if (key === 'text') {
      node.textContent = String(value);
    } else if (key === 'value' && (tag === 'textarea' || tag === 'input' || tag === 'select')) {
      node.value = String(value);
    } else if (key === 'checked' && tag === 'input') {
      node.checked = Boolean(value);
    } else if (key === 'dataset' && typeof value === 'object') {
      for (const [dk, dv] of Object.entries(value)) {
        if (dv !== undefined && dv !== null) node.dataset[dk] = String(dv);
      }
    } else if (key.startsWith('on') && typeof value === 'function') {
      node.addEventListener(key.slice(2).toLowerCase(), value);
    } else {
      node.setAttribute(key, value === true ? '' : String(value));
    }
  }

  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    if (typeof child === 'string') {
      node.appendChild(document.createTextNode(child));
    } else {
      node.appendChild(child);
    }
  }
  return node;
}

/**
 * Create an SVG icon referencing the local inline icon sprite.
 * @param {string} iconId
 * @param {string} [className]
 * @returns {SVGSVGElement}
 */
export function svgIcon(iconId, className = 'icon') {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', className);
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(SVG_NS, 'use');
  use.setAttribute('href', `/assets/icons.svg#${iconId}`);
  svg.appendChild(use);
  return svg;
}

/**
 * Replace all children of a container safely.
 * @param {Element} container
 * @param {...(Node | string | null | undefined | false)} nodes
 */
export function replaceChildren(container, ...nodes) {
  container.replaceChildren(
    ...nodes
      .filter((n) => n !== null && n !== undefined && n !== false)
      .map((n) => (typeof n === 'string' ? document.createTextNode(n) : n))
  );
}
