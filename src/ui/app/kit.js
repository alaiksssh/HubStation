// What every part of the page uses, on the PC and on the phone: texts, elements, icons, calls to the
// main process (through the preload on the PC, over HTTP on the phone), sheets, and the back button
// of the phone, which closes what was opened last.
import { translator } from '/shared/i18n.mjs';
import { themeColors } from '/shared/themes.mjs';
import { ICONS, VIEWBOX } from '/ui/icons.js';

/** True in HubStation's window, false on a phone. */
export const onPc = Boolean(window.hub);

export let t = (key) => key;
export let words = translator('en');

export function setLanguage(id) {
  words = translator(id);
  ({ t } = words);
  document.documentElement.lang = words.language;
}

/** The colours of the theme, and the bar of the phone's browser in the background colour. */
export function applyTheme(theme, accent) {
  // "Auto" follows Windows on the PC and the phone's own setting on the phone.
  const chosen = themeColors(theme, accent, { dark: matchMedia('(prefers-color-scheme: dark)').matches });
  const root = document.documentElement;
  for (const [name, value] of Object.entries(chosen.colors)) root.style.setProperty(`--${name}`, value);
  root.style.colorScheme = chosen.scheme;
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', chosen.colors.bg);
}

/** Builds an element. Children given as strings become text, so names from the network can't inject HTML. */
export function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') el.className = value;
    else if (key === 'style') for (const [name, v] of Object.entries(value)) el.style.setProperty(name, v);
    else if (key.startsWith('on')) el.addEventListener(key.slice(2).toLowerCase(), value);
    else if (key === 'value' || key === 'checked') el[key] = value;
    else el.setAttribute(key, value === true ? '' : value);
  }
  el.append(...shown(children));
  return el;
}

/**
 * The children worth adding. The DOM's own append and replaceChildren would write `false` or `null`
 * as text, so lists with parts shown only sometimes go through here first.
 */
export const shown = (...children) => children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false && child !== '');

const SVG = 'http://www.w3.org/2000/svg';

export function icon(name) {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', VIEWBOX);
  svg.setAttribute('fill', 'currentColor');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(SVG, 'path');
  path.setAttribute('d', ICONS[name] || ICONS.question);
  svg.append(path);
  return svg;
}

/** A button with an icon, a label, or both. Without a label, `title` names it for screen readers. */
export function button({ icon: name, label, title, class: extra = '', ...props }) {
  return h('button', {
    type: 'button',
    class: `btn ${label ? '' : 'square'} ${extra}`,
    'aria-label': label ? null : title,
    title,
    ...props,
  }, name && icon(name), label && h('span', {}, label));
}

/** An on/off switch with its label. */
export function toggle({ label, detail, checked, disabled = false, onChange }) {
  const input = h('input', { type: 'checkbox', role: 'switch', checked, disabled, onChange: () => onChange(input.checked) });
  return h('label', { class: `toggle ${disabled ? 'disabled' : ''}` },
    h('span', { class: 'toggle-text' }, label, detail && h('small', {}, detail)),
    input,
    h('span', { class: 'toggle-track', 'aria-hidden': 'true' }));
}

export function toast(message, kind = '') {
  const el = h('div', { class: `toast ${kind}` }, message);
  document.querySelector('#toasts').append(el);
  setTimeout(() => el.remove(), kind === 'error' ? 6000 : 3000);
}

let onUnpaired = () => {};
/** What to do when the PC no longer knows this phone: show the pairing screen. */
export function whenUnpaired(fn) {
  onUnpaired = fn;
}

