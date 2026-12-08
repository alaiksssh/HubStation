'use strict';
// The printer page: the state of the network printer and its toner, printing a file sent from the PC
// or a phone, and scanning to the scans folder. It speaks IPP (ipp.js) for the printer and eSCL (HTTP
// and XML, the "AirScan" of the scanners) for the scanner, so no driver and no maker's software is
// needed. The printer is found among the devices of the network scan that offer printing, and followed
// by its MAC address, since the box may give it a new IP address.

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const ipp = require('./ipp');
const parts = require('./printparts');

const FILE_LIMIT = 200 * 1024 * 1024;
const SLOW = 5 * 60e3; // Nobody looks and nothing runs: a look now and then, for the warnings.
const WATCHED = 20e3; // A page shows the printer.
const BUSY = 4e3; // A job or a scan runs.
const WATCH_FOR = 2 * 60e3; // How long a page counts as looking after it said so.
const ADD_FOR = 30 * 60e3; // How long "Add pages" stays offered after a scan.
const HISTORY = 12;
const PRINTER_ATTRS = [
  'printer-make-and-model', 'printer-name', 'printer-info', 'printer-state', 'printer-state-reasons', 'printer-state-message',
  'printer-is-accepting-jobs', 'marker-names', 'marker-colors', 'marker-levels', 'marker-low-levels', 'marker-types',
  'document-format-supported', 'sides-supported', 'print-color-mode-supported', 'media-ready', 'printer-more-info',
];
const COLORS = { RGB24: 'RGB24', Grayscale8: 'Grayscale8' };
const SCAN_FORMATS = ['pdf', 'jpg'];

