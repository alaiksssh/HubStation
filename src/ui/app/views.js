// The pages both the PC and the phone show: the tools, and the network with Tailscale.
import {
  t, h, icon, button, act, api, toast, onPc, openSheet, openMenu, onHold, row, askText, confirmAction, ago, when, shown,
} from './kit.js';

// ---------------------------------------------------------------- Tools

/** Starts a tool on the PC, then (on the phone) opens its page once it answers. */
export async function launchAndOpen(tool, getState) {
  const { ok } = await act('launchTool', { id: tool.id });
  if (!ok) return;
  toast(t('tool.launching', { name: tool.name }));
  if (onPc || !tool.phone) return;
  for (let i = 0; i < 45; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const now = getState()?.tools.find((item) => item.id === tool.id);
    if (now?.linked) {
      location.href = `/t/${tool.id}/`;
      return;
    }
  }
  toast(t('tool.slow', { name: tool.name }), 'error');
}

function toolStatus(tool) {
  if (!tool.installed) return h('span', { class: 'pill off' }, t('tool.missing'));
  if (tool.background) return h('span', { class: 'pill ok' }, h('i', { class: 'dot' }), t('tool.background'));
  return h('span', { class: `pill ${tool.running ? 'ok' : ''}` }, h('i', { class: 'dot' }), t(tool.running ? 'tool.running' : 'tool.stopped'));
}

/** What the phone can do with a tool, as a line under its name. */
function phoneLine(tool) {
  if (!tool.phone) return h('small', { class: 'tool-note' }, icon('desktop'), t('tool.pcOnly'));
  if (tool.linked) return h('small', { class: 'tool-note ok' }, icon('phone'), t('tool.phoneReady'));
  // Stopped: its page starts it in the background, without a window on the PC.
  if (tool.startable) return h('small', { class: 'tool-note ok' }, icon('phone'), t('tool.startsAlone'));
  if (tool.running) return h('small', { class: 'tool-note warn' }, icon('info'), t('tool.needsUpdate', { name: tool.name }));
  return null;
}

/**
 * What a tap on a tool's tile does. On the PC it starts the tool (or brings its window up); on the
 * phone it opens the tool's page when the tool answers, starts it on the PC when it is stopped, and
 * says why not when it runs without a phone page (an old version).
 */
function openTool(tool, getState) {
  if (!tool.installed) return;
  if (onPc || !tool.phone || !tool.running) {
    launchAndOpen(tool, getState);
    return;
  }
  if (!tool.linked) toast(t('tool.needsUpdate', { name: tool.name }), 'error');
}

/** A tool's tile, a link on the phone when its page is ready, a button everywhere else. */
function toolTile(tool, getState) {
  const inside = [
    h('div', { class: 'tool-top' },
      tool.icon ? h('img', { class: 'tool-icon', src: tool.icon, alt: '' }) : h('span', { class: 'tool-icon blank' }, icon('tools')),
      h('div', { class: 'tool-name' }, h('h2', {}, tool.name), toolStatus(tool)),
      tool.installed && h('span', { class: 'tool-go' }, icon('next'))),
    h('p', { class: 'tool-text' }, t(`tool.${tool.id}.text`)),
    phoneLine(tool),
  ];
  const props = { class: `tool ${tool.installed ? 'open' : 'missing'}`, 'data-tool': tool.id, title: tool.installed ? t('tool.open') : null };
  if (!onPc && tool.phone && tool.linked) return h('a', { ...props, href: `/t/${tool.id}/` }, inside);
  // HubStation starts it while the page loads, which takes a few seconds.
  if (!onPc && tool.startable) {
    return h('a', { ...props, href: `/t/${tool.id}/`, onClick: () => toast(t('tool.waking', { name: tool.name })) }, inside);
  }
  if (!tool.installed) return h('article', props, inside);
  return h('article', {
    ...props,
    role: 'button',
    tabindex: 0,
    onClick: () => openTool(tool, getState),
    onKeydown: (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      openTool(tool, getState);
    },
  }, inside);
}

