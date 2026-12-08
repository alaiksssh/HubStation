// The pages of the PC only: the phone access (on/off, pairing code and QR code, paired phones) and
// the settings.
import { t, h, icon, button, toggle, act, api, askText, confirmAction, ago, shown } from './kit.js';
import { BASES, ACCENTS, accentOn } from '/shared/themes.mjs';

// The QR code of an address is drawn once: the main process makes the picture.
const qrPictures = new Map();
async function qrOf(text, refresh) {
  if (qrPictures.has(text)) return qrPictures.get(text);
  // A new code every minute makes a new picture: the old ones go.
  if (qrPictures.size > 8) qrPictures.clear();
  qrPictures.set(text, '');
  const { ok, value } = await api('qr', { text });
  if (ok) {
    qrPictures.set(text, value);
    refresh({ local: true });
  }
  return '';
}

/**
 * The time the pairing code has left, as a bar that empties. The bar runs by itself (a CSS animation
 * started where the minute stands), and the page is drawn again with the next code. In its last
 * seconds it turns red and blinks (a second animation, which starts that much later).
 */
const CODE_WARN = 10e3;

function codeLife(phone) {
  const life = phone.codeLife;
  const elapsed = Math.round(Math.max(0, Math.min(life, life - (phone.codeEnds - Date.now()))));
  // h() takes styles as an object: a string would be read letter by letter and set nothing.
  return h('div', { class: 'code-life', title: t('phone.codeLife') },
    h('i', { style: {
      'animation-duration': `${life}ms, 1s`,
      'animation-delay': `-${elapsed}ms, ${life - CODE_WARN - elapsed}ms`,
    } }),
    h('small', { class: 'dim' }, t('phone.codeLife')));
}

export const phoneName = (device) => device.name || t(`phone.kind.${device.kind}`);

function devicesBlock(phone, refresh) {
  return h('section', { class: 'block' },
    h('header', { class: 'block-head' }, h('h2', {}, icon('phone'), t('phone.devices'))),
    phone.devices.length ? h('div', { class: 'list' }, phone.devices.map((device) => h('div', { class: 'device static online', 'data-phone': device.id },
      h('span', { class: 'device-icon' }, icon(device.kind === 'ipad' ? 'tablet' : 'phone')),
      h('span', { class: 'device-text' },
        h('b', {}, phoneName(device)),
        h('small', {}, `${t('phone.added', { when: ago(device.added) })} · ${t('phone.lastVisit', { when: ago(device.seen) })}`)),
      h('span', { class: 'device-actions' },
        button({
          icon: 'pencil', title: t('common.rename'), class: 'ghost',
          onClick: async () => {
            const name = await askText({ title: t('phone.renameTitle'), label: t('phone.renameTitle'), value: phoneName(device), action: t('common.save'), allowEmpty: true });
            if (name !== null) {
              await act('renamePhone', { id: device.id, name });
              refresh();
            }
          },
        }),
        button({
          icon: 'trash', title: t('phone.forget'), class: 'ghost danger',
          onClick: async () => {
            if (await confirmAction({ title: t('phone.forgetTitle'), text: t('phone.forgetText'), action: t('phone.forget'), danger: true })) {
              await act('forgetPhone', { id: device.id });
              refresh();
            }
          },
        }))))) : h('p', { class: 'dim' }, t('phone.noDevices')));
}

export function phoneView(state, refresh) {
  const { phone } = state;
  const home = phone.addresses.find((address) => !address.tailscale);
  const first = home || phone.addresses[0];
  const link = first ? `${first.url}/?code=${phone.code}` : '';
  const picture = link ? qrPictures.get(link) ?? (qrOf(link, refresh), '') : '';
  return h('div', { class: 'page' },
    h('header', { class: 'page-head' }, h('h1', {}, t('phone.title'))),
    h('section', { class: 'block' },
      toggle({
        label: t('phone.switch'), detail: t('phone.switchText'), checked: phone.on,
        onChange: async (on) => {
          await act('phoneOn', { on });
          refresh();
        },
      }),
      phone.error && h('p', { class: 'error-line' }, icon('warning'), phone.error)),
    phone.running && h('section', { class: 'block pairing-block' },
      h('div', { class: 'qr' }, picture ? h('img', { src: picture, alt: '' }) : h('span', { class: 'qr-wait' })),
      h('div', { class: 'pairing-text' },
        h('h2', {}, t('phone.codeTitle')),
        h('p', { class: 'code', 'data-code': phone.code }, phone.code),
        codeLife(phone),
        h('p', { class: 'dim' }, t('phone.codeText')),
        button({ icon: 'refresh', label: t('phone.newCode'), class: 'ghost small', onClick: () => act('newCode') }),
        h('h3', {}, t('phone.addresses')),
        h('ul', { class: 'addresses' }, phone.addresses.map((address) => h('li', {},
          h('span', { class: 'dim' }, address.tailscale ? t('phone.outside') : t('phone.home')),
          h('code', {}, address.url)))),
        h('p', { class: 'dim small-text' }, t('phone.firewall')))),
    phone.running && devicesBlock(phone, refresh),
    shareBlock(phone, refresh));
}

