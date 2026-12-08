// The printer page, on the PC and on the phone: the state of the printer and its toner, printing a
// file (dropped on the PC page, or chosen on the phone), the jobs, and scanning to the scans folder.
import {
  t, h, icon, button, toggle, act, toast, onPc, openSheet, openMenu, onHold, ago, shown,
} from './kit.js';

const STATE_PILL = { idle: 'ok', printing: 'ok', stopped: 'bad' };
// What the last print sheet chose, kept for the next file while the page lives.
const lastOptions = { copies: 1, duplex: false, mono: false, pages: '' };
// A page that keeps the printer page open asks the PC to look at the printer more often.
let watchTimer = null;

function supplyLabel(name) {
  const known = { BK: 'black', K: 'black', C: 'cyan', M: 'magenta', Y: 'yellow' };
  const id = known[String(name).toUpperCase()]
    || (/black|noir/i.test(name) ? 'black' : /cyan/i.test(name) ? 'cyan' : /magenta/i.test(name) ? 'magenta' : /yellow|jaune/i.test(name) ? 'yellow' : '');
  return id ? t(`printer.color.${id}`) : name;
}

function reasonText(name) {
  const key = `printer.reason.${name}`;
  const text = t(key);
  return text === key ? name : text;
}

const size = (bytes) => (bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} Mo` : `${Math.max(1, Math.round(bytes / 1024))} Ko`);

/** The state of the printer in one pill: ready, printing, stopped, or out of reach. */
function statePill(printer) {
  const { status } = printer;
  if (!status) return h('span', { class: 'pill' }, h('i', { class: 'dot' }), t('printer.state.looking'));
  if (!status.reachable) return h('span', { class: 'pill bad' }, h('i', { class: 'dot' }), t('printer.state.away'));
  const problem = status.reasons.some((reason) => reason.level === 'error');
  const state = problem ? 'stopped' : status.state;
  return h('span', { class: `pill ${STATE_PILL[state] || ''}` }, h('i', { class: 'dot' }), t(`printer.state.${state}`));
}

function suppliesBlock(status) {
  if (!status?.supplies?.length) return null;
  return h('section', { class: 'block' },
    h('header', { class: 'block-head' }, h('h2', {}, icon('toner'), t('printer.toner'))),
    h('div', { class: 'supplies' }, status.supplies.map((supply) => h('div', { class: `supply ${supply.isLow ? 'low' : ''}`, 'data-supply': supply.name },
      h('span', { class: 'supply-name' }, h('i', { class: 'supply-dot', style: { background: supply.color } }), supplyLabel(supply.name)),
      h('span', { class: 'supply-bar' }, h('i', { style: { width: `${supply.level ?? 0}%`, background: supply.color } })),
      h('b', { class: 'supply-level' }, supply.level === null ? '?' : `${supply.level} %`),
      supply.isLow && h('small', { class: 'supply-warn' }, icon('warning'), t('printer.low'))))));
}

function problemsBlock(status) {
  const reasons = status?.reasons || [];
  if (!reasons.length) return null;
  return h('section', { class: 'block problems' }, reasons.map((reason) => h('p', { class: reason.level === 'error' ? 'error-line' : 'warn-line', 'data-reason': reason.name },
    icon('warning'), reasonText(reason.name))));
}

// ---------------------------------------------------------------- Printing

/** Sends one file: through the main process on the PC, as the body of a request on the phone. */
async function sendFile(file, options) {
  if (onPc) {
    const data = new Uint8Array(await file.arrayBuffer());
    return act('printFile', { name: file.name, data, options });
  }
  const query = new URLSearchParams({
    name: file.name, copies: String(options.copies), duplex: options.duplex ? '1' : '0', mono: options.mono ? '1' : '0', pages: options.pages || '',
  });
  try {
    const response = await fetch(`/api/print?${query}`, { method: 'POST', headers: { 'X-Hub': '1', 'Content-Type': 'application/octet-stream' }, body: file });
    const data = await response.json();
    if ('error' in data) {
      toast(data.error, 'error');
      return { ok: false, error: data.error };
    }
    return { ok: true, value: data.value };
  } catch {
    toast(t('phone.offline'), 'error');
    return { ok: false };
  }
}

/** The sheet that asks how to print the files chosen or dropped, then sends them. */
function askPrint(files, printer) {
  const list = [...files];
  if (!list.length) return;
  const status = printer.status || {};
  const options = { ...lastOptions };
  const sheet = openSheet({ title: list.length > 1 ? t('printer.printMany', { count: list.length }) : t('printer.printOne'), className: 'print-sheet' });
  const anyPdf = list.some((file) => /\.pdf$/i.test(file.name) || file.type === 'application/pdf');
  const copies = h('input', {
    class: 'field copies', type: 'number', min: 1, max: 99, value: String(options.copies), inputmode: 'numeric', 'aria-label': t('printer.copies'),
    onInput: () => { options.copies = Math.max(1, Math.min(99, Number.parseInt(copies.value, 10) || 1)); },
  });
  const pages = h('input', {
    class: 'field', type: 'text', value: options.pages, placeholder: t('printer.pagesHint'), inputmode: 'numeric', 'aria-label': t('printer.pages'),
    onInput: () => { options.pages = pages.value; },
  });
  const go = button({
    icon: 'printer', label: t('printer.print'), class: 'primary',
    onClick: async () => {
      go.disabled = true;
      go.classList.add('busy');
      Object.assign(lastOptions, options);
      let sent = 0;
      for (const file of list) {
        const { ok } = await sendFile(file, options);
        if (ok) sent += 1;
      }
      sheet.close();
      if (sent) toast(t('printer.sent', { count: sent }));
    },
  });
  sheet.body.append(
    h('ul', { class: 'print-files' }, list.map((file) => h('li', {}, icon('file'), h('span', {}, file.name), h('small', { class: 'dim' }, size(file.size))))),
    h('div', { class: 'print-options' },
      h('label', { class: 'inline-field' }, h('span', {}, t('printer.copies')), copies),
      status.duplex !== false && toggle({ label: t('printer.duplex'), checked: options.duplex, onChange: (on) => { options.duplex = on; } }),
      status.color !== false && toggle({ label: t('printer.mono'), checked: options.mono, onChange: (on) => { options.mono = on; } }),
      anyPdf && h('label', { class: 'inline-field' }, h('span', {}, t('printer.pages')), pages)),
    h('div', { class: 'sheet-actions' }, button({ label: t('common.cancel'), onClick: () => sheet.close() }), go));
}

function printBlock(printer) {
  const input = h('input', {
    type: 'file', multiple: true, hidden: true, accept: '.pdf,.jpg,.jpeg,.png,.gif,.webp,.bmp,.txt,.md,.csv,.log,application/pdf,image/*,text/plain',
    onChange: () => {
      askPrint(input.files, printer);
      input.value = '';
    },
  });
  const zone = h('button', {
    type: 'button', class: 'drop-zone', 'data-drop': 'print',
    onClick: () => input.click(),
  }, icon('upload'), h('b', {}, t(onPc ? 'printer.dropPc' : 'printer.dropPhone')), h('small', { class: 'dim' }, t('printer.formats')), input);
  return h('section', { class: 'block' },
    h('header', { class: 'block-head' }, h('h2', {}, icon('printer'), t('printer.printTitle'))),
    zone);
}

const JOB_STATES = { 3: 'waiting', 4: 'held', 5: 'printing', 6: 'stopped', 7: 'cancelled', 8: 'aborted', 9: 'done' };

function jobsBlock(printer, refresh) {
  const mine = new Set(printer.jobs.map((job) => job.id));
  const others = printer.active.filter((job) => !mine.has(job.id));
  const activeIds = new Set(printer.active.map((job) => job.id));
  const rows = [
    ...printer.jobs.map((job) => ({ ...job, live: activeIds.has(job.id) })),
    ...others.map((job) => ({ id: job.id, name: job.name, from: job.user, at: 0, state: job.state, live: true })),
  ];
  if (!rows.length) return null;
  return h('section', { class: 'block' },
    h('header', { class: 'block-head' }, h('h2', {}, icon('list'), t('printer.jobs'))),
    h('div', { class: 'list' }, rows.map((job) => {
      const state = JOB_STATES[job.state] || 'waiting';
      return h('div', { class: `device static ${job.live ? 'online' : 'offline'}`, 'data-job': job.id },
        h('span', { class: 'device-icon' }, icon('file')),
        h('span', { class: 'device-text' },
          h('b', {}, job.name || t('printer.noName')),
          h('small', {}, shown(t(`printer.job.${state}`), job.from, job.at && ago(job.at), job.copies > 1 && t('printer.copiesCount', { count: job.copies })).join(' · '))),
        h('span', { class: 'device-actions' }, job.live && job.state < 7 && button({
          icon: 'close', title: t('printer.cancelJob'), class: 'ghost danger',
          onClick: async () => {
            await act('printCancel', { id: job.id });
            refresh();
          },
        })));
    })));
}

// ---------------------------------------------------------------- Scanning

function choice(current, values, label, onPick) {
  return h('div', { class: 'filters scan-choice', role: 'group', 'aria-label': label }, values.map(([value, text]) => h('button', {
    type: 'button', class: `chip ${current === value ? 'on' : ''}`, 'aria-pressed': String(current === value), onClick: () => onPick(value),
  }, text)));
}

function scanLine(printer) {
  const { scanner, scan } = printer;
  if (scan.busy) {
    const phase = scan.phase || 'starting';
    return h('p', { class: 'scan-progress' }, h('span', { class: 'spinner' }), t(`printer.phase.${phase}`, { count: scan.pages }));
  }
  if (scan.phase === 'error' && scan.error) return h('p', { class: 'error-line' }, icon('warning'), scan.error);
  if (!scanner) return h('p', { class: 'dim' }, t('printer.state.looking'));
  if (!scanner.reachable) return h('p', { class: 'error-line' }, icon('warning'), t('printer.scannerAway'));
  if (scanner.state && scanner.state !== 'Idle') return h('p', { class: 'warn-line' }, icon('info'), t('printer.scannerBusy'));
  const loaded = scanner.adf === 'ScannerAdfLoaded';
  return h('p', { class: 'scan-source', 'data-source': loaded ? 'feeder' : 'glass' }, icon(loaded ? 'file' : 'scan'), t(loaded ? 'printer.fromFeeder' : 'printer.fromGlass'));
}

async function startScan(add, refresh) {
  const { ok, value } = await act('scanStart', { add });
  if (ok) toast(t(add ? 'printer.scanAdded' : 'printer.scanSaved', { name: value }));
  refresh();
}

function scanBlock(printer, refresh) {
  const { options, scan } = printer;
  const set = async (patch) => {
    await act('scanOptions', patch);
    refresh();
  };
  const busy = scan.busy;
  return h('section', { class: 'block scan-block' },
    h('header', { class: 'block-head' }, h('h2', {}, icon('scan'), t('printer.scanTitle'))),
    h('div', { class: 'scan-options' },
      choice(options.color, [['RGB24', t('printer.colorScan')], ['Grayscale8', t('printer.greyScan')]], t('printer.colorScan'), (color) => set({ color })),
      choice(options.dpi, options.resolutions.map((dpi) => [dpi, `${dpi} ppp`]), t('printer.resolution'), (dpi) => set({ dpi })),
      choice(options.format, [['pdf', 'PDF'], ['jpg', 'JPG']], t('printer.format'), (format) => set({ format }))),
    scanLine(printer),
    h('div', { class: 'scan-actions' },
      button({ icon: 'scan', label: t('printer.scan'), class: `primary big ${busy ? 'busy' : ''}`, disabled: busy || !printer.scanner?.reachable, 'data-action': 'scan', onClick: () => startScan(false, refresh) }),
      scan.canAdd && !busy && button({ icon: 'plus', label: t('printer.addPages'), 'data-action': 'add', title: scan.last, onClick: () => startScan(true, refresh) })),
    scan.canAdd && !busy && h('small', { class: 'dim' }, t('printer.addHint', { name: scan.last })));
}

function scanRow(file) {
  const open = () => act('openScan', { name: file.name });
  const menu = (event) => openMenu({
    title: file.name, x: event.clientX, y: event.clientY,
    items: [
      { icon: 'open', label: t('printer.openScan'), onClick: open },
      { icon: 'folder', label: t('printer.showScan'), onClick: () => act('showScan', { name: file.name }) },
    ],
  });
  const inside = [
    h('span', { class: 'device-icon' }, icon('file')),
    h('span', { class: 'device-text' }, h('b', {}, file.name), h('small', {}, `${ago(file.at)} · ${size(file.size)}`)),
    h('span', { class: 'device-go' }, icon(onPc ? 'open' : 'download')),
  ];
  if (!onPc) {
    // On the phone the file opens in the browser, which can keep or share it.
    return h('a', { class: 'device online', href: `/api/scans/${encodeURIComponent(file.name)}`, target: '_blank', rel: 'noopener', 'data-scan': file.name }, inside);
  }
  const row = h('button', { type: 'button', class: 'device online', 'data-scan': file.name, onClick: open }, inside);
  onHold(row, menu);
  return row;
}

function scansBlock(printer, refresh) {
  return h('section', { class: 'block' },
    h('header', { class: 'block-head' }, h('h2', {}, icon('folder'), t('printer.scans')),
      onPc && button({ icon: 'folder', label: t('printer.openDir'), class: 'ghost small', onClick: () => act('showScan', { name: '' }) })),
    onPc && h('p', { class: 'dim scan-dir' }, t('printer.dir', { dir: printer.dir }), ' ',
      button({ label: t('printer.changeDir'), class: 'ghost small', onClick: async () => { await act('chooseScanDir'); refresh(); } })),
    printer.scans.length ? h('div', { class: 'list' }, printer.scans.map(scanRow)) : h('p', { class: 'dim' }, t('printer.noScans')));
}

// ---------------------------------------------------------------- The page

function choosePrinter(printer, refresh) {
  if (!onPc || printer.candidates.length < 2) return null;
  const select = h('select', {
    class: 'select', 'aria-label': t('printer.which'),
    onChange: async () => {
      await act('choosePrinter', { mac: select.value });
      refresh();
    },
  }, printer.candidates.map((item) => h('option', { value: item.mac, selected: item.mac === printer.chosen }, `${item.name} (${item.ip})`)));
  return h('label', { class: 'inline-field' }, h('span', {}, t('printer.which')), select);
}

export function printerView(state, refresh) {
  const printer = state.printer;
  // Looked at more often while this page stays open.
  clearInterval(watchTimer);
  watchTimer = setInterval(() => {
    if (document.querySelector('[data-page="printer"]')) act('printerWatch');
    else clearInterval(watchTimer);
  }, 60e3);
  if (!printerView.watched || Date.now() - printerView.watched > 30e3) {
    printerView.watched = Date.now();
    act('printerWatch');
  }
  const head = h('header', { class: 'page-head' },
    h('h1', {}, t('nav.printer')),
    printer.found && h('div', { class: 'page-tools' },
      statePill(printer),
      button({ icon: 'refresh', title: t('printer.refresh'), class: 'ghost', onClick: async (event) => {
        event.currentTarget.classList.add('busy');
        await act('printerRefresh');
        refresh();
      } })));
  if (!printer.found) {
    return h('div', { class: 'page', 'data-page': 'printer' }, head,
      h('section', { class: 'block empty' }, icon('printer'), h('p', {}, t(printer.enabled ? 'printer.none' : 'printer.off')),
        printer.enabled && h('p', { class: 'dim' }, t('printer.noneHint'))));
  }
  const status = printer.status;
  const page = h('div', { class: 'page', 'data-page': 'printer' },
    head,
    h('p', { class: 'dim printer-name' }, shown(status?.model || printer.name, printer.ip).join(' · ')),
    choosePrinter(printer, refresh),
    problemsBlock(status),
    suppliesBlock(status),
    printBlock(printer),
    jobsBlock(printer, refresh),
    scanBlock(printer, refresh),
    scansBlock(printer, refresh));
  if (onPc) {
    // The whole page takes dropped files, not only the box.
    page.addEventListener('dragover', (event) => {
      if (![...event.dataTransfer.types].includes('Files')) return;
      event.preventDefault();
      page.classList.add('dropping');
    });
    page.addEventListener('dragleave', (event) => {
      if (event.target === page || !page.contains(event.relatedTarget)) page.classList.remove('dropping');
    });
    page.addEventListener('drop', (event) => {
      event.preventDefault();
      page.classList.remove('dropping');
      if (event.dataTransfer.files.length) askPrint(event.dataTransfer.files, printer);
    });
  }
  return page;
}