export function toolsView(state, getState) {
  return h('div', { class: 'page' },
    h('header', { class: 'page-head' }, h('h1', {}, t('nav.tools'))),
    h('div', { class: 'tools' }, state.tools.map((tool) => toolTile(tool, getState))));
}

/** On the phone, after a tool's page sent it back here because the tool is not running. */
export function askLaunch(tool, getState) {
  const sheet = openSheet({ title: t('tool.notRunningTitle', { name: tool.name }) });
  sheet.body.append(
    h('p', { class: 'sheet-text' }, t(tool.installed ? 'tool.notRunningText' : 'tool.notInstalled', { name: tool.name })),
    h('div', { class: 'sheet-actions' },
      button({ label: t('common.cancel'), onClick: () => sheet.close() }),
      tool.installed && button({
        icon: 'power', label: t('tool.launch'), class: 'primary',
        onClick: () => {
          sheet.close();
          launchAndOpen(tool, getState);
        },
      })));
}

// ---------------------------------------------------------------- Network

const filters = { show: 'all', text: '' };
// The search field lives across renders, so a change of the list never takes the focus from it.
let searchField = null;

export const deviceName = (device) => device.label || device.name || device.vendor || t('network.unknown');

const KIND_ICONS = {
  desktop: 'desktop', laptop: 'laptop', router: 'router', phone: 'phone', tablet: 'tablet', console: 'console', tv: 'tv',
  printer: 'printer', speaker: 'speaker', watch: 'watch', camera: 'camera', nas: 'nas', bulb: 'bulb', question: 'question',
};

function badges(device) {
  return shown(
    device.isNew && h('span', { class: 'badge new' }, icon('sparkle'), t('network.new')),
    device.self && h('span', { class: 'badge' }, t('network.thisPc')),
    device.gateway && h('span', { class: 'badge' }, t('network.gateway')),
  );
}

// A click on a device shows what is known of it; its options come with a right click on the PC and
// a long press on the phone (onHold), as in a file explorer.
function deviceRow(device, refresh) {
  const detail = [device.ip, device.label || device.name ? device.model || (device.random ? t('network.private') : device.vendor)
    : device.random ? t('network.private') : device.vendor].filter((part, at, all) => part && all.indexOf(part) === at).join(' · ');
  const element = h('button', {
    type: 'button', class: `device ${device.online ? 'online' : 'offline'} ${device.isNew ? 'is-new' : ''}`, 'data-key': device.key,
    onClick: () => deviceInfo(device, refresh),
  },
  h('span', { class: 'device-icon' }, icon(KIND_ICONS[device.kind] || 'question'), h('i', { class: 'dot' })),
  h('span', { class: 'device-text' },
    h('b', {}, deviceName(device), badges(device)),
    h('small', {}, detail || device.mac)),
  h('span', { class: 'device-seen' }, device.online ? t('network.online') : ago(device.lastSeen)));
  onHold(element, (event) => deviceMenu(device, refresh, event));
  return element;
}

