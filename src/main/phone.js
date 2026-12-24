// The one door of the phone: a small web server, turned on in HubStation. A phone pairs once, with
// the code (or the QR code) shown on the PC, and keeps a token in a cookie. With it, the phone reaches
// HubStation's page and, under /t/<tool>/, the phone page of each tool, which HubStation relays to
// the tool's own server on 127.0.0.1 with the tool's key (tools.js). The tools never face the network.
//
// Only requests from a private network are answered: the home network, or Tailscale (100.64.0.0/10)
// from outside. A port opened on the box would expose everything to anyone, so a public address gets
// nothing, not even the pairing page.
const http = require('node:http');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { randomBytes, randomInt, createHash, timingSafeEqual } = require('node:crypto');
const { isLan } = require('./netparts');

const DEFAULT_PORT = 47800;
const COOKIE = 'hubstation';
const COOKIE_DAYS = 400; // The longest a browser keeps a cookie.
const CODE_TRIES = 5; // Wrong pairing codes before the code changes.
// The pairing code changes every minute, so a code seen on the screen is soon worth nothing. The one
// before still works for a few seconds: the minute may end while it is being typed.
const CODE_LIFE = 60e3;
const CODE_GRACE = 15e3;
const SEEN_EVERY = 60e3; // How often the last visit of a phone is written down.
const BODY_LIMIT = 64 * 1024;
const MAX_DEVICES = 20;
const PING_EVERY = 25e3; // Keeps the stream of changes open through phones and proxies.

// What the phone page may load: its own files, the shared modules and the icons. Paths are relative to src/.
const STATIC_DIRS = ['ui/app/', 'ui/tools/', 'shared/'];
const STATIC_FILES = ['ui/icons.js', 'ui/icon.png', 'ui/phone.html'];
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.json': 'application/json', '.webmanifest': 'application/manifest+json',
};
const PAGE_POLICY = "default-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";
// What a phone may ask; the rest (the phone access itself, the settings) is the PC's.
const PHONE_ACTIONS = ['scan', 'renameDevice', 'markKnown', 'forgetDevice', 'wake', 'launchTool', 'refreshTailscale',
  'printerWatch', 'printerRefresh', 'printCancel', 'scanStart', 'scanOptions'];
// The largest file a phone may send to the printer.
const PRINT_LIMIT = 200 * 1024 * 1024;
const SCAN_TYPES = { '.pdf': 'application/pdf', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg' };
// Headers a phone sends that the tool must not get: the hub's cookie, and what would let a phone
// pretend to be HubStation.
const DROPPED = ['cookie', 'host', 'x-hub-key', 'x-hub-device', 'x-hub-name', 'x-hub-prefix', 'connection', 'keep-alive'];

const WARM_FOR = 14 * 86400e3; // A tool no phone opened for two weeks is no longer started ahead.
const PAGE_LIMIT = 1024 * 1024; // A tool's page is a small shell; anything larger is not one.
// The switcher of tools that HubStation adds to every tool's page (ui/app/switcher.js). Both files
// come from HubStation's own address, which the tools' page policy ('self') allows.
const SWITCHER = '<link rel="stylesheet" href="/ui/app/switcher.css"><script type="module" src="/ui/app/switcher.js"></script>';

/** A tool's page with the switcher of tools, before the end of its body (or at its end). */
function withSwitcher(html) {
  const at = html.toLowerCase().lastIndexOf('</body>');
  return at < 0 ? html + SWITCHER : html.slice(0, at) + SWITCHER + html.slice(at);
}

const hashOf = (token) => createHash('sha256').update(token).digest();
const sameText = (a, b) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
};

/** Whether `ip` (as Node gives it) belongs to a private network: home, link, loopback or Tailscale. */
function isPrivate(ip) {
  const text = String(ip || '').toLowerCase();
  const v4 = text.replace(/^::ffff:/, '');
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(v4)) {
    const [a, b] = v4.split('.').map(Number);
    return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
      || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
  }
  return text === '::1' || /^f[cd][0-9a-f]{2}:/.test(text) || /^fe[89ab][0-9a-f]:/.test(text);
}

