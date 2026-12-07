// The tool switcher. HubStation adds it to the phone page of every tool it relays (phone.js
// `withSwitcher`): a small arrow on the left edge of the screen opens a panel with HubStation and the tools,
// to go from one to another in one tap. It takes the colours of the tool's page (the tools set the
// same colour names: --surface, --text, --accent), and stays out of the way while the tool shows a
// video, a sheet or its own drawer (switcher.css).
//
// It is on its own, without kit.js: kit.js watches the back button of the phone, which belongs to
// the tool's page here.
import { translator } from '/shared/i18n.mjs';
import { ICONS, VIEWBOX } from '/ui/icons.js';

const here = (location.pathname.match(/^\/t\/([^/]+)\//) || [])[1] || '';
let t = translator('en').t;

function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') el.className = value;
    else if (key.startsWith('on')) el.addEventListener(key.slice(2).toLowerCase(), value);
    else el.setAttribute(key, value === true ? '' : value);
  }
  el.append(...children.flat().filter((child) => child !== null && child !== undefined && child !== false));
  return el;
}

function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', VIEWBOX);
  svg.setAttribute('fill', 'currentColor');
  svg.setAttribute('class', 'hub-switch-icon');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', ICONS[name] || '');
  svg.append(path);
  return svg;
}

const getJson = async (url) => {
  try {
    const response = await fetch(url, { cache: 'no-store' });
    return response.ok ? (await response.json()).value : null;
  } catch {
    return null;
  }
};

/** What a tool's line says: ready, to start on the PC, or to update. */
function statusOf(tool) {
  if (tool.linked) return { text: t('switch.ready'), kind: 'ok' };
  if (tool.running) return { text: t('switch.update'), kind: 'warn' };
  if (tool.startable) return { text: t('switch.startable'), kind: '' };
  return { text: t('switch.stopped'), kind: '' };
}

let panel = null;

function close() {
  if (!panel) return;
  const layer = panel;
  panel = null;
  layer.classList.remove('open');
  setTimeout(() => layer.remove(), 200);
}

async function open() {
  if (panel) return;
  const list = h('nav', { class: 'hub-switch-list', 'aria-label': t('switch.title') });
  panel = h('div', { class: 'hub-switch-layer' },
    h('div', { class: 'hub-switch-dim', onClick: close }),
    h('aside', { class: 'hub-switch-panel', role: 'dialog', 'aria-label': t('switch.title') },
      h('header', { class: 'hub-switch-head' },
        h('b', {}, t('switch.title')),
        h('button', { type: 'button', class: 'hub-switch-close', 'aria-label': t('common.close'), onClick: close }, icon('close'))),
      list));
  document.body.append(panel);
  requestAnimationFrame(() => panel?.classList.add('open'));
  // A swipe to the left closes it, as it came.
  let start = null;
  panel.addEventListener('touchstart', (event) => { start = event.touches[0].clientX; }, { passive: true });
  panel.addEventListener('touchend', (event) => {
    if (start !== null && start - event.changedTouches[0].clientX > 60) close();
    start = null;
  });

  const entry = ({ href, image, name, status, current }) => h('a', { class: `hub-switch-tool ${current ? 'current' : ''}`, href, 'aria-current': current ? 'page' : null },
    h('img', { src: image, alt: '' }),
    h('span', { class: 'hub-switch-name' }, name, status && h('small', { class: status.kind }, status.text)));
  list.append(entry({ href: '/', image: '/ui/icon.png', name: 'HubStation', status: { text: t('switch.home'), kind: '' } }));
  const state = await getJson('/api/state');
  // Only the tools that have a phone page: the others open on the PC alone.
  for (const tool of (state?.tools || []).filter((item) => item.phone && item.installed)) {
    list.append(entry({ href: `/t/${tool.id}/`, image: tool.icon, name: tool.name, status: statusOf(tool), current: tool.id === here }));
  }
}

async function start() {
  const hello = await getJson('/api/hello');
  ({ t } = translator(hello?.language));
  // A plain arrow: the grid of squares it showed before read as a QR code.
  const tab = h('button', { type: 'button', class: 'hub-switch-tab', 'aria-label': t('switch.open'), onClick: open }, icon('next'));
  document.body.append(tab);
}

start();