/** What is known of a device: its names, model, addresses, what it offers, when it was seen. */
function deviceInfo(device, refresh) {
  const sheet = openSheet({ title: deviceName(device), className: 'device-sheet' });
  const fact = (label, value) => value && h('div', { class: 'fact' }, h('dt', {}, label), h('dd', {}, value));
  const heard = device.names.filter((name) => name !== deviceName(device));
  sheet.body.append(
    h('div', { class: 'device-head' },
      h('span', { class: 'device-icon big' }, icon(KIND_ICONS[device.kind] || 'question'), h('i', { class: `dot ${device.online ? 'on' : ''}` })),
      h('span', { class: 'device-text' },
        h('b', {}, t(`kind.${device.kind}`), badges(device)),
        h('small', {}, device.online ? t('network.online') : t('network.lastSeen') + ' ' + ago(device.lastSeen)))),
    h('dl', { class: 'facts' },
      fact(t('network.model'), device.model && device.model !== deviceName(device) ? device.model : ''),
      fact(t('network.vendor'), device.random ? t('network.private') : device.vendor || '—'),
      fact(t('network.ip'), device.ip || '—'),
      fact(t('network.mac'), device.mac),
      fact(t('network.services'), device.services.map((service) => t(`network.service.${service}`)).join(', ')),
      fact(t('network.names'), heard.length ? heard.join(', ') : device.names.length ? '' : t('network.noNames')),
      fact(t('network.firstSeen'), when(device.firstSeen)),
      fact(t('network.lastSeen'), device.online ? t('network.online') : when(device.lastSeen))),
    device.random ? h('p', { class: 'sheet-text dim' }, t('network.privateHint')) : '',
    h('div', { class: 'sheet-actions spread' },
      h('small', { class: 'dim' }, t(onPc ? 'network.optionsHintPc' : 'network.optionsHintPhone')),
      button({
        icon: 'more', label: t('network.options'),
        onClick: (event) => {
          sheet.close();
          const box = event.currentTarget.getBoundingClientRect();
          deviceMenu(device, refresh, { clientX: box.left, clientY: box.bottom + 4 });
        },
      })));
}

/** What can be done with a device: rename, mark known, open its page, wake, forget. */
function deviceMenu(device, refresh, { clientX = 0, clientY = 0 } = {}) {
  const run = async (name, body, done) => {
    const { ok } = await act(name, body);
    if (ok) {
      if (done) toast(done);
      refresh();
    }
  };
  openMenu({
    title: deviceName(device), x: clientX, y: clientY,
    items: [
      {
        icon: 'info', label: t('network.details'),
        onClick: () => deviceInfo(device, refresh),
      },
      {
        icon: 'pencil', label: t('common.rename'),
        onClick: async () => {
          const label = await askText({
            title: t('network.renameTitle'), label: t('network.renameTitle'), value: device.label || deviceName(device),
            action: t('common.save'), text: t('network.renameHint'), allowEmpty: true,
          });
          if (label !== null) {
            await act('renameDevice', { key: device.key, label });
            refresh();
          }
        },
      },
      device.isNew && { icon: 'check', label: t('network.markKnown'), onClick: () => run('markKnown', { keys: [device.key] }) },
      device.ip && {
        icon: 'globe', label: t('network.openPage'),
        // The phone opens the page itself: the PC would open it on its own screen.
        onClick: () => (onPc ? run('openDevicePage', { key: device.key }) : window.open(`http://${device.ip}/`, '_blank', 'noreferrer')),
      },
      !device.self && !device.online && { icon: 'wake', label: t('network.wake'), onClick: () => run('wake', { key: device.key }, t('network.woken')) },
      !device.self && {
        icon: 'trash', label: t('network.forget'), class: 'danger',
        onClick: async () => {
          if (await confirmAction({ title: t('network.forget'), text: t('network.forgetText'), action: t('network.forget'), danger: true })) {
            await act('forgetDevice', { key: device.key });
            refresh();
          }
        },
      },
    ],
  });
}

function matches(device) {
  if (filters.show === 'online' && !device.online) return false;
  if (filters.show === 'new' && !device.isNew) return false;
  const text = filters.text.trim().toLowerCase();
  if (!text) return true;
  return [deviceName(device), ...device.names, device.model, device.vendor, device.ip, device.mac].join(' ').toLowerCase().includes(text);
}

function autoChoice(minutes, refresh) {
  const select = h('select', {
    class: 'select', 'aria-label': t('network.auto'),
    onChange: async () => {
      await act('setAuto', { minutes: Number(select.value) });
      refresh();
    },
  }, [0, 1, 5, 15, 60].map((value) => h('option', { value, selected: value === minutes },
    value === 0 ? t('network.autoOff') : value === 60 ? t('network.autoHour') : t('network.autoEvery', { count: value }))));
  return h('label', { class: 'inline-field' }, h('span', {}, t('network.auto')), select);
}