/** This PC's own IPv4 addresses on its networks (not loopback). */
function ownAddresses(interfaces = os.networkInterfaces()) {
  // Node gave the family as 4 instead of 'IPv4' for a while.
  return Object.values(interfaces).flat()
    .filter((item) => item && !item.internal && (item.family === 'IPv4' || item.family === 4)).map((item) => item.address);
}

/**
 * How a phone reaches the PC: 'tailscale' when its request comes from a Tailscale address (100.64/10),
 * or from this PC's own home address: Tailscale on Windows may carry the home address to an away
 * phone by opening the connection itself. A phone on the home Wi-Fi has an address of its own.
 */
function viaOf(ip, own = []) {
  const v4 = String(ip || '').toLowerCase().replace(/^::ffff:/, '');
  const [a, b] = v4.split('.').map(Number);
  return (a === 100 && b >= 64 && b <= 127) || own.includes(v4) ? 'tailscale' : 'home';
}

/** The kind of phone, from its browser's description, to name it on the PC. */
function deviceKind(agent = '') {
  if (/iPhone/i.test(agent)) return 'iphone';
  if (/iPad/i.test(agent)) return 'ipad';
  if (/Android/i.test(agent)) return 'android';
  return 'other';
}

/** The addresses a phone can use to reach this PC, home network first, then Tailscale. */
function addresses(port, interfaces = os.networkInterfaces()) {
  const found = [];
  for (const [name, list] of Object.entries(interfaces)) {
    if (/vEthernet|VirtualBox|VMware|WSL|Hyper-V/i.test(name)) continue;
    for (const item of list || []) {
      if (item.family !== 'IPv4' && item.family !== 4) continue;
      if (item.internal || !isPrivate(item.address) || item.address.startsWith('169.254.')) continue;
      const tailscale = /^100\./.test(item.address);
      found.push({ name, url: `http://${item.address}:${port}`, tailscale });
    }
  }
  return found.sort((a, b) => Number(a.tailscale) - Number(b.tailscale));
}

/** A file of the app as a response: its type, and the bytes. */
function readStatic(file) {
  const type = TYPES[path.extname(file).toLowerCase()];
  if (!type) return null;
  try {
    return { type, body: fs.readFileSync(file) };
  } catch {
    return null;
  }
}

class Phone {
  /**
   * `state(device)` gives what the phone page shows; `actions` holds what the PC does too;
   * `tools` finds the link of each tool; `onChange` tells the PC page that this access changed.
   */
  constructor({ settings, tools, state, actions, hello, t, printer = null, onChange = () => {}, onMet = () => {}, listen = null, now = Date.now }) {
    Object.assign(this, { settings, tools, state, actions, hello, t, printer, onChange, onMet, now });
    this.met = new Map(); // Device id -> what was last said of it to `onMet`.
    this.listen = listen || ((server, port) => new Promise((resolve, reject) => {
      server.once('error', reject);
      // HUBSTATION_PHONE_HOST keeps a check run on this PC only: no port opened to the network.
      server.listen(port, process.env.HUBSTATION_PHONE_HOST || '0.0.0.0', () => {
        server.off('error', reject);
        resolve();
      });
    }));
    this.server = null;
    this.error = '';
    this.streams = new Set(); // { res, device } of the open streams of changes.
    this.tries = 0;
    this.code = '';
    this.previous = null; // { code, until }: the code before, while it may still be typed.
    this.codeTimer = null;
    this.newCode();
    this.ping = null;
    this.source = path.join(__dirname, '..');
  }

  get data() {
    const { data } = this.settings;
    data.phone ||= {};
    data.phone.devices ||= [];
    if (!Number.isInteger(data.phone.port)) data.phone.port = DEFAULT_PORT;
    return data.phone;
  }

  /** What the PC page shows. The tokens never leave this file. */
  view() {
    const { on, port, devices } = this.data;
    return {
      on: Boolean(on),
      running: Boolean(this.server),
      port,
      error: this.error,
      code: this.code,
      codeEnds: this.codeEnds,
      codeLife: CODE_LIFE,
      addresses: this.server ? addresses(port) : [],
      devices: devices.map(({ id, kind, name, added, seen }) => ({ id, kind, name: name || '', added, seen })),
    };
  }

