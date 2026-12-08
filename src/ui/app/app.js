// The page of HubStation, on the PC (in its window) and on the phone (served by phone.js). The PC has
// a rail on the left and two pages more (phone access, settings); the phone has tabs at the bottom,
// a pairing screen, and a page about itself.
import {
  t, h, icon, button, onPc, setLanguage, applyTheme, loadState, listen, whenUnpaired, toast, api, confirmAction,
} from './kit.js';
import { toolsView, networkView, askLaunch } from './views.js';
import { printerView } from './printerView.js';

const TABS = onPc
  ? [['tools', 'tools'], ['network', 'network'], ['printer', 'printer'], ['phone', 'phone'], ['settings', 'gear']]
  : [['tools', 'tools'], ['network', 'network'], ['printer', 'printer'], ['me', 'phone']];

let state = null;
let tab = 'tools';
let pcViews = null;
const main = h('main', { class: 'content' });
const nav = h('nav', { class: 'nav' });

/** Loads the state again (unless `local`: only the page's own filters changed) and draws the page. */
async function refresh({ local = false } = {}) {
  if (!local) {
    const next = await loadState();
    if (!next) return;
    state = next;
    setLanguage(state.language);
    applyTheme(state.theme, state.accent);
    if (onPc && state.tab && !refresh.tabTaken) {
      refresh.tabTaken = true;
      tab = state.tab;
    }
  }
  render();
}

function meView() {
  const me = state.me || {};
  return h('div', { class: 'page' },
    h('header', { class: 'page-head' }, h('h1', {}, t('nav.me'))),
    h('section', { class: 'block' },
      h('dl', { class: 'facts' },
        h('div', { class: 'fact' }, h('dt', {}, t('phone.myName')), h('dd', {}, me.name || t(`phone.kind.${me.kind || 'other'}`))),
        // Read again at each state: it changes when the phone leaves the home Wi-Fi.
        h('div', { class: 'fact' }, h('dt', {}, t('phone.via')), h('dd', { 'data-via': me.via || 'home' },
          t(me.via === 'tailscale' ? 'phone.viaTailscale' : 'phone.viaHome')))),
      h('p', { class: 'dim' }, t('phone.homeScreen'))),
    h('section', { class: 'block' },
      button({
        icon: 'signOut', label: t('phone.unpair'), class: 'danger',
        onClick: async () => {
          if (await confirmAction({ title: t('phone.unpair'), text: t('phone.unpairText'), action: t('phone.unpair'), danger: true })) {
            await api('unpair');
            showPairing();
          }
        },
      })));
}

function render() {
  nav.replaceChildren(
    ...TABS.map(([id, name]) => {
      // The printer tab counts what needs a hand: low cartridges and problems that stop it.
      const status = state.printer?.status;
      const fresh = id === 'network' ? state.network.devices.filter((device) => device.isNew).length
        : id === 'printer' && status?.reachable ? status.supplies.filter((supply) => supply.isLow).length + status.reasons.filter((reason) => reason.level === 'error').length : 0;
      return h('button', {
        type: 'button', class: `nav-item ${tab === id ? 'on' : ''}`, 'data-tab': id, 'aria-current': tab === id ? 'page' : null,
        onClick: () => {
          tab = id;
          main.scrollTop = 0;
          render();
        },
      }, icon(name), h('span', {}, t(`nav.${id}`)), fresh > 0 && h('i', { class: 'count' }, String(fresh)));
    }));
  const views = {
    tools: () => toolsView(state, () => state),
    network: () => networkView(state, refresh),
    printer: () => printerView(state, refresh),
    phone: () => pcViews.phoneView(state, refresh),
    settings: () => pcViews.settingsView(state, refresh),
    me: () => meView(),
  };
  const scroll = main.scrollTop;
  main.replaceChildren(views[tab]());
  main.scrollTop = scroll;
}

function showShell() {
  // On the PC the page draws the window's bar (the window has none of Windows): it can be dragged,
  // and the buttons of the window are drawn over its right end (main.js, paintBar).
  // In a browser on a wide screen (a PC through the network), the page takes the layout of the window:
  // the same bar with the name, the pages in a column on the left (app.css); a phone keeps its tabs.
  const bar = h('header', { class: onPc ? 'titlebar' : 'topbar' },
    h('div', { class: 'brand' }, h('img', { src: '/ui/icon.png', alt: '' }), h('b', {}, 'HubStation'),
      state?.version && h('small', { class: 'version' }, `v${state.version}`)));
  document.querySelector('#app').replaceChildren(h('div', { class: `shell ${onPc ? 'pc' : 'mobile'}` }, bar, nav, main));
}