/**
 * One address everywhere: Tailscale carries the PC's home address to the phone when it is away, and
 * turns itself on outside the home Wi-Fi (VPN On Demand on the iPhone). The icon of the home screen
 * keeps the home address and works in both places.
 */
function shareBlock(phone, refresh) {
  const state = phone.share || 'none';
  const home = phone.addresses.find((address) => !address.tailscale);
  const share = async () => {
    await act('shareHomeAddress');
    refresh();
  };
  const line = {
    on: h('p', { class: 'tool-note ok' }, icon('check'), t('phone.shareOn', { url: home?.url || '' })),
    waiting: h('p', { class: 'tool-note warn' }, icon('info'), t('phone.shareWaiting')),
    none: h('p', { class: 'dim' }, t('phone.shareNone')),
    off: h('p', { class: 'tool-note warn' }, icon('warning'), t('phone.shareOff')),
    missing: h('p', { class: 'tool-note warn' }, icon('warning'), t('phone.shareMissing')),
    nohome: h('p', { class: 'dim' }, t('phone.shareNoHomeYet')),
  }[state];
  return h('section', { class: 'block help share-block', 'data-share': state },
    h('h2', {}, icon('tailscale'), t('phone.shareTitle')),
    h('p', {}, t('phone.shareText')),
    line,
    h('div', { class: 'share-actions' },
      state === 'none' && button({ icon: 'link', label: t('phone.shareButton'), class: 'primary small', onClick: share }),
      state === 'waiting' && button({ icon: 'open', label: t('phone.shareApprove'), class: 'small', onClick: () => act('openTailscaleAdmin') }),
      state === 'waiting' && button({ icon: 'refresh', label: t('phone.shareCheck'), class: 'ghost small', onClick: () => act('refreshTailscale').then(refresh) })),
    h('h3', {}, t('phone.vpnTitle')),
    h('p', { class: 'dim' }, t('phone.vpnText')));
}

export function settingsView(state, refresh) {
  const { settings } = state;
  const change = async (patch) => {
    await act('setSettings', patch);
    refresh();
  };
  const dark = matchMedia('(prefers-color-scheme: dark)').matches;
  const languages = h('select', { class: 'select', onChange: () => change({ language: languages.value }) },
    [['', t('settings.languageAuto')], ['fr', 'Français'], ['en', 'English']]
      .map(([value, label]) => h('option', { value, selected: settings.language === value }, label)));
  return h('div', { class: 'page' },
    h('header', { class: 'page-head' }, h('h1', {}, t('settings.title'))),
    h('section', { class: 'block settings' },
      h('label', { class: 'inline-field' }, h('span', {}, t('settings.language')), languages),
      h('div', { class: 'setting' }, h('span', {}, t('settings.theme')),
        h('div', { class: 'swatches' }, Object.entries(BASES).map(([id, base]) => h('button', {
          type: 'button', class: `swatch base ${state.theme === id ? 'on' : ''}`, 'data-theme': id, title: t(base.name),
          onClick: () => change({ theme: id }),
        }, t(base.name))))),
      h('div', { class: 'setting' }, h('span', {}, t('settings.accent')),
        h('div', { class: 'swatches' }, Object.entries(ACCENTS).map(([id, accent]) => h('button', {
          type: 'button', class: `swatch dot-swatch ${state.accent === id ? 'on' : ''}`, title: t(accent.name), 'aria-label': t(accent.name),
          style: { '--swatch': accentOn(state.theme, id, dark) },
          onClick: () => change({ accent: id }),
        })))),
      toggle({ label: t('settings.notifyNew'), checked: settings.notifyNew, onChange: (on) => change({ notifyNew: on }) }),
      toggle({ label: t('settings.closeToTray'), checked: settings.closeToTray, onChange: (on) => change({ closeToTray: on }) }),
      toggle({
        label: t('settings.startWithWindows'), detail: settings.packaged ? '' : t('settings.startDev'),
        checked: settings.startWithWindows, disabled: !settings.packaged, onChange: (on) => change({ startWithWindows: on }),
      })),
    h('section', { class: 'block settings-foot' },
      h('span', { class: 'dim' }, t('settings.version', { version: state.version })),
      button({ icon: 'power', label: t('settings.quit'), class: 'danger', onClick: () => act('quit') })));
}

export { shown };