  /**
   * A new pairing code: every minute, after each pairing, after too many wrong ones, or when the user
   * asks. Only the change of each minute (`grace`) leaves the code before usable for a few seconds.
   */
  newCode({ grace = false } = {}) {
    this.previous = grace && this.code ? { code: this.code, until: this.now() + CODE_GRACE } : null;
    this.code = String(randomInt(0, 1e6)).padStart(6, '0');
    this.codeEnds = this.now() + CODE_LIFE;
    this.tries = 0;
    clearTimeout(this.codeTimer);
    this.codeTimer = null;
    if (!this.server) return;
    this.codeTimer = setTimeout(() => {
      this.newCode({ grace: true });
      this.onChange();
    }, CODE_LIFE);
    this.codeTimer.unref?.();
  }

  /** Starts the server if the settings say so. A taken port is shown on the PC. */
  async start() {
    if (this.server || !this.data.on) return;
    const server = http.createServer((req, res) => {
      this.handle(req, res).catch((error) => {
        console.error('Phone request failed:', error.message);
        if (!res.headersSent) this.json(res, 500, { error: error.message });
        else res.destroy();
      });
    });
    // Phones keep connections open; they must not hold the app when it quits.
    server.keepAliveTimeout = 10e3;
    try {
      await this.listen(server, this.data.port);
      this.server = server;
      this.error = '';
      this.ping = setInterval(() => this.broadcast('ping'), PING_EVERY);
      this.ping.unref?.();
      this.newCode();
    } catch (error) {
      this.error = error.code === 'EADDRINUSE' ? this.t('phone.portTaken', { port: this.data.port }) : error.message;
      server.close();
    }
  }

  async stop() {
    clearInterval(this.ping);
    this.ping = null;
    clearTimeout(this.codeTimer);
    this.codeTimer = null;
    for (const { res } of this.streams) res.end();
    this.streams.clear();
    const { server } = this;
    this.server = null;
    if (!server) return;
    await new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  }

  /** On or off, from the PC. */
  async setOn(on) {
    this.data.on = Boolean(on);
    this.settings.save();
    if (on) {
      await this.start();
    } else {
      await this.stop();
      this.error = '';
    }
    this.onChange();
  }

  /** A phone that may no longer come in: its token stops working at once, for every tool too. */
  forget(id) {
    this.data.devices = this.data.devices.filter((device) => device.id !== id);
    for (const stream of [...this.streams]) {
      if (stream.device !== id) continue;
      stream.res.end();
      this.streams.delete(stream);
    }
    this.settings.save();
    this.onChange();
  }

  rename(id, name) {
    const device = this.data.devices.find((item) => item.id === id);
    if (!device) throw new Error(this.t('phone.unknownDevice'));
    device.name = String(name || '').trim().slice(0, 40);
    this.settings.save();
    this.onChange();
  }

  /** Something changed: the phones read the state again, once for many changes. */
  changed() {
    if (this.changeTimer || !this.streams.size) return;
    this.changeTimer = setTimeout(() => {
      this.changeTimer = null;
      this.broadcast('changed');
    }, 250);
    this.changeTimer.unref?.();
  }