/** A call to the main process: { ok, value } or { ok: false, error }. */
export async function api(name, body = {}) {
  if (onPc) {
    const answer = await window.hub.call(name, body);
    return 'error' in answer ? { ok: false, error: answer.error } : { ok: true, value: answer.value };
  }
  try {
    const response = await fetch(`/api/${name}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Hub': '1' },
      body: JSON.stringify(body),
    });
    if (response.status === 401) {
      onUnpaired();
      return { ok: false, error: t('phone.notPaired') };
    }
    const data = await response.json();
    return 'error' in data ? { ok: false, error: data.error } : { ok: true, value: data.value };
  } catch {
    return { ok: false, error: t('phone.offline') };
  }
}

/** The same, with the error shown when there is one. */
export async function act(name, body) {
  const result = await api(name, body);
  if (!result.ok) toast(result.error, 'error');
  return result;
}

/** Everything the page shows, or null when the PC cannot be reached (or the phone is not paired). */
export async function loadState() {
  if (onPc) {
    const answer = await window.hub.state();
    return answer.value || null;
  }
  try {
    const response = await fetch('/api/state', { cache: 'no-store' });
    if (response.status === 401) {
      onUnpaired();
      return null;
    }
    return (await response.json()).value || null;
  } catch {
    return null;
  }
}

/** Calls `fn` when something changed on the PC; on the phone, also after the connection came back. */
export function listen(fn, onLost = () => {}) {
  if (onPc) {
    window.hub.onChanged(fn);
    return;
  }
  const events = new EventSource('/api/events');
  events.addEventListener('changed', fn);
  events.addEventListener('open', fn);
  events.addEventListener('error', onLost);
}

// The back button of the phone closes the last sheet opened, instead of leaving the page. One entry
// of the history stands for "something is open", whatever the number (see FileDeck's kit.js).
const layers = [];
let armed = false;
let ignoredPops = 0;

function arm() {
  if (armed) return;
  history.pushState({ hub: true }, '');
  armed = true;
}

/** Something opened over the page; `close` hides it. Returns a function that closes it from code. */
export function pushLayer(close) {
  layers.push(close);
  arm();
  return () => {
    const at = layers.indexOf(close);
    if (at < 0) return;
    layers.splice(at, 1);
    close();
    // Later, not now: a sheet that closes to open another (Rename from a device's sheet) hands its
    // history entry over. Going back at once, then pushing, would leave the entry before the page's
    // own, and the next close would leave the page.
    if (!layers.length && armed) {
      setTimeout(() => {
        if (layers.length || !armed) return;
        armed = false;
        ignoredPops += 1;
        history.back();
      }, 0);
    }
  };
}

window.addEventListener('popstate', () => {
  if (ignoredPops > 0) {
    ignoredPops -= 1;
    return;
  }
  armed = false;
  layers.pop()?.();
  if (layers.length) arm();
});

window.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && layers.length) {
    event.preventDefault();
    history.back();
  }
});

/**
 * A sheet: it slides up from the bottom on the phone, and is a dialog in the middle on the PC.
 * Returns { body, close }; `onClose` runs however it closes.
 */
export function openSheet({ title, onClose = () => {}, className = '' }) {
  const body = h('div', { class: 'sheet-body' });
  let close;
  const layer = h('div', { class: `sheet-layer ${className}` },
    h('div', { class: 'sheet-dim', onClick: () => close() }),
    h('section', { class: 'sheet', role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
      h('header', { class: 'sheet-head' },
        h('h2', {}, title),
        button({ icon: 'close', title: t('common.close'), class: 'ghost', onClick: () => close() })),
      body));
  document.body.append(layer);
  requestAnimationFrame(() => layer.classList.add('open'));
  close = pushLayer(() => {
    layer.remove();
    onClose();
  });
  return { body, close, layer };
}

// An iPhone's keypad covers the bottom of the page without making the page shorter: what is left in
// sight is the "visual viewport". --keypad is the height the keypad hides, and the sheets stand on top
// of it (the CSS of .sheet-layer), so a field and its buttons are never behind the keypad.
if (window.visualViewport) {
  const keypad = () => {
    const hidden = Math.max(0, window.innerHeight - visualViewport.height - visualViewport.offsetTop);
    document.documentElement.style.setProperty('--keypad', `${Math.round(hidden)}px`);
  };
  visualViewport.addEventListener('resize', keypad);
  visualViewport.addEventListener('scroll', keypad);
}

/** A row of a sheet: an icon, a label, maybe a detail, and what a tap does. */
export function row({ icon: name, label, detail, onClick, class: extra = '', after = null, ...props }) {
  return h('button', { type: 'button', class: `row ${extra}`, onClick, ...props },
    name ? icon(name) : h('span', { class: 'row-space' }),
    h('span', { class: 'row-label' }, label, detail && h('small', {}, detail)),
    after);
}

/**
 * A menu of actions. On the PC it opens where the pointer is (`x`, `y`), as a right click menu does;
 * on the phone it is a sheet under `title`. `items` are rows ({ icon, label, onClick, class }); falsy
 * ones are skipped. The menu closes before an item runs.
 */
export function openMenu({ title, x = 0, y = 0, items }) {
  const list = items.filter(Boolean);
  if (!onPc) {
    const sheet = openSheet({ title });
    sheet.body.append(h('div', { class: 'rows' }, list.map((item) => row({ ...item, onClick: () => {
      sheet.close();
      item.onClick();
    } }))));
    return sheet;
  }
  let close;
  const menu = h('div', { class: 'menu', role: 'menu', 'aria-label': title }, list.map((item) => row({
    ...item,
    role: 'menuitem',
    onClick: () => {
      close();
      item.onClick();
    },
  })));
  const layer = h('div', {
    class: 'menu-layer',
    onPointerdown: (event) => {
      if (event.target === layer) close();
    },
    onContextmenu: (event) => {
      event.preventDefault();
      if (event.target === layer) close();
    },
  }, menu);
  document.body.append(layer);
  // Inside the window, as near the pointer as it fits.
  const { width, height } = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(6, Math.min(x, innerWidth - width - 6))}px`;
  menu.style.top = `${Math.max(6, Math.min(y, innerHeight - height - 6))}px`;
  menu.querySelector('button')?.focus();
  close = pushLayer(() => layer.remove());
  window.addEventListener('blur', () => close(), { once: true });
  return { close };
}

/**
 * Calls `fn` after a finger stays on `element` for half a second, the phone's right click. The tap that
 * ends that press is then not a click. The desktop's right click (contextmenu) calls it too.
 */
export function onHold(element, fn) {
  let timer = null;
  let start = null;
  let held = false;
  let last = 0;
  // A long press on Android fires both the timer and contextmenu: the menu opens once.
  const fire = (point) => {
    if (Date.now() - last < 800) return;
    last = Date.now();
    fn(point);
  };
  const cancel = () => {
    clearTimeout(timer);
    timer = null;
  };
  element.addEventListener('touchstart', (event) => {
    held = false;
    start = event.touches[0];
    cancel();
    timer = setTimeout(() => {
      held = true;
      navigator.vibrate?.(10);
      fire({ clientX: start.clientX, clientY: start.clientY });
    }, 500);
  }, { passive: true });
  element.addEventListener('touchmove', (event) => {
    const now = event.touches[0];
    if (start && Math.hypot(now.clientX - start.clientX, now.clientY - start.clientY) > 10) cancel();
  }, { passive: true });
  element.addEventListener('touchend', (event) => {
    cancel();
    if (held) event.preventDefault();
  });
  element.addEventListener('touchcancel', cancel);
  element.addEventListener('click', (event) => {
    if (!held) return;
    held = false;
    event.preventDefault();
    event.stopImmediatePropagation();
  }, true);
  element.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    cancel();
    fire(event);
  });
}

