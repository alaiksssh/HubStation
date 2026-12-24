// The home network: which devices answer, with their names and makers, the ones never seen before,
// and the machines of the Tailscale network.
//
// A device is "there" when it answers ARP, the request every device on the network must answer to
// receive anything: a phone or a PC that drops pings still answers it. Windows sends it for us
// (SendARP of iphlpapi, from PowerShell). Names come from the device itself (NetBIOS for Windows PCs
// and NAS, mDNS for Apple devices, printers and most smart things) and from the box (reverse DNS).
// What a device is (its model, the name a person gave it) comes from the device too, asked once it
// answered: the services it offers through mDNS, its UPnP description, the title of its web page.
// Between the scans, listen.js hears what devices say to the whole network (phones answer little else), and
// Tailscale and the phones paired with HubStation name the addresses they come from (`hear`).
// Everything stays inside the home network and is only read: nothing goes to the internet.
const dgram = require('node:dgram');
const http = require('node:http');
const dns = require('node:dns');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const parts = require('./netparts');

const NAME_WAIT = 1500; // How long names may come in after the last address is asked.
const DNS_WAIT = 2000;
const DETAIL_WAIT = 1500; // How long mDNS and SSDP answers may come in.
const PAGE_WAIT = 2500; // A device's description or web page, each.
const PAGE_LIMIT = 256 * 1024;
const HEARD_FOR = 10 * 60e3; // How long what was heard waits for a scan to find its device.
const TAILSCALE_EXE = [
  path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Tailscale', 'tailscale.exe'),
  'tailscale.exe',
];

/** Runs a PowerShell script without a window. Resolves to its output. */
function powershell(script, timeout = 90e3) {
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { windowsHide: true, timeout, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
        if (error) reject(new Error(String(stderr || error.message).trim().split('\n')[0]));
        else resolve(stdout);
      });
  });
}

// Many threads, because each SendARP waits about a second for a device that is not there.
const ARP_SCRIPT = `$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System; using System.Collections.Generic; using System.Net; using System.Runtime.InteropServices; using System.Threading;
public static class HubArp {
  [DllImport("iphlpapi.dll", ExactSpelling = true)]
  static extern int SendARP(uint dest, uint src, byte[] mac, ref uint length);
  public static string[] Sweep(uint[] starts, uint[] sizes, int threads) {
    var queue = new Queue<uint>();
    for (int s = 0; s < starts.Length; s++) for (uint n = starts[s] + 1; n < starts[s] + sizes[s] - 1; n++) queue.Enqueue(n);
    var found = new List<string>();
    var workers = new List<Thread>();
    for (int i = 0; i < threads; i++) {
      var worker = new Thread(() => {
        while (true) {
          uint n;
          lock (queue) { if (queue.Count == 0) return; n = queue.Dequeue(); }
          byte[] b = { (byte)(n >> 24), (byte)(n >> 16), (byte)(n >> 8), (byte)n };
          var mac = new byte[6]; uint length = 6;
          if (SendARP(BitConverter.ToUInt32(b, 0), 0, mac, ref length) == 0 && length == 6) {
            var text = new IPAddress(b).ToString() + "=" + BitConverter.ToString(mac);
            lock (found) found.Add(text);
          }
        }
      });
      worker.IsBackground = true; worker.Start(); workers.Add(worker);
    }
    foreach (var w in workers) w.Join();
    return found.ToArray();
  }
}
'@
$route = Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue | Sort-Object RouteMetric | Select-Object -First 1
$found = [HubArp]::Sweep([uint32[]]@(STARTS), [uint32[]]@(SIZES), 96)
[pscustomobject]@{ gateway = "$($route.NextHop)"; found = @($found) } | ConvertTo-Json -Compress
`;

/** The devices that answer ARP on the given subnets, and the default gateway. */
async function arpSweep(subnets, run = powershell) {
  const script = ARP_SCRIPT.replace('STARTS', subnets.map((s) => s.start).join(','))
    .replace('SIZES', subnets.map((s) => s.size).join(','));
  const data = JSON.parse((await run(script)).trim() || '{}');
  const found = new Map();
  for (const line of [].concat(data.found || [])) {
    const [ip, mac] = String(line).split('=');
    const normal = parts.normalMac(mac);
    if (normal) found.set(ip, normal);
  }
  return { gateway: data.gateway && data.gateway !== '0.0.0.0' ? data.gateway : '', found };
}