  broadcast(event, data = {}) {
    for (const stream of this.streams) stream.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  /** The phone behind a request, from its cookie, or null. */
  deviceOf(req) {
    const cookie = String(req.headers.cookie || '').split(';').map((part) => part.trim())
      .find((part) => part.startsWith(`${COOKIE}=`));
    if (!cookie) return null;
    const token = cookie.slice(COOKIE.length + 1);
    if (!/^[\w-]{20,100}$/.test(token)) return null;
    const hash = hashOf(token);
    const device = this.data.devices.find((item) => {
      const kept = Buffer.from(item.hash || '', 'hex');
      return kept.length === hash.length && timingSafeEqual(kept, hash);
    }) || null;
    if (device && this.now() - (device.seen || 0) > SEEN_EVERY) {
      device.seen = this.now();
      this.settings.save();
    }
    return device;
  }

  /**
   * Tells the network page which device of the home network a paired phone is: it comes from an address
   * there, and HubStation knows its kind and the name the user gave it.
   */
  meet(req, device) {
    const ip = String(req.socket.remoteAddress || '').replace(/^::ffff:/i, '');
    if (!isLan(ip) || viaOf(ip, ownAddresses()) !== 'home') return;
    const model = { iphone: 'iPhone', ipad: 'iPad', android: 'Android' }[device.kind] || '';
    const key = `${ip} ${device.name} ${model}`;
    if (this.met.get(device.id) === key || !(device.name || model)) return;
    this.met.set(device.id, key);
    this.onMet(ip, { friendly: device.name, sure: Boolean(device.name), model });
  }

  /**
   * Starts the tools the phones used lately (WARM_FOR) in the background as soon as HubStation's page opens
   * on a phone, so that a tap on their tile finds them ready. They quit by themselves when nobody comes.
   * Only tools that already started that way: an old version would show its window on the PC.
   */
  warmTools() {
    for (const [id, at] of Object.entries(this.data.served || {})) {
      if (this.now() - at < WARM_FOR) Promise.resolve(this.tools.serve(id)).catch((error) => console.error(`Cannot start ${id}:`, error.message));
    }
  }

  /** Pairs a phone with the code shown on the PC. Returns its token. */
  pair(code, agent) {
    const before = this.previous && this.now() < this.previous.until ? this.previous.code : '';
    if (!/^\d{6}$/.test(String(code)) || !(sameText(code, this.code) || (before && sameText(code, before)))) {
      this.tries += 1;
      if (this.tries >= CODE_TRIES) {
        this.newCode();
        this.onChange();
      }
      throw new Error(this.t('phone.wrongCode'));
    }
    const token = randomBytes(32).toString('base64url');
    const device = {
      id: randomBytes(8).toString('hex'),
      kind: deviceKind(agent),
      name: '',
      hash: hashOf(token).toString('hex'),
      added: this.now(),
      seen: this.now(),
    };
    // The oldest phones go first when there are too many.
    this.data.devices = [...this.data.devices, device].slice(-MAX_DEVICES);
    this.newCode();
    this.settings.save();
    this.onChange();
    return token;
  }

  json(res, status, data, headers = {}) {
    const body = JSON.stringify(data);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Length': Buffer.byteLength(body),
      ...headers,
    });
    res.end(body);
  }

  redirect(res, location) {
    res.writeHead(302, { Location: location, 'Cache-Control': 'no-store' });
    res.end();
  }

  async readBody(req) {
    let size = 0;
    const chunks = [];
    for await (const chunk of req) {
      size += chunk.length;
      if (size > BODY_LIMIT) throw new Error('Too large');
      chunks.push(chunk);
    }
    return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
  }

  /** A file of src/, if the phone may load it. */
  sendStatic(req, res, relative, headers = {}) {
    const file = readStatic(path.join(this.source, relative));
    if (!file) return this.json(res, 404, { error: 'Not found' });
    res.writeHead(200, { 'Content-Type': file.type, 'Content-Length': file.body.length, 'Cache-Control': 'no-cache', ...headers });
    res.end(req.method === 'HEAD' ? undefined : file.body);
    return undefined;
  }

  /** The manifest that lets the phone keep HubStation on its home screen, as an app. */
  sendManifest(res) {
    return this.json(res, 200, {
      name: 'HubStation', short_name: 'HubStation', start_url: '/', scope: '/', display: 'standalone',
      background_color: '#161618', theme_color: '#161618',
      icons: [{ src: '/ui/icon.png', sizes: '512x512', type: 'image/png', purpose: 'any' }],
    }, { 'Content-Type': 'application/manifest+json', 'Cache-Control': 'no-cache' });
  }

  /**
   * A request of a tool's phone page, sent on to the tool with its key and the phone's id. The tool
   * sees the phone as `x-hub-device`, to keep a PIN lock per phone. A stopped tool is started in the
   * background first (tools.serve), and the request waits for it.
   */
  async relay(req, res, device, id, rest) {
    const wantsPage = (req.method === 'GET' || req.method === 'HEAD') && /text\/html/.test(String(req.headers.accept || ''));
    const link = this.tools.link(id) || await this.tools.serve(id);
    if (link?.background && this.now() - (this.data.served?.[id] || 0) > SEEN_EVERY) {
      this.data.served = { ...this.data.served, [id]: this.now() };
      this.settings.save();
    }
    // The phone left while the tool was starting.
    if (res.destroyed) return undefined;
    if (!link) {
      if (wantsPage) return this.redirect(res, `/?open=${encodeURIComponent(id)}`);
      return this.json(res, 503, { error: this.t('tool.notRunning') });
    }
    const headers = {};
    for (const [name, value] of Object.entries(req.headers)) if (!DROPPED.includes(name)) headers[name] = value;
    Object.assign(headers, {
      host: `127.0.0.1:${link.port}`,
      'x-hub-key': link.key,
      'x-hub-device': device.id,
      'x-hub-name': encodeURIComponent(device.name || device.kind),
      'x-hub-prefix': `/t/${id}/`,
    });
    const upstream = http.request({ host: '127.0.0.1', port: link.port, method: req.method, path: rest, headers }, (answer) => {
      const back = { ...answer.headers };
      // A tool must not set cookies on HubStation's address.
      delete back['set-cookie'];
      // The tool's page gets the switcher of tools; its other files go through untouched.
      // A compressed page is left as it is: the tools send theirs plain.
      if (answer.statusCode === 200 && req.method === 'GET' && !back['content-encoding'] && /^text\/html/i.test(String(back['content-type'] || ''))) {
        const chunks = [];
        let size = 0;
        answer.on('data', (chunk) => {
          size += chunk.length;
          if (size <= PAGE_LIMIT) chunks.push(chunk);
        });
        answer.on('end', () => {
          const body = size <= PAGE_LIMIT ? withSwitcher(Buffer.concat(chunks).toString('utf8')) : '';
          // The page is sent again in one piece, with its new length: the tool's way of sending it goes.
          delete back['transfer-encoding'];
          delete back.etag;
          res.writeHead(size <= PAGE_LIMIT ? 200 : 502, { ...back, 'content-length': Buffer.byteLength(body) });
          res.end(body);
        });
        answer.on('error', () => res.destroy());
        return;
      }
      res.writeHead(answer.statusCode || 502, back);
      answer.pipe(res);
      answer.on('error', () => res.destroy());
    });
    upstream.on('error', (error) => {
      if (res.headersSent) res.destroy();
      else this.json(res, 502, { error: this.t('tool.notAnswering', { error: error.code || error.message }) });
    });
    // A phone that leaves (a video seeks, a page closes) stops the tool's answer at once.
    res.on('close', () => upstream.destroy());
    req.pipe(upstream);
    return undefined;
  }

  /**
   * A file a phone sends to the printer: its bytes as the body, its name and the options in the address.
   * The same X-Hub header as the actions keeps other sites from printing through the phone.
   */
  async receivePrint(req, res, url, device) {
    if (req.headers['x-hub'] !== '1' || !this.printer) return this.json(res, 403, { error: this.t('main.denied') });
    try {
      const declared = Number(req.headers['content-length'] || 0);
      if (declared > PRINT_LIMIT) throw new Error(this.t('printer.tooLarge'));
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > PRINT_LIMIT) throw new Error(this.t('printer.tooLarge'));
        chunks.push(chunk);
      }
      const q = url.searchParams;
      const value = await this.printer.print({
        name: q.get('name') || 'document',
        data: Buffer.concat(chunks),
        options: { copies: q.get('copies'), duplex: q.get('duplex') === '1', mono: q.get('mono') === '1', pages: q.get('pages') || '' },
        from: device.name || this.t(`phone.kind.${device.kind}`),
      });
      return this.json(res, 200, { value });
    } catch (error) {
      if (!res.headersSent) return this.json(res, 200, { error: error.message || String(error) });
      return undefined;
    }
  }

  /** A scan of the scans folder, to open or keep on the phone. */
  sendScan(req, res, encoded) {
    let name = '';
    try {
      name = decodeURIComponent(encoded);
    } catch {
      return this.json(res, 404, { error: 'Not found' });
    }
    const file = this.printer?.scanPath(name);
    if (!file) return this.json(res, 404, { error: this.t('printer.scanGone') });
    const { size } = fs.statSync(file);
    res.writeHead(200, {
      'Content-Type': SCAN_TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Content-Length': size,
      'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(path.basename(file))}`,
      'Cache-Control': 'no-store',
    });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
    return undefined;
  }

  async handle(req, res) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (!isPrivate(req.socket.remoteAddress)) {
      req.socket.destroy();
      return undefined;
    }
    const url = new URL(req.url, 'http://phone');
    const parts = url.pathname.split('/').filter(Boolean);
    const reading = req.method === 'GET' || req.method === 'HEAD';

    if (reading) {
      // The page and what it loads: open to the private network, it holds nothing of the PC.
      if (url.pathname === '/' || url.pathname === '/index.html') {
        return this.sendStatic(req, res, 'ui/phone.html', { 'Content-Security-Policy': PAGE_POLICY });
      }
      if (url.pathname === '/manifest.webmanifest') return this.sendManifest(res);
      let relative;
      try {
        relative = path.normalize(decodeURIComponent(url.pathname)).replace(/^[\\/]+/, '').split(path.sep).join('/');
      } catch {
        return this.json(res, 404, { error: 'Not found' });
      }
      if (!relative.includes('..') && (STATIC_FILES.includes(relative) || STATIC_DIRS.some((dir) => relative.startsWith(dir)))) {
        return this.sendStatic(req, res, relative);
      }
    }

    // The language and colours of the page, and whether this phone is paired: nothing of the PC.
    if (url.pathname === '/api/hello' && req.method === 'GET') {
      return this.json(res, 200, { value: { ...this.hello(), paired: Boolean(this.deviceOf(req)) } });
    }

    if (url.pathname === '/api/pair' && req.method === 'POST') {
      if (req.headers['x-hub'] !== '1') return this.json(res, 403, { error: this.t('main.denied') });
      try {
        const { code } = await this.readBody(req);
        const token = this.pair(code, req.headers['user-agent']);
        return this.json(res, 200, { value: true }, {
          'Set-Cookie': `${COOKIE}=${token}; Path=/; Max-Age=${COOKIE_DAYS * 86400}; HttpOnly; SameSite=Strict`,
        });
      } catch (error) {
        return this.json(res, 200, { error: error.message });
      }
    }

    const device = this.deviceOf(req);
    if (!device) {
      if (reading && parts[0] === 't') return this.redirect(res, '/');
      return this.json(res, 401, { error: this.t('phone.notPaired') });
    }
    this.meet(req, device);

    if (parts[0] === 't' && parts[1]) {
      const id = parts[1];
      // Without the last slash, the tool's page would load its files from the hub's root.
      if (parts.length === 2 && !url.pathname.endsWith('/')) return this.redirect(res, `/t/${encodeURIComponent(id)}/${url.search}`);
      const rest = `/${parts.slice(2).join('/')}${url.pathname.endsWith('/') && parts.length > 2 ? '/' : ''}${url.search}`;
      return this.relay(req, res, device, id, rest);
    }

    if (url.pathname === '/api/state' && req.method === 'GET') {
      return this.json(res, 200, { value: { ...(await this.state()), me: { id: device.id, name: device.name, kind: device.kind, via: viaOf(req.socket.remoteAddress, ownAddresses()) } } });
    }

    if (url.pathname === '/api/events' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
      res.write('retry: 3000\n\n');
      const stream = { res, device: device.id };
      this.streams.add(stream);
      this.warmTools();
      res.on('close', () => this.streams.delete(stream));
      return undefined;
    }

    if (url.pathname === '/api/print' && req.method === 'POST') return this.receivePrint(req, res, url, device);
    if (parts[0] === 'api' && parts[1] === 'scans' && parts.length === 3 && reading) return this.sendScan(req, res, parts[2]);

    if (parts[0] === 'api' && parts.length === 2 && req.method === 'POST') {
      // A page of another site cannot add this header without the browser asking first, which this
      // server never answers: no other site can make the phone act here.
      if (req.headers['x-hub'] !== '1') return this.json(res, 403, { error: this.t('main.denied') });
      try {
        const body = await this.readBody(req);
        const name = parts[1];
        let value;
        if (name === 'unpair') {
          this.forget(device.id);
          value = true;
        } else if (PHONE_ACTIONS.includes(name)) {
          // The phone's name goes along: a print job or a scan says who sent it.
          value = await this.actions[name](body && typeof body === 'object' ? body : {}, device.name || this.t(`phone.kind.${device.kind}`));
        } else {
          throw new Error(this.t('main.denied'));
        }
        return this.json(res, 200, { value: value === undefined ? null : value });
      } catch (error) {
        return this.json(res, 200, { error: error.message || String(error) });
      }
    }

    return this.json(res, 404, { error: 'Not found' });
  }
}

module.exports = { Phone, isPrivate, viaOf, deviceKind, addresses, withSwitcher, DEFAULT_PORT, PHONE_ACTIONS, COOKIE };