/**
 * The six digits of the pairing code, one box each, over an invisible field that does the typing (so
 * the phone's keypad, pasting and the code suggested from a message all work).
 */
function codeBoxes(input) {
  const boxes = h('div', { class: 'code-boxes', 'aria-hidden': 'true' });
  const paint = () => {
    const focused = document.activeElement === input;
    boxes.replaceChildren(...Array.from({ length: 6 }, (_, at) => h('span', {
      class: `code-box ${at < input.value.length ? 'filled' : ''} ${focused && at === Math.min(input.value.length, 5) ? 'current' : ''}`,
    }, input.value[at] || '')));
  };
  for (const name of ['input', 'focus', 'blur']) input.addEventListener(name, paint);
  paint();
  return h('div', { class: 'code-cells' }, boxes, input);
}

/**
 * The phone is not paired: the code shown on the PC, typed here or brought by the QR code. The screen
 * keeps its boxes in the top half, above the keypad. An iPhone opens its keypad only for a tap, never
 * for a page that just opened: a tap anywhere on this screen goes to the code.
 */
function showPairing(error = '') {
  const input = h('input', {
    class: 'code-input', type: 'text', inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: 6, pattern: '[0-9]*',
    autofocus: true, 'aria-label': t('phone.codeTitle'),
    onInput: () => {
      input.value = input.value.replace(/\D/g, '').slice(0, 6);
      if (input.value.length === 6) submit();
    },
  });
  const note = h('p', { class: 'pair-note', role: 'alert' }, error);
  let busy = false;
  async function submit(event) {
    event?.preventDefault();
    if (busy) return;
    busy = true;
    const { ok, error: problem } = await api('pair', { code: input.value });
    busy = false;
    if (!ok) {
      note.textContent = problem;
      input.value = '';
      input.dispatchEvent(new Event('input'));
      input.focus();
      return;
    }
    input.blur();
    toast(t('phone.paired'));
    start();
  }
  const form = h('form', {
    class: 'pairing',
    onSubmit: submit,
    onClick: (event) => {
      if (event.target.closest('button')) return;
      input.focus();
      window.scrollTo(0, 0);
    },
  },
  h('img', { src: '/ui/icon.png', alt: '' }),
  h('h1', {}, t('phone.pairTitle')),
  h('p', { class: 'dim' }, t('phone.pairText')),
  codeBoxes(input),
  note,
  h('button', { type: 'submit', class: 'btn primary' }, t('phone.pair')));
  document.querySelector('#app').replaceChildren(form);
  input.focus();
  return { input, submit };
}

let started = false;
async function start() {
  await refresh();
  if (!state) return;
  showShell();
  render();
  if (started) return;
  started = true;
  let lost = null;
  listen(() => {
    lost?.remove();
    lost = null;
    refresh();
  }, () => {
    if (lost || onPc) return;
    lost = h('div', { class: 'toast error sticky' }, t('phone.reconnecting'));
    document.querySelector('#toasts').append(lost);
  });
  // A tool's page sent the phone back here: that tool is not running.
  const wanted = new URLSearchParams(location.search).get('open');
  const tool = wanted && state.tools.find((item) => item.id === wanted);
  if (tool) {
    history.replaceState(null, '', '/');
    askLaunch(tool, () => state);
  }
}

async function boot() {
  window.addEventListener('error', (event) => window.hub?.pageError(event.message));
  window.addEventListener('unhandledrejection', (event) => window.hub?.pageError(event.reason?.message || event.reason));
  if (onPc) {
    // A file dropped outside the printer page must not open in the window.
    for (const name of ['dragover', 'drop']) window.addEventListener(name, (event) => event.preventDefault());
    pcViews = await import('./pcViews.js');
    window.hub.onShowTab((id) => {
      tab = id;
      render();
    });
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => refresh());
    await start();
    return;
  }
  let hello;
  try {
    hello = (await (await fetch('/api/hello', { cache: 'no-store' })).json()).value;
  } catch {
    document.querySelector('#app').replaceChildren(h('p', { class: 'pair-note' }, t('phone.offline')));
    return;
  }
  setLanguage(hello.language);
  applyTheme(hello.theme, hello.accent);
  whenUnpaired(() => showPairing());
  if (hello.paired) {
    start();
    return;
  }
  // The QR code of the PC brings the code in the address: pair at once.
  const code = new URLSearchParams(location.search).get('code');
  const form = showPairing();
  if (code && /^\d{6}$/.test(code)) {
    history.replaceState(null, '', '/');
    form.input.value = code;
    form.input.dispatchEvent(new Event('input'));
  }
}

boot();