/** The gateway alone, to pick the subnet before the sweep. */
async function defaultGateway(run = powershell) {
  try {
    const text = await run("(Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue | Sort-Object RouteMetric | Select-Object -First 1).NextHop", 15e3);
    return text.trim();
  } catch {
    return '';
  }
}

/**
 * Asks every address its name, NetBIOS and mDNS, while `until` runs. Resolves to a Map of ip to
 * { netbios, mdns } once `until` is done and the late answers had time to come.
 */
async function askNames(hosts, until) {
  const names = new Map();
  const socket = dgram.createSocket('udp4');
  socket.on('error', () => {});
  socket.on('message', (packet, from) => {
    const entry = names.get(from.address) || {};
    if (from.port === 137) entry.netbios ||= parts.parseNetbios(packet);
    else if (from.port === 5353) entry.mdns ||= parts.shortName(parts.parsePtr(packet));
    names.set(from.address, entry);
  });
  await new Promise((resolve) => socket.bind(0, resolve));
  const netbios = parts.netbiosQuery();
  for (let i = 0; i < hosts.length; i += 1) {
    const ip = hosts[i];
    socket.send(netbios, 137, ip, () => {});
    socket.send(parts.ptrQuery(ip, i & 0xffff), 5353, ip, () => {});
    // A short pause now and then, so the network card does not drop a burst of a thousand packets.
    if (i % 64 === 63) await new Promise((resolve) => setTimeout(resolve, 15));
  }
  try {
    await until;
  } finally {
    await new Promise((resolve) => setTimeout(resolve, NAME_WAIT));
    socket.close();
  }
  return names;
}

/** A page of a device of the home network: { status, headers, body }, or null. Only GET, only that address. */
function getPage(ip, port, pathName) {
  return new Promise((resolve) => {
    const request = http.get({ host: ip, port, path: pathName, timeout: PAGE_WAIT, headers: { 'User-Agent': 'HubStation' } }, (answer) => {
      let body = '';
      answer.setEncoding('utf8');
      answer.on('data', (chunk) => {
        body += chunk;
        if (body.length > PAGE_LIMIT) request.destroy();
      });
      answer.on('end', () => resolve({ status: answer.statusCode, headers: answer.headers, body }));
      answer.on('error', () => resolve(null));
    });
    request.on('timeout', () => request.destroy());
    request.on('error', () => resolve(null));
  });
}

/** The title of a device's web page, following at most two redirections inside that device. */
async function webTitle(ip) {
  let pathName = '/';
  for (let hop = 0; hop < 3; hop += 1) {
    const page = await getPage(ip, 80, pathName);
    if (!page) return '';
    const title = parts.pageTitle(page.body);
    if (title) return title;
    let next = parts.pageRedirect(page.body);
    if (page.status >= 300 && page.status < 400 && page.headers.location) {
      try {
        const target = new URL(page.headers.location, `http://${ip}/`);
        next = target.hostname === ip && target.protocol === 'http:' ? target.pathname + target.search : '';
      } catch {
        next = '';
      }
    }
    if (!next || next === pathName) return '';
    pathName = next;
  }
  return '';
}

/**
 * Asks each address that answered what it is: the services it offers through mDNS and its UPnP
 * description (SSDP), then the title of its web page when neither said. Resolves to a Map of ip to
 * { friendly, model, services }.
 */