function tailscaleBlock(tail, refresh) {
  let status;
  if (!tail.installed) status = t('tailscale.absent');
  else if (!tail.running && !tail.state && !tail.error) status = t('common.loading');
  else if (!tail.running) status = t('tailscale.stopped', { state: tail.state || tail.error || '?' });
  else status = t('tailscale.on', { tailnet: tail.tailnet || '' });
  const machines = [tail.self, ...(tail.peers || [])].filter(Boolean);
  return h('section', { class: 'block tailscale' },
    h('header', { class: 'block-head' },
      h('h2', {}, icon('tailscale'), t('tailscale.title')),
      h('span', { class: 'dim' }, status),
      button({ icon: 'refresh', title: t('tailscale.refresh'), class: 'ghost', onClick: async () => { await act('refreshTailscale'); refresh(); } })),
    tail.running && h('div', { class: 'list' }, machines.map((machine) => h('div', {
      class: `device static ${machine.online ? 'online' : 'offline'}`,
    },
    h('span', { class: 'device-icon' }, icon(/ios|android/i.test(machine.os) ? 'phone' : /windows|macos|linux/i.test(machine.os) ? 'desktop' : 'question'), h('i', { class: 'dot' })),
    h('span', { class: 'device-text' },
      h('b', {}, machine.name, machine.self && h('span', { class: 'badge' }, t('tailscale.thisPc')),
        machine.exitNode && h('span', { class: 'badge' }, t('tailscale.exitNode'))),
      h('small', {}, [machine.ips[0], machine.os, machine.dns].filter(Boolean).join(' · '))),
    h('span', { class: 'device-seen' }, machine.online ? t('network.online') : ago(machine.lastSeen)))),
      !tail.peers?.length && h('p', { class: 'dim' }, t('tailscale.none'))));
}

export function networkView(state, refresh) {
  const { network } = state;
  const online = network.devices.filter((device) => device.online).length;
  const fresh = network.devices.filter((device) => device.isNew).length;
  if (!searchField) {
    searchField = h('input', {
      class: 'field search', type: 'search', placeholder: t('network.search'), 'aria-label': t('network.search'),
      onInput: () => {
        filters.text = searchField.value;
        refresh({ local: true });
      },
    });
  }
  searchField.placeholder = t('network.search');
  const list = network.devices.filter(matches);
  const chip = (id, label) => h('button', {
    type: 'button', class: `chip ${filters.show === id ? 'on' : ''}`,
    onClick: () => {
      filters.show = id;
      refresh({ local: true });
    },
  }, label);
  return h('div', { class: 'page' },
    h('header', { class: 'page-head' },
      h('h1', {}, t('network.title')),
      h('div', { class: 'page-tools' },
        onPc && autoChoice(network.auto, refresh),
        button({
          icon: 'refresh', label: network.scanning ? t('network.scanning') : t('network.scan'), class: `primary ${network.scanning ? 'busy' : ''}`,
          disabled: network.scanning,
          onClick: () => act('scan'),
        }))),
    h('p', { class: 'summary' },
      t('network.counts', { count: online }),
      network.subnet && ` · ${t('network.subnet', { subnet: network.subnet })}`,
      ` · ${t('network.lastScan', { when: ago(network.lastScan) })}`),
    network.error && h('p', { class: 'error-line' }, icon('warning'), network.error),
    h('div', { class: 'filters' },
      chip('all', t('network.filterAll')),
      chip('online', t('network.filterOnline')),
      chip('new', `${t('network.filterNew')}${fresh ? ` (${fresh})` : ''}`),
      fresh > 0 && button({ icon: 'check', label: t('network.allKnown'), class: 'ghost small', onClick: async () => { await act('markKnown', { keys: 'all' }); refresh(); } }),
      searchField),
    h('div', { class: 'list devices' }, list.length ? list.map((device) => deviceRow(device, refresh)) : h('p', { class: 'dim empty' }, t('network.empty'))),
    tailscaleBlock(network.tailscale, refresh));
}

export { api };