/** One HTTP request: { status, headers, body }. */
function request(url, { method = 'GET', body = null, headers = {}, timeout = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = http.request({ host: u.hostname, port: u.port || 80, path: u.pathname + u.search, method, headers: body ? { ...headers, 'Content-Length': Buffer.byteLength(body) } : headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.setTimeout(timeout, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end(body || undefined);
  });
}

const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

class Printer {
  /**
   * `devices()` gives the devices of the network scan; `fixed` ("host:port") replaces the search, for the
   * checks and their fake printer; `enabled: false` keeps a check run away from the user's printer.
   * `toPdf(html)` lays a page out as a PDF (Electron's, in main.js). `notify(title, body)` warns on the PC.
   */
  constructor({ settings, devices = () => [], t, onChange = () => {}, notify = () => {}, toPdf = null, fixed = '', enabled = true, scansDir = '', now = Date.now }) {
    Object.assign(this, { settings, devices, t, onChange, notify, toPdf, now, enabled });
    this.fixed = fixed ? { ipp: `http://${fixed}/ipp/print`, escl: `http://${fixed}/eSCL`, ip: fixed.split(':')[0], name: '' } : null;
    this.defaultDir = scansDir || 'C:\\Scans';
    this.status = null; // What the printer said last, or { error }.
    this.scanner = null;
    this.caps = null; // The scanner's capabilities, read once per printer.
    this.capsOf = '';
    this.active = []; // Jobs the printer still holds.
    this.scanState = { busy: false, phase: '', pages: 0, error: '' };
    this.last = null; // { file, pages, at } of the last PDF scan, while pages may be added to it.
    this.scans = [];
    this.timer = null;
    this.watchUntil = 0;
    this.refreshing = null;
    this.printing = 0; // Jobs being sent.
  }

  get data() {
    const { data } = this.settings;
    data.scan = { color: 'RGB24', dpi: 300, format: 'pdf', dir: this.defaultDir, ...(data.scan || {}) };
    data.printJobs ||= [];
    data.printerNotified ||= [];
    return data;
  }

  get scanDir() {
    return this.data.scan.dir || this.defaultDir;
  }

  /** The devices of the network that offer printing, for the choice on the PC. */
  candidates() {
    return this.devices().filter((device) => (device.services || []).includes('printer') || device.kind === 'printer')
      .map((device) => ({ key: device.key, mac: device.mac, ip: device.ip, name: device.label || device.friendly || device.model || device.name || device.ip, online: device.online }));
  }

  /** Where the printer answers now: { ipp, escl, ip, name }, or null when none is known. */
  target() {
    if (!this.enabled) return null;
    if (this.fixed) return this.fixed;
    const chosen = this.data.printer;
    const list = this.candidates();
    let device = chosen ? list.find((item) => item.mac === chosen.mac) : null;
    if (!chosen && list.length) {
      // The first printer the network scan found becomes the one, until the user picks another.
      device = list.find((item) => item.online) || list[0];
      this.data.printer = { mac: device.mac, ip: device.ip, name: device.name };
      this.settings.save();
    }
    const ip = device?.ip || chosen?.ip;
    if (!ip) return null;
    if (chosen && device && device.ip && device.ip !== chosen.ip) {
      chosen.ip = device.ip;
      this.settings.save();
    }
    return { ipp: `http://${ip}:631/ipp/print`, escl: `http://${ip}/eSCL`, ip, name: device?.name || chosen?.name || ip };
  }

  /** The printer the user picked on the PC, by its MAC address. */
  choose(mac) {
    const device = this.candidates().find((item) => item.mac === mac);
    if (!device) throw new Error(this.t('printer.unknown'));
    this.data.printer = { mac: device.mac, ip: device.ip, name: device.name };
    this.status = null;
    this.scanner = null;
    this.caps = null;
    this.settings.save();
    this.onChange();
    return this.refresh();
  }

  start() {
    this.schedule(1500);
    this.listScans();
  }

  stop() {
    clearTimeout(this.timer);
    this.timer = null;
  }

  busy() {
    return this.printing > 0 || this.scanState.busy || this.active.length > 0 || this.status?.state === 'printing';
  }

  schedule(delay) {
    clearTimeout(this.timer);
    const next = delay ?? (this.busy() ? BUSY : this.now() < this.watchUntil ? WATCHED : SLOW);
    this.timer = setTimeout(() => this.refresh().finally(() => this.schedule()), next);
    this.timer.unref?.();
  }

  /** A page shows the printer: it is looked at more often for a while, and now if the last look is old. */
  watch() {
    this.watchUntil = this.now() + WATCH_FOR;
    if (!this.status || this.now() - (this.status.checked || 0) > 8e3) return this.refresh().then(() => true);
    this.schedule();
    return true;
  }

  /** Asks the printer and the scanner how they are. One look at a time. */
  refresh() {
    this.refreshing ||= this.look().finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  async look() {
    const target = this.target();
    const before = JSON.stringify([this.status, this.scanner, this.active]);
    if (!target) {
      this.status = null;
      this.scanner = null;
    } else {
      await Promise.all([this.lookPrinter(target), this.lookScanner(target)]);
      this.warn();
    }
    await this.listScans();
    if (JSON.stringify([this.status, this.scanner, this.active]) !== before) this.onChange();
    return true;
  }

  async lookPrinter(target) {
    try {
      const a = await ipp.printerAttributes(target.ipp, PRINTER_ATTRS);
      this.status = {
        reachable: true,
        checked: this.now(),
        model: String(a['printer-make-and-model'] || a['printer-info'] || target.name || ''),
        state: parts.stateName(a['printer-state']),
        reasons: parts.reasons(a['printer-state-reasons']),
        message: String(a['printer-state-message'] || ''),
        accepting: a['printer-is-accepting-jobs'] !== false,
        supplies: parts.supplies(a),
        formats: ipp.list(a['document-format-supported']).map(String),
        duplex: ipp.list(a['sides-supported']).includes('two-sided-long-edge'),
        color: ipp.list(a['print-color-mode-supported']).includes('color'),
        paper: String(ipp.list(a['media-ready'])[0] || ''),
        page: String(a['printer-more-info'] || ''),
      };
      await this.lookJobs(target);
    } catch (error) {
      this.status = { reachable: false, checked: this.now(), error: error.message, supplies: this.status?.supplies || [], reasons: [] };
      this.active = [];
    }
  }

  async lookJobs(target) {
    const now = await ipp.jobs(target.ipp, 'not-completed').catch(() => []);
    this.active = now.filter((job) => job['job-id']).map((job) => ({
      id: job['job-id'], name: String(job['job-name'] || ''), state: job['job-state'], user: String(job['job-originating-user-name'] || ''),
    }));
    const history = this.data.printJobs;
    const open = history.filter((job) => job.state < 7);
    if (!open.length) return;
    // Jobs HubStation sent that the printer no longer holds: their end (done, cancelled, stopped).
    const done = await ipp.jobs(target.ipp, 'completed').catch(() => []);
    let touched = false;
    for (const job of open) {
      const live = this.active.find((item) => item.id === job.id) || done.find((item) => item['job-id'] === job.id);
      const state = live ? (live.state ?? live['job-state']) : (this.now() - job.at > 10 * 60e3 ? 9 : job.state);
      if (state && state !== job.state) {
        job.state = state;
        touched = true;
      }
    }
    if (touched) this.settings.save();
  }

  async lookScanner(target) {
    try {
      const status = await request(`${target.escl}/ScannerStatus`, { timeout: 8000 });
      if (status.status !== 200) throw new Error(`HTTP ${status.status}`);
      if (this.capsOf !== target.escl || !this.caps) {
        const caps = await request(`${target.escl}/ScannerCapabilities`, { timeout: 8000 });
        if (caps.status === 200) {
          this.caps = parts.scannerCaps(caps.body.toString('utf8'));
          this.capsOf = target.escl;
        }
      }
      this.scanner = { reachable: true, ...parts.scannerStatus(status.body.toString('utf8')) };
    } catch (error) {
      this.scanner = { reachable: false, error: error.message };
    }
  }

  /**
   * Warns on the PC, once, when a cartridge gets low or the printer stops on a problem (no paper, jam,
   * open cover). The warnings given are kept in the settings, so a restart does not repeat them; a
   * warning that went away (new cartridge) may come again later.
   */
  warn() {
    if (!this.status?.reachable) return;
    const now = [];
    for (const supply of this.status.supplies) if (supply.isLow) now.push(`low:${supply.name}`);
    for (const reason of this.status.reasons) if (reason.level === 'error') now.push(`reason:${reason.name}`);
    const before = new Set(this.data.printerNotified);
    for (const key of now) {
      if (before.has(key)) continue;
      if (key.startsWith('low:')) {
        const supply = this.status.supplies.find((item) => `low:${item.name}` === key);
        this.notify(this.t('printer.notifyLowTitle'), this.t('printer.notifyLow', { name: this.supplyName(supply.name), level: supply.level }));
      } else {
        this.notify(this.t('printer.notifyProblemTitle'), this.reasonText(key.slice(7)));
      }
    }
    if (now.join('|') !== this.data.printerNotified.join('|')) {
      this.data.printerNotified = now;
      this.settings.save();
    }
  }

  supplyName(name) {
    const known = { BK: 'black', K: 'black', C: 'cyan', M: 'magenta', Y: 'yellow' };
    const id = known[String(name).toUpperCase()] || (/black|noir/i.test(name) ? 'black' : /cyan/i.test(name) ? 'cyan' : /magenta/i.test(name) ? 'magenta' : /yellow|jaune/i.test(name) ? 'yellow' : '');
    return id ? this.t(`printer.color.${id}`) : name;
  }

  reasonText(name) {
    const text = this.t(`printer.reason.${name}`);
    return text === `printer.reason.${name}` ? name : text;
  }

  // ------------------------------------------------------------ Printing

  /**
   * Prints a file sent by the PC page or a phone. PDF and JPEG go as they are; other pictures and
   * texts are laid out on A4 first. `options`: { copies, duplex, mono, pages } as the page sends them.
   */
  async print({ name, data, options = {}, from = '' }) {
    const target = this.target();
    if (!target) throw new Error(this.t('printer.none'));
    const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data || []);
    if (!bytes.length) throw new Error(this.t('printer.emptyFile'));
    if (bytes.length > FILE_LIMIT) throw new Error(this.t('printer.tooLarge'));
    const fileName = path.basename(String(name || 'document')).slice(0, 120) || 'document';
    const kind = parts.printKind(fileName, bytes);
    if (!kind) throw new Error(this.t('printer.unsupported', { name: fileName }));
    let pages = null;
    try {
      pages = parts.pageRanges(options.pages);
    } catch {
      throw new Error(this.t('printer.badPages'));
    }
    let body = bytes;
    let format = kind === 'jpeg' ? 'image/jpeg' : 'application/pdf';
    if (kind === 'image' || kind === 'text') {
      if (!this.toPdf) throw new Error(this.t('printer.unsupported', { name: fileName }));
      body = await this.toPdf(parts.layoutHtml(kind, fileName, bytes));
      format = 'application/pdf';
    }
    const formats = this.status?.formats || [];
    if (formats.length && !formats.includes(format)) {
      // A printer without PDF takes the picture of a photo, never a document.
      throw new Error(this.t('printer.formatRefused', { format }));
    }
    const copies = Math.max(1, Math.min(99, Number.parseInt(options.copies, 10) || 1));
    const job = {
      copies,
      sides: options.duplex ? 'two-sided-long-edge' : 'one-sided',
      color: options.mono ? 'monochrome' : undefined,
      pages: kind === 'jpeg' ? null : pages,
    };
    this.printing += 1;
    this.schedule(BUSY);
    try {
      const sent = await ipp.printJob(target.ipp, { data: body, format, name: fileName, user: from || 'HubStation', options: job });
      this.data.printJobs = [{ id: sent.id, name: fileName, from: from || '', at: this.now(), state: sent.state || 3, copies }, ...this.data.printJobs].slice(0, HISTORY);
      this.settings.save();
      return { id: sent.id };
    } finally {
      this.printing -= 1;
      this.onChange();
      this.refresh().finally(() => this.schedule());
    }
  }

  async cancel(id) {
    const target = this.target();
    if (!target) throw new Error(this.t('printer.none'));
    await ipp.cancelJob(target.ipp, Number(id));
    await this.refresh();
    return true;
  }

  // ------------------------------------------------------------ Scanning

  /** Remembers the scan options of the page: colour or grey, resolution, PDF or JPEG. */
  setScanOptions(patch = {}) {
    const scan = this.data.scan;
    if (COLORS[patch.color]) scan.color = patch.color;
    if ([150, 200, 300, 600].includes(Number(patch.dpi))) scan.dpi = Number(patch.dpi);
    if (SCAN_FORMATS.includes(patch.format)) scan.format = patch.format;
    if (typeof patch.dir === 'string' && path.isAbsolute(patch.dir)) scan.dir = patch.dir;
    this.settings.save();
    this.onChange();
    return true;
  }

  setPhase(phase, pages = this.scanState.pages) {
    this.scanState = { ...this.scanState, phase, pages };
    this.onChange();
  }

  /**
   * Scans what lies on the scanner: the feeder when paper is in it, else the glass. Each page comes as a
   * JPEG; a PDF scan puts them in one file. With `add`, the pages go at the end of the last PDF scan.
   * Returns the name of the file written.
   */
  async scan({ add = false, from = '' } = {}) {
    if (this.scanState.busy) throw new Error(this.t('printer.scanBusy'));
    const target = this.target();
    if (!target) throw new Error(this.t('printer.none'));
    const options = this.data.scan;
    const adding = add && this.last && this.now() - this.last.at < ADD_FOR && fs.existsSync(this.last.file) ? this.last : null;
    this.scanState = { busy: true, phase: 'starting', pages: 0, error: '', from };
    this.onChange();
    this.schedule(BUSY);
    try {
      const status = parts.scannerStatus((await request(`${target.escl}/ScannerStatus`, { timeout: 10000 })).body.toString('utf8'));
      if (status.state && status.state !== 'Idle') throw new Error(this.t('printer.scannerBusy'));
      const source = status.adf === 'ScannerAdfLoaded' ? 'Feeder' : 'Platen';
      const dpi = this.caps?.resolutions?.length && !this.caps.resolutions.includes(options.dpi)
        ? this.caps.resolutions.reduce((best, r) => (Math.abs(r - options.dpi) < Math.abs(best - options.dpi) ? r : best))
        : options.dpi;
      const created = await request(`${target.escl}/ScanJobs`, {
        method: 'POST', body: parts.scanSettings({ source, color: options.color, dpi, format: 'image/jpeg' }),
        headers: { 'Content-Type': 'text/xml' }, timeout: 20000,
      });
      if (created.status === 503 || created.status === 409) throw new Error(this.t('printer.scannerBusy'));
      if (created.status !== 201 || !created.headers.location) throw new Error(this.t('printer.scanFailed', { error: `HTTP ${created.status}` }));
      const job = new URL(created.headers.location, `${target.escl}/`).toString().replace(/\/$/, '');
      this.setPhase(source === 'Feeder' ? 'feeder' : 'glass');
      const pages = [];
      // The scanner gives one page per request; "not found" means there is none left. "Busy" means the
      // page is still being scanned: ask again shortly.
      for (let tries = 0; tries < 400;) {
        const next = await request(`${job}/NextDocument`, { timeout: 180000 });
        if (next.status === 200 && next.body.length) {
          pages.push(next.body);
          this.setPhase(source === 'Feeder' ? 'feeder' : 'glass', pages.length);
          if (source === 'Platen') break;
          continue;
        }
        if (next.status === 404 || next.status === 410) break;
        if (next.status === 503) {
          tries += 1;
          await wait(500);
          continue;
        }
        throw new Error(this.t('printer.scanFailed', { error: `HTTP ${next.status}` }));
      }
      // The glass gives one page; the job is closed so that the scanner is free again at once.
      if (source === 'Platen') request(job, { method: 'DELETE', timeout: 5000 }).catch(() => {});
      if (!pages.length) throw new Error(this.t('printer.scanEmpty'));
      this.setPhase('saving');
      const file = this.save(pages, { format: options.format, dpi, adding });
      this.scanState = { busy: false, phase: 'done', pages: pages.length, error: '', file: path.basename(file), added: Boolean(adding) };
      await this.listScans();
      return path.basename(file);
    } catch (error) {
      this.scanState = { busy: false, phase: 'error', pages: 0, error: /ECONNREFUSED|EHOSTUNREACH|timeout|ETIMEDOUT/.test(error.message) ? this.t('printer.scannerAway') : error.message };
      throw new Error(this.scanState.error);
    } finally {
      this.onChange();
      this.schedule();
    }
  }

  /** Writes the pages in the scans folder, as one PDF or one JPEG per page. Returns the (first) file. */
  save(pages, { format, dpi, adding }) {
    const dir = this.scanDir;
    fs.mkdirSync(dir, { recursive: true });
    const write = (file, data) => {
      // Written beside, then renamed: a half-written scan never shows in the folder.
      const part = `${file}.part`;
      fs.writeFileSync(part, data);
      fs.renameSync(part, file);
    };
    const free = (base, ext) => {
      let file = path.join(dir, `${base}${ext}`);
      for (let n = 2; fs.existsSync(file); n += 1) file = path.join(dir, `${base} (${n})${ext}`);
      return file;
    };
    if (format === 'jpg') {
      const base = parts.scanName(new Date(this.now()));
      const files = pages.map((page, at) => {
        const file = free(pages.length > 1 ? `${base} - ${at + 1}` : base, '.jpg');
        write(file, page);
        return file;
      });
      this.last = null;
      return files[0];
    }
    if (adding) {
      const all = [...adding.pages, ...pages];
      write(adding.file, parts.pdfFromJpegs(all, dpi));
      this.last = { file: adding.file, pages: all, at: this.now() };
      return adding.file;
    }
    const file = free(parts.scanName(new Date(this.now())), '.pdf');
    write(file, parts.pdfFromJpegs(pages, dpi));
    this.last = { file, pages, at: this.now() };
    return file;
  }

  /** The newest scans of the folder, for the page. */
  async listScans() {
    const dir = this.scanDir;
    let list = [];
    try {
      const names = (await fs.promises.readdir(dir)).filter((name) => parts.safeScanFile(name));
      list = (await Promise.all(names.map(async (name) => {
        try {
          const stat = await fs.promises.stat(path.join(dir, name));
          return stat.isFile() ? { name, size: stat.size, at: stat.mtimeMs } : null;
        } catch {
          return null;
        }
      }))).filter(Boolean).sort((a, b) => b.at - a.at).slice(0, 8);
    } catch {
      list = [];
    }
    if (JSON.stringify(list) !== JSON.stringify(this.scans)) {
      this.scans = list;
      this.onChange();
    }
    return list;
  }

  /** The full path of a scan the page names, or null: only files of the scans folder. */
  scanPath(name) {
    const safe = parts.safeScanFile(name);
    if (!safe) return null;
    const file = path.join(this.scanDir, safe);
    try {
      return fs.statSync(file).isFile() ? file : null;
    } catch {
      return null;
    }
  }

  /** What the pages show. `pc` adds what only the PC may see or change. */
  view({ pc = false } = {}) {
    const target = this.target();
    const scan = this.data.scan;
    const canAdd = Boolean(this.last && this.now() - this.last.at < ADD_FOR && scan.format === 'pdf');
    return {
      enabled: this.enabled,
      found: Boolean(target),
      name: target?.name || '',
      ip: target?.ip || '',
      status: this.status,
      scanner: this.scanner ? { ...this.scanner, feeder: Boolean(this.caps?.feeder) } : null,
      active: this.active,
      jobs: this.data.printJobs.map(({ id, name, from, at, state, copies }) => ({ id, name, from, at, state, copies })),
      scan: { ...this.scanState, canAdd, last: canAdd ? path.basename(this.last.file) : '' },
      scans: this.scans,
      options: { color: scan.color, dpi: scan.dpi, format: scan.format, resolutions: this.caps?.resolutions?.filter((r) => r >= 150) || [200, 300, 600] },
      ...(pc ? { dir: this.scanDir, candidates: this.fixed ? [] : this.candidates(), chosen: this.data.printer?.mac || '' } : {}),
    };
  }
}

module.exports = { Printer, request, FILE_LIMIT };