async function askDetails(ips) {
  const records = new Map();
  const locations = new Map();
  const mdns = dgram.createSocket('udp4');
  const ssdp = dgram.createSocket('udp4');
  for (const socket of [mdns, ssdp]) socket.on('error', () => {});
  mdns.on('message', (packet, from) => {
    if (!ips.includes(from.address)) return;
    records.set(from.address, [...(records.get(from.address) || []), ...parts.parseRecords(packet)]);
  });
  ssdp.on('message', (packet, from) => {
    const location = parts.ssdpLocation(packet.toString('latin1'));
    try {
      // Only a description held by the device that answered: never another address.
      const url = new URL(location);
      if (url.protocol !== 'http:' || url.hostname !== from.address || !ips.includes(from.address)) return;
      const list = locations.get(from.address) || new Set();
      if (list.size < 4) list.add(`${url.port || 80} ${url.pathname}${url.search}`);
      locations.set(from.address, list);
    } catch {
      // Not an address.
    }
  });
  await Promise.all([mdns, ssdp].map((socket) => new Promise((resolve) => socket.bind(0, resolve))));
  const question = parts.servicesQuery(0x4853);
  for (const ip of ips) {
    mdns.send(question, 5353, ip, () => {});
    ssdp.send(parts.SSDP_SEARCH, 1900, ip, () => {});
  }
  await new Promise((resolve) => setTimeout(resolve, DETAIL_WAIT));
  mdns.close();
  ssdp.close();

  const details = new Map();
  await Promise.all(ips.map(async (ip) => {
    const info = parts.servicesInfo(records.get(ip) || []);
    for (const where of locations.get(ip) || []) {
      if (info.friendly && info.model) break;
      const [port, pathName] = where.split(' ');
      const page = await getPage(ip, Number(port), pathName);
      if (!page || page.status !== 200) continue;
      const upnp = parts.parseUpnp(page.body);
      info.friendly ||= upnp.friendly;
      info.model ||= upnp.model;
    }
    if (!info.friendly && !info.model) info.model = await webTitle(ip);
    details.set(ip, info);
  }));
  return details;
}

/** The name the box gives an address (reverse DNS), or ''. */
async function boxName(ip) {
  const timeout = new Promise((resolve) => setTimeout(() => resolve([]), DNS_WAIT));
  const names = await Promise.race([dns.promises.reverse(ip).catch(() => []), timeout]);
  return parts.shortName(names[0] || '');
}

/** The Tailscale network, from `tailscale status --json`. */
function parseTailscale(text) {
  const data = JSON.parse(text);
  const machine = (peer, self = false) => ({
    id: String(peer.ID || peer.PublicKey || peer.HostName),
    name: peer.HostName || '',
    dns: String(peer.DNSName || '').replace(/\.$/, ''),
    os: peer.OS || '',
    ips: peer.TailscaleIPs || [],
    online: self || Boolean(peer.Online),
    lastSeen: Date.parse(peer.LastSeen) > 0 ? Date.parse(peer.LastSeen) : 0,
    exitNode: Boolean(peer.ExitNode),
    // The routes Tailscale carries to this machine: asked by it and approved on Tailscale's site.
    routes: peer.PrimaryRoutes || [],
    // Its address on the home network, when the two PCs speak directly there ('' otherwise).
    lan: parts.isLan(String(peer.CurAddr || '').split(':')[0]) ? peer.CurAddr.split(':')[0] : '',
    self,
  });
  return {
    installed: true,
    state: data.BackendState || '',
    running: data.BackendState === 'Running',
    tailnet: data.CurrentTailnet?.Name || '',
    self: data.Self ? machine(data.Self, true) : null,
    peers: Object.values(data.Peer || {}).map((peer) => machine(peer))
      .sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name)),
  };
}

const tailscaleExe = () => TAILSCALE_EXE.find((file) => !path.isAbsolute(file) || fs.existsSync(file));

/** Runs the Tailscale command line; resolves to its output, or rejects with what it said. */
function runTailscale(args, timeout = 8000) {
  return new Promise((resolve, reject) => {
    execFile(tailscaleExe(), args, { windowsHide: true, timeout, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error && !stdout) {
        reject(Object.assign(new Error(String(stderr || error.message).trim()), { code: error.code }));
        return;
      }
      resolve(stdout);
    });
  });
}

/**
 * The routes this PC asks Tailscale to carry, approved or not. `status` only lists approved ones;
 * the preferences hold every one asked. Best effort: an old Tailscale without `debug prefs` gives [].
 */
async function advertisedRoutes() {
  try {
    return JSON.parse(await runTailscale(['debug', 'prefs'])).AdvertiseRoutes || [];
  } catch {
    return [];
  }
}

async function tailscaleStatus() {
  let text;
  try {
    text = await runTailscale(['status', '--json']);
  } catch (error) {
    return { installed: error.code !== 'ENOENT', state: '', running: false, peers: [], self: null, advertised: [], error: error.code === 'ENOENT' ? '' : error.message };
  }
  try {
    return { ...parseTailscale(text), advertised: await advertisedRoutes() };
  } catch (problem) {
    return { installed: true, state: '', running: false, peers: [], self: null, advertised: [], error: problem.message };
  }
}