/** Asks for a text. Resolves to the text typed (maybe empty when `allowEmpty`), or null when closed. */
export function askText({ title, label, value = '', action, text = '', allowEmpty = false }) {
  return new Promise((resolve) => {
    let result = null;
    const sheet = openSheet({ title, onClose: () => resolve(result) });
    const input = h('input', { class: 'field', type: 'text', value, 'aria-label': label, placeholder: label, autocomplete: 'off' });
    const submit = (event) => {
      event.preventDefault();
      if (!allowEmpty && !input.value.trim()) return;
      result = input.value;
      sheet.close();
    };
    sheet.body.append(h('form', { class: 'ask', onSubmit: submit },
      input,
      text && h('p', { class: 'sheet-text' }, text),
      h('div', { class: 'sheet-actions' },
        button({ label: t('common.cancel'), onClick: () => sheet.close() }),
        h('button', { type: 'submit', class: 'btn primary' }, action))));
    // At once, inside the tap that opened the sheet: an iPhone opens its keypad only then.
    input.focus();
    input.select();
  });
}

/** Asks before something that cannot be undone here. Resolves to true or false. */
export function confirmAction({ title, text, action, danger = false }) {
  return new Promise((resolve) => {
    let result = false;
    const sheet = openSheet({ title, onClose: () => resolve(result) });
    sheet.body.append(
      h('p', { class: 'sheet-text' }, text),
      h('div', { class: 'sheet-actions' },
        button({ label: t('common.cancel'), onClick: () => sheet.close() }),
        button({
          label: action,
          class: danger ? 'danger' : 'primary',
          onClick: () => {
            result = true;
            sheet.close();
          },
        })));
  });
}

/** "5 min ago", "yesterday"… in the page's language; `never` for 0. */
export function ago(time) {
  if (!time) return t('common.never');
  const seconds = Math.round((time - Date.now()) / 1000);
  if (Math.abs(seconds) < 45) return t('common.justNow');
  const format = new Intl.RelativeTimeFormat(words.language, { numeric: 'auto' });
  for (const [unit, size] of [['day', 86400], ['hour', 3600], ['minute', 60]]) {
    if (Math.abs(seconds) >= size) return format.format(Math.round(seconds / size), unit);
  }
  return format.format(seconds, 'second');
}

/** A date and time, short, in the page's language. */
export const when = (time) => (time ? new Date(time).toLocaleString(words.language, { dateStyle: 'medium', timeStyle: 'short' }) : t('common.never'));