/** Asks Tailscale to carry exactly `routes` to this PC (`tailscale set` replaces the whole list). */
function setAdvertisedRoutes(routes) {
  return runTailscale(['set', `--advertise-routes=${routes.join(',')}`], 20e3);
}

/** The magic packet of Wake-on-LAN: 6 times FF, then the MAC 16 times. */
function magicPacket(mac) {
  const bytes = Buffer.from(mac.replace(/:/g, ''), 'hex');
  if (bytes.length !== 6) throw new Error('bad mac');
  return Buffer.concat([Buffer.alloc(6, 0xff), ...Array(16).fill(bytes)]);
}

class Network {
  /**
   * `store` keeps the devices seen (network.json); `onChange` runs when the list changes,
   * `onNew(devices)` when devices never seen before come in.
   */
  constructor({ store, t, onChange = () => {}, onNew = () => {}, now = Date.now, sweep = arpSweep, names = askNames,
    reverse = boxName, tailscale = tailscaleStatus, interfaces = () => os.networkInterfaces(), gateway = defaultGateway,
    details = askDetails, hostname = os.hostname, advertise = setAdvertisedRoutes, ask = () => {} }) {
    Object.assign(this, { store, t, onChange, onNew, now, sweep, names, reverse, tailscale, interfaces, gateway, details, hostname, advertise, ask });
    this.heard = new Map(); // MAC or address -> { said, at }: heard before a scan found the device.
    this.scanning = null;
    this.error = '';
    this.subnet = null;
    // Not read yet: neither installed nor missing.
    this.tail = { installed: true, running: false, state: '', peers: [], self: null, advertised: [] };
    this.timer = null;
    store.data.devices ||= {};
  }

  get devices() {
    return this.store.data.devices;
  }

  /** What the pages show. */
  view() {
    const { lastScan = 0, lastScanId = 0 } = this.store.data;
    const devices = Object.values(this.devices).map((device) => {
      const online = device.scanId === lastScanId && lastScan > 0;
      return {
        key: device.key, mac: device.mac, ip: device.ip, label: device.label || '', names: device.names || [],
        name: parts.displayName(device), friendly: device.friendly || '', model: device.model || '', services: device.services || [],
        vendor: device.vendor || '', random: parts.isRandomMac(device.mac), online, isNew: !device.known,
        self: Boolean(device.self), gateway: Boolean(device.gateway), firstSeen: device.firstSeen, lastSeen: device.lastSeen,
        kind: parts.kindOf(device),
      };
    }).sort((a, b) => Number(b.online) - Number(a.online) || Number(b.isNew) - Number(a.isNew)
      || Number(b.gateway) - Number(a.gateway) || Number(b.self) - Number(a.self)
      || parts.toNumber(a.ip || '0.0.0.0') - parts.toNumber(b.ip || '0.0.0.0'));
    return {
      scanning: Boolean(this.scanning), lastScan, error: this.error, subnet: this.subnet?.cidr || '',
      devices, tailscale: this.tail, auto: this.store.data.autoMinutes ?? 5,
    };
  }

  /** One scan at a time: a second call waits for the one running. */
  scan() {
    this.scanning ||= this.run().finally(() => {
      this.scanning = null;
      this.onChange();
    });
    this.onChange();
    return this.scanning;
  }

  async run() {
    const tail = this.tailscale().then((status) => {
      this.tail = status;
    });
    try {
      const gateway = await this.gateway();
      const subnets = parts.subnets(this.interfaces(), gateway);
      if (!subnets.length) throw new Error(this.t('network.noLan'));
      // Only the network holding the gateway: the others are cables between two PCs or a box's guest Wi-Fi.
      const chosen = subnets.filter((subnet) => subnet.hasGateway);
      const scanned = chosen.length ? chosen : [subnets[0]];
      this.subnet = scanned[0];
      const hosts = scanned.flatMap(parts.hostsOf);
      this.ask(scanned[0].address);
      const sweep = this.sweep(scanned);
      const [arp, names] = await Promise.all([sweep, this.names(hosts, sweep.catch(() => {}))]);
      const found = new Map(arp.found);
      for (const subnet of scanned) if (subnet.mac) found.set(subnet.address, subnet.mac);
      const ips = [...found.keys()];
      const [boxNames, details] = await Promise.all([
        Promise.all(ips.map(async (ip) => [ip, await this.reverse(ip)])).then((list) => new Map(list)),
        this.details(ips.filter((ip) => !scanned.some((subnet) => subnet.address === ip))).catch(() => new Map()),
      ]);
      await tail;
      this.record(found, names, boxNames, arp.gateway || gateway, scanned, details);
      for (const peer of this.tail.peers) if (peer.lan) this.hear({ ip: peer.lan, friendly: peer.name });
      this.error = '';
    } catch (error) {
      console.error('Network scan failed:', error.message);
      this.error = error.message;
    }
    await tail.catch(() => {});
  }

  /**
   * What a device said by itself, or what Tailscale or the pairing knows of it, by MAC or by address. A
   * device not found yet gets it at the next scan. `sure`: a name the user typed in HubStation, which
   * replaces the one the device gave.
   */
  hear({ mac = '', ip = '', ...said }) {
    const device = mac ? this.devices[mac] : Object.values(this.devices).find((item) => item.ip === ip && item.scanId === this.store.data.lastScanId);
    if (!device) {
      if (this.heard.size > 500) this.heard.clear();
      this.heard.set(mac || ip, { said: { ...this.heard.get(mac || ip)?.said, ...Object.fromEntries(Object.entries(said).filter(([, value]) => value?.length || value === true)) }, at: this.now() });
      return;
    }
    if (!this.take(device, said)) return;
    this.store.save();
    this.onChange();
  }

  /** Adds what was heard to a device. Returns whether that changed it. */
  take(device, { name = '', friendly = '', model = '', services = [], sure = false }) {
    const before = JSON.stringify([device.said, device.friendly, device.model, device.services, device.names]);
    if (name) {
      // Kept apart from the names of the scans, which replace each other.
      device.said = name;
      device.names = [...new Set([...(device.names || []), name])];
    }
    if (friendly && (sure || !device.friendly)) device.friendly = friendly;
    if (model && !device.model) device.model = model;
    if (services.length) device.services = [...new Set([...(device.services || []), ...services])];
    return before !== JSON.stringify([device.said, device.friendly, device.model, device.services, device.names]);
  }

  /** Writes down what a scan found, and reports the devices never seen before. */
  record(found, names, boxNames, gateway, subnets, details = new Map()) {
    const scanId = (this.store.data.lastScanId || 0) + 1;
    const first = !this.store.data.lastScan;
    const fresh = [];
    const selves = new Set(subnets.map((subnet) => subnet.address));
    for (const [ip, mac] of found) {
      const key = mac;
      const heard = names.get(ip) || {};
      const known = this.devices[key];
      const device = known || { key, mac, firstSeen: this.now(), known: first, label: '' };
      const self = selves.has(ip);
      const nameList = [heard.mdns, heard.netbios, boxNames.get(ip), self && String(this.hostname() || ''), device.said].filter(Boolean);
      // A device that said nothing this time keeps what it said before.
      const said = details.get(ip) || {};
      Object.assign(device, {
        friendly: said.friendly || device.friendly || '',
        model: said.model || device.model || '',
        services: said.services?.length ? said.services : device.services || [],
      });
      Object.assign(device, {
        ip, scanId, lastSeen: this.now(),
        names: [...new Set(nameList.length ? nameList : device.names || [])],
        vendor: parts.vendorOf(mac),
        self,
        gateway: ip === gateway,
      });
      for (const id of [mac, ip]) {
        const heardOf = this.heard.get(id);
        if (heardOf && this.now() - heardOf.at < HEARD_FOR) this.take(device, heardOf.said);
        this.heard.delete(id);
      }
      // This PC is never news.
      if (device.self) device.known = true;
      if (!known) {
        this.devices[key] = device;
        if (!device.known) fresh.push(device);
      }
    }
    // An address now held by another device is no longer the old one's.
    for (const device of Object.values(this.devices)) {
      if (device.scanId !== scanId && found.has(device.ip) && found.get(device.ip) !== device.mac) device.ip = '';
    }
    Object.assign(this.store.data, { lastScan: this.now(), lastScanId: scanId });
    this.store.save();
    if (fresh.length) {
      const shown = this.view().devices;
      this.onNew(fresh.map((device) => shown.find((item) => item.key === device.key)));
    }
  }

  device(key) {
    const device = this.devices[key];
    if (!device) throw new Error(this.t('network.unknownDevice'));
    return device;
  }

  /** A name chosen by the user; an empty one gives the found names back. */
  rename(key, label) {
    this.device(key).label = String(label || '').trim().slice(0, 60);
    this.store.save();
    this.onChange();
  }

  /** Devices the user knows: no longer marked new. `keys` is a list, or 'all'. */
  markKnown(keys) {
    const list = keys === 'all' ? Object.keys(this.devices) : [].concat(keys);
    for (const key of list) this.device(key).known = true;
    this.store.save();
    this.onChange();
  }

  /** Forgets a device: seen again, it comes back as new. */
  forget(key) {
    this.device(key);
    delete this.devices[key];
    this.store.save();
    this.onChange();
  }

  /** Wakes a sleeping PC of the network that allows it (Wake-on-LAN). */
  async wake(key) {
    const device = this.device(key);
    const packet = magicPacket(device.mac);
    const socket = dgram.createSocket('udp4');
    try {
      await new Promise((resolve) => socket.bind(0, resolve));
      socket.setBroadcast(true);
      const targets = ['255.255.255.255'];
      if (this.subnet) targets.push(parts.toIp(this.subnet.start + this.subnet.size - 1));
      for (const target of targets) {
        for (const port of [9, 7]) await new Promise((resolve, reject) => socket.send(packet, port, target, (e) => (e ? reject(e) : resolve())));
      }
    } finally {
      socket.close();
    }
    return true;
  }

  async refreshTailscale() {
    this.tail = await this.tailscale();
    this.onChange();
    return this.tail;
  }

  /**
   * Whether Tailscale carries the PC's home address `ip` to the phone: 'on' (approved), 'waiting'
   * (asked, not approved yet on Tailscale's site), 'none' (not asked), 'off' (Tailscale stopped),
   * 'missing' (not installed), 'nohome' (no home address).
   */
  homeShare(ip) {
    const tail = this.tail;
    if (!tail.installed) return 'missing';
    if (!tail.running) return 'off';
    if (!parts.isLan(ip)) return 'nohome';
    if ((tail.self?.routes || []).some((route) => parts.routeHolds(route, ip))) return 'on';
    if ((tail.advertised || []).some((route) => parts.routeHolds(route, ip))) return 'waiting';
    return 'none';
  }

  /**
   * One address for the phone, at home and outside: Tailscale carries the PC's home address (`ip`)
   * to the phone when it is away. Only this PC's own address (a /32), never the whole home network.
   * The address shared before by HubStation is dropped (the PC's address may have changed); routes
   * asked by anything else stay.
   */
  async shareHomeAddress(ip) {
    if (!parts.isLan(ip)) throw new Error(this.t('phone.shareNoHome'));
    const tail = await this.tailscale();
    if (!tail.running) throw new Error(this.t('phone.shareNoTailscale'));
    const mine = `${ip}/32`;
    const before = this.store.data.sharedRoute;
    const routes = [...new Set([...(tail.advertised || []).filter((route) => route !== before), mine])];
    await this.advertise(routes);
    this.store.data.sharedRoute = mine;
    this.store.save();
    return this.refreshTailscale();
  }

  /** Scans every `minutes` (0: never), and once a few seconds after the start. */
  setAuto(minutes, { firstIn = 4000 } = {}) {
    const value = Math.max(0, Math.min(1440, Math.round(Number(minutes) || 0)));
    this.store.data.autoMinutes = value;
    this.store.save();
    clearInterval(this.timer);
    clearTimeout(this.first);
    this.timer = null;
    if (value) {
      this.timer = setInterval(() => this.scan(), value * 60e3);
      this.timer.unref?.();
    }
    if (firstIn !== null) {
      this.first = setTimeout(() => this.scan(), firstIn);
      this.first.unref?.();
    }
    this.onChange();
  }

  stop() {
    clearInterval(this.timer);
    clearTimeout(this.first);
  }
}

module.exports = { Network, parseTailscale, tailscaleStatus, magicPacket, arpSweep, askNames, askDetails, webTitle, powershell };
