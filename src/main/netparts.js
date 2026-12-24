// The pure parts of the network scan, apart so that the tests reach them without a network: subnets,
// MAC addresses and their makers, the packets that ask a device its name, and what kind of device a
// name suggests.
const fs = require('node:fs');
const path = require('node:path');

// Adapters of virtual machines, WSL and VPNs: their "networks" exist only inside this PC.
const VIRTUAL = /vEthernet|VirtualBox|VMware|Hyper-V|WSL|Loopback|Tailscale|ZeroTier|Npcap|TAP-|WireGuard|Bluetooth/i;
// A network bigger than this is scanned around the PC only: a /16 would mean 65 000 requests.
const MAX_HOSTS = 1024;

const toNumber = (ip) => ip.split('.').reduce((sum, part) => sum * 256 + Number(part), 0);
const toIp = (n) => [24, 16, 8, 0].map((shift) => Math.floor(n / 2 ** shift) % 256).join('.');

/** Whether `ip` is IPv4 in a home network range (not Tailscale, not link-local). */
function isLan(ip) {
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(String(ip))) return false;
  const [a, b] = ip.split('.').map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/**
 * The home networks this PC sits on, from os.networkInterfaces(): its address, MAC, and the range of
 * addresses to ask. The one holding `gateway` comes first.
 */
function subnets(interfaces, gateway = '') {
  const found = [];
  for (const [name, list] of Object.entries(interfaces || {})) {
    if (VIRTUAL.test(name)) continue;
    for (const item of list || []) {
      if ((item.family !== 'IPv4' && item.family !== 4) || item.internal || !isLan(item.address)) continue;
      let bits = Number(String(item.cidr || '').split('/')[1]) || 24;
      // Too wide: the /22 around the PC (1024 addresses).
      if (2 ** (32 - bits) > MAX_HOSTS) bits = 32 - Math.log2(MAX_HOSTS);
      const size = 2 ** (32 - bits);
      const start = Math.floor(toNumber(item.address) / size) * size;
      const hasGateway = Boolean(gateway) && toNumber(gateway) >= start && toNumber(gateway) < start + size;
      found.push({
        name, address: item.address, mac: normalMac(item.mac), bits, start, size,
        cidr: `${toIp(start)}/${bits}`, hasGateway,
      });
    }
  }
  return found.sort((a, b) => Number(b.hasGateway) - Number(a.hasGateway));
}

/** The addresses of a subnet worth asking: neither the network, nor the broadcast, nor this PC. */
function hostsOf(subnet) {
  const hosts = [];
  for (let n = subnet.start + 1; n < subnet.start + subnet.size - 1; n += 1) {
    const ip = toIp(n);
    if (ip !== subnet.address) hosts.push(ip);
  }
  return hosts;
}

/**
 * Whether a route as Tailscale lists them ("192.168.1.0/24", "192.168.1.20/32") holds the IPv4 address
 * `ip`. Not 0.0.0.0/0: that one is an exit node, used only by a phone that chose this PC as its way out.
 */
function routeHolds(route, ip) {
  const [base, bits] = String(route).split('/');
  const size = Number(bits);
  if (!isLan(ip) || !/^\d{1,3}(\.\d{1,3}){3}$/.test(base) || !(size >= 1 && size <= 32)) return false;
  const block = 2 ** (32 - size);
  return Math.floor(toNumber(base) / block) === Math.floor(toNumber(ip) / block);
}

const inSubnet = (ip, subnet) => isLan(ip) && toNumber(ip) >= subnet.start && toNumber(ip) < subnet.start + subnet.size;

/** A MAC address as AA:BB:CC:DD:EE:FF, or '' for none, all zeros, broadcast or multicast. */
function normalMac(mac) {
  const hex = String(mac || '').replace(/[^0-9a-f]/gi, '').toUpperCase();
  if (hex.length !== 12 || /^0+$/.test(hex) || /^F+$/.test(hex)) return '';
  if (parseInt(hex[1], 16) & 1) return ''; // Multicast.
  return hex.match(/../g).join(':');
}

/**
 * A MAC address the device made up: phones and recent PCs show each Wi-Fi network a "private"
 * address, so its maker is not known.
 */
const isRandomMac = (mac) => Boolean(mac) && Boolean(parseInt(mac[1], 16) & 2);

let makers = null;
/** The maker of a network card, from the first 24, 28 or 36 bits of its MAC address. */
function vendorOf(mac, file = path.join(__dirname, 'oui.txt')) {
  if (!mac || isRandomMac(mac)) return '';
  if (!makers) {
    makers = new Map();
    try {
      for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
        const tab = line.indexOf('\t');
        if (tab > 0) makers.set(line.slice(0, tab), line.slice(tab + 1));
      }
    } catch (error) {
      console.error('Cannot read the list of makers:', error.message);
    }
  }
  const hex = mac.replace(/:/g, '');
  return makers.get(hex.slice(0, 9)) || makers.get(hex.slice(0, 7)) || makers.get(hex.slice(0, 6)) || '';
}

// NetBIOS "node status" request for the name "*": Windows PCs, NAS and some printers answer with
// their names. The name is encoded half a byte per letter, from 'A'.
function netbiosQuery(id = 0x4853) {
  const name = Buffer.from(`CK${'A'.repeat(30)}`, 'ascii');
  return Buffer.concat([
    Buffer.from([id >> 8, id & 255, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0x20]),
    name,
    Buffer.from([0, 0, 0x21, 0, 1]),
  ]);
}

/** The computer name of a NetBIOS node status answer, or ''. */
function parseNetbios(packet) {
  try {
    let at = 12;
    if (packet[at] === 0x20) at += 34;
    else if ((packet[at] & 0xc0) === 0xc0) at += 2;
    else return '';
    at += 10; // Type, class, time to live, length.
    const count = packet[at];
    at += 1;
    for (let i = 0; i < count; i += 1) {
      const entry = packet.subarray(at + i * 18, at + i * 18 + 18);
      if (entry.length < 18) break;
      const suffix = entry[15];
      const group = Boolean(entry[16] & 0x80);
      // Suffix 0 of a unique name is the computer's own name; group names are workgroups.
      if (suffix === 0 && !group) return entry.subarray(0, 15).toString('latin1').trim();
    }
  } catch {
    // A packet too short is no answer.
  }
  return '';
}

/** A DNS question for the name of `ip` (PTR), as mDNS asks it: answer to the sender (bit QU). */
function ptrQuery(ip, id = 0) {
  const labels = [...ip.split('.').reverse(), 'in-addr', 'arpa'];
  const parts = [Buffer.from([id >> 8, id & 255, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0])];
  for (const label of labels) parts.push(Buffer.from([label.length]), Buffer.from(label, 'ascii'));
  parts.push(Buffer.from([0, 0, 12, 0x80, 1]));
  return Buffer.concat(parts);
}

/** A name of a DNS packet at `at`, following compression pointers. Returns { name, end }. */
function readName(packet, at) {
  const labels = [];
  let end = -1;
  for (let hops = 0; hops < 32; hops += 1) {
    const length = packet[at];
    if (length === undefined) throw new Error('short');
    if (length === 0) {
      if (end < 0) end = at + 1;
      return { name: labels.join('.'), end };
    }
    if ((length & 0xc0) === 0xc0) {
      if (end < 0) end = at + 2;
      at = ((length & 0x3f) << 8) | packet[at + 1];
      continue;
    }
    labels.push(packet.subarray(at + 1, at + 1 + length).toString('utf8'));
    at += 1 + length;
  }
  throw new Error('loop');
}

/** The name in the first PTR answer of a DNS packet, or ''. */
function parsePtr(packet) {
  try {
    const questions = packet.readUInt16BE(4);
    const answers = packet.readUInt16BE(6);
    let at = 12;
    for (let i = 0; i < questions; i += 1) at = readName(packet, at).end + 4;
    for (let i = 0; i < answers; i += 1) {
      const { end } = readName(packet, at);
      const type = packet.readUInt16BE(end);
      const length = packet.readUInt16BE(end + 8);
      if (type === 12) return readName(packet, end + 10).name;
      at = end + 10 + length;
    }
  } catch {
    // Not an answer this code reads.
  }
  return '';
}

// The kinds of service a device may offer through mDNS that tell what it is, asked of each device in
// one question. The labels are what the device sheet shows (network.service.<label>).
const SERVICE_TYPES = {
  '_googlecast._tcp': 'cast', '_airplay._tcp': 'airplay', '_raop._tcp': 'airplay', '_ipp._tcp': 'printer',
  '_ipps._tcp': 'printer', '_printer._tcp': 'printer', '_pdl-datastream._tcp': 'printer', '_scanner._tcp': 'scanner',
  '_uscan._tcp': 'scanner', '_hap._tcp': 'homekit', '_spotify-connect._tcp': 'spotify', '_smb._tcp': 'files',
  '_afpovertcp._tcp': 'files', '_companion-link._tcp': 'apple', '_rdlink._tcp': 'apple', '_apple-mobdev2._tcp': 'apple', '_device-info._tcp': '', '_sonos._tcp': 'speaker',
  '_amzn-wplay._tcp': 'cast', '_androidtvremote2._tcp': 'cast', '_http._tcp': 'web', '_ssh._tcp': 'ssh',
};
const ASKED_TYPES = ['_services._dns-sd._udp', ...Object.keys(SERVICE_TYPES).filter((type) => type !== '_http._tcp' && type !== '_ssh._tcp')];

/**
 * One mDNS question for the services a device offers and the common kinds of service. The answer comes to
 * the port that asked, or to the whole network with `toAll` (asked from the mDNS port itself).
 */
function servicesQuery(id = 0, { toAll = false } = {}) {
  const parts = [Buffer.from([id >> 8, id & 255, 0, 0, 0, ASKED_TYPES.length, 0, 0, 0, 0, 0, 0])];
  for (const type of ASKED_TYPES) {
    for (const label of `${type}.local`.split('.')) parts.push(Buffer.from([label.length]), Buffer.from(label, 'ascii'));
    parts.push(Buffer.from([0, 0, 12, toAll ? 0 : 0x80, 1]));
  }
  return Buffer.concat(parts);
}

/** Every record of a DNS answer: { name, type, data }, data being a name, an address, or the pairs of a TXT. */
function parseRecords(packet) {
  const records = [];
  try {
    const questions = packet.readUInt16BE(4);
    const count = packet.readUInt16BE(6) + packet.readUInt16BE(8) + packet.readUInt16BE(10);
    let at = 12;
    for (let i = 0; i < questions; i += 1) at = readName(packet, at).end + 4;
    for (let i = 0; i < count && records.length < 200; i += 1) {
      const { name, end } = readName(packet, at);
      const type = packet.readUInt16BE(end);
      const length = packet.readUInt16BE(end + 8);
      const start = end + 10;
      if (start + length > packet.length) break;
      let data = null;
      if (type === 12) data = readName(packet, start).name;
      else if (type === 33) data = readName(packet, start + 6).name;
      else if (type === 1 && length === 4) data = [...packet.subarray(start, start + 4)].join('.');
      else if (type === 16) {
        data = {};
        for (let k = start; k < start + length;) {
          const text = packet.subarray(k + 1, k + 1 + packet[k]).toString('utf8');
          const cut = text.indexOf('=');
          if (cut > 0) data[text.slice(0, cut).toLowerCase()] = text.slice(cut + 1);
          k += packet[k] + 1;
        }
      }
      if (data !== null) records.push({ name, type, data });
      at = start + length;
    }
  } catch {
    // The records read so far are kept.
  }
  return records;
}

// Model codes of Apple devices, as their mDNS gives them ("MacBookPro18,3"), and how people call them.
const APPLE_MODELS = [
  [/^MacBookPro/i, 'MacBook Pro'], [/^MacBookAir/i, 'MacBook Air'], [/^MacBook/i, 'MacBook'], [/^Macmini/i, 'Mac mini'],
  [/^MacPro/i, 'Mac Pro'], [/^iMac/i, 'iMac'], [/^AppleTV/i, 'Apple TV'], [/^AudioAccessory/i, 'HomePod'],
  [/^iPhone/i, 'iPhone'], [/^iPad/i, 'iPad'], [/^Watch/i, 'Apple Watch'], [/^Mac\d/i, 'Mac'],
];
const appleModel = (code) => APPLE_MODELS.find(([pattern]) => pattern.test(code))?.[1] || code;

/** Whether a name is a code made by the device (a serial, a MAC, a random id) rather than one a person would give. */
const looksLikeCode = (name) => !name || /[0-9a-f]{8,}/i.test(String(name).replace(/[-:_ ]/g, ''))
  || /^(android|esp|wlan|host|unknown|device|localhost)[-_]?/i.test(name);

const clean = (text) => String(text || '').replace(/\s+/g, ' ').trim().slice(0, 80);

/**
 * What the services a device offers through mDNS say of it: `friendly`, the name a person gave it (a
 * speaker's room, a printer's model as it calls itself); `model`; `services`, the labels of what it offers.
 */
function servicesInfo(records) {
  const services = new Set();
  const named = {};
  let model = '';
  for (const { name, type, data } of records) {
    const service = Object.keys(SERVICE_TYPES).find((key) => name.toLowerCase().endsWith(`${key}.local`));
    if (!service) continue;
    if (SERVICE_TYPES[service]) services.add(SERVICE_TYPES[service]);
    if (type === 12 && typeof data === 'string') {
      let instance = data.slice(0, data.length - `.${service}.local`.length);
      // AirPlay audio names its instance "<MAC>@<name>".
      if (service === '_raop._tcp') instance = instance.replace(/^[0-9A-F]{12}@/i, '');
      named[service] ||= clean(instance);
    }
    if (type === 16 && data && typeof data === 'object') {
      if (data.fn) named.fn ||= clean(data.fn);
      model ||= clean(data.ty || data.usb_mdl || (data.product || '').replace(/^\(|\)$/g, '') || data.md
        || (data.model || data.am || data.rpmd ? appleModel(data.model || data.am || data.rpmd) : ''));
    }
  }
  const friendly = [named.fn, named['_airplay._tcp'], named['_raop._tcp'], named['_companion-link._tcp'], named['_hap._tcp'],
    named['_sonos._tcp'], named['_ipp._tcp'], named['_printer._tcp'], named['_scanner._tcp'], named['_smb._tcp'], named['_spotify-connect._tcp']]
    .find((name) => name && !looksLikeCode(name)) || '';
  return { friendly, model, services: [...services] };
}

/**
 * What an mDNS packet sent to the whole network says of its sender: { name, friendly, model, services }, or
 * null. Only answers count: a question lists the answers its sender already knows, which are about others.
 */
function mdnsSaid(packet, ip) {
  if (packet.length < 12 || !(packet[2] & 0x80)) return null;
  const records = parseRecords(packet);
  const own = records.find(({ type, data }) => type === 1 && data === ip);
  const info = servicesInfo(records);
  const name = own ? shortName(own.name) : '';
  return name || info.friendly || info.model || info.services.length ? { name, ...info } : null;
}

/**
 * What a device says of itself when it asks the box for an address (a DHCP request): { mac, name, model },
 * or null. The name is the one given in its settings, or its model on many phones.
 */
function parseDhcp(packet) {
  // A request (1) from a network card (type 1, 6 bytes), then the mark that starts the options.
  if (packet.length < 241 || packet[0] !== 1 || packet[1] !== 1 || packet[2] !== 6 || packet.readUInt32BE(236) !== 0x63825363) return null;
  const mac = normalMac(packet.subarray(28, 34).toString('hex'));
  if (!mac) return null;
  let name = '';
  let system = '';
  for (let at = 240; at < packet.length && packet[at] !== 255;) {
    if (packet[at] === 0) { // Padding.
      at += 1;
      continue;
    }
    const value = packet.subarray(at + 2, at + 2 + packet[at + 1]);
    if (packet[at] === 12) name = clean(value.toString('utf8').replace(/[\0-\x1f]/g, ''));
    if (packet[at] === 60) system = value.toString('latin1');
    at += 2 + (packet[at + 1] || 0);
  }
  const model = /^android-dhcp/i.test(system) ? 'Android' : '';
  return name || model ? { mac, name: shortName(name), model } : null;
}

/** The unicast question of SSDP (UPnP): which devices does this address hold, and where they describe themselves. */
const SSDP_SEARCH = Buffer.from('M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: "ssdp:discover"\r\nMX: 1\r\nST: ssdp:all\r\n\r\n');

/** The description address of an SSDP answer, or ''. */
const ssdpLocation = (text) => (/^location:\s*(\S+)/im.exec(String(text)) || [])[1] || '';

const xmlText = (text) => String(text || '').replace(/<!\[CDATA\[|\]\]>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<')
  .replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;|&#39;/g, "'");

/** What a UPnP description says of its device: { friendly, model }, empty for the Wi-Fi setup ones (WPS). */
function parseUpnp(xml) {
  const tag = (name) => clean(xmlText((new RegExp(`<${name}>([^<]*)</${name}>`, 'i').exec(xml) || [])[1]));
  if (/wifialliance/i.test(tag('deviceType'))) return { friendly: '', model: '' };
  const maker = tag('manufacturer');
  const name = tag('modelName');
  const number = tag('modelNumber');
  let model = name && maker && !name.toLowerCase().includes(maker.split(' ')[0].toLowerCase()) ? `${maker} ${name}` : name;
  if (number && !model.toLowerCase().includes(number.toLowerCase()) && !looksLikeCode(number)) model = `${model} ${number}`.trim();
  const friendly = tag('friendlyName');
  return { friendly: friendly && friendly !== model && friendly !== name && !looksLikeCode(friendly) ? friendly : '', model: clean(model) };
}

// Titles of web pages that say nothing of the device.
const EMPTY_TITLE = /^(redirect|login|log ?in|sign ?in|index|home|accueil|welcome|bienvenue|untitled|loading|error|\d{3}\b|not found|document|web ?(ui|admin)|router|modem|mon modem|my modem|access denied|unauthori[sz]ed|forbidden|302|301|it works)/i;

/** The title of a device's web page, when it says what the device is. */
function pageTitle(html) {
  const title = clean(xmlText((/<title[^>]*>([^<]*)<\/title>/i.exec(String(html)) || [])[1]));
  return title && !EMPTY_TITLE.test(title) && title.length >= 3 ? title : '';
}

/** Where a page sends the browser at once (meta refresh or a script setting the location), as a path of the same device. */
function pageRedirect(html) {
  const text = String(html);
  const target = (/<meta[^>]+http-equiv=["']?refresh["']?[^>]+url=([^"'>\s]+)/i.exec(text)
    || /(?:top|window|self|document)\.location(?:\.href)?\s*=\s*["']([^"']+)["']/i.exec(text) || [])[1] || '';
  return target.startsWith('/') && !target.startsWith('//') ? target : '';
}

/** A name without the home domain the box or mDNS adds: "iPhone-de-Alex.local" gives "iPhone-de-Alex". */
const shortName = (name) => String(name || '').replace(/\.$/, '')
  .replace(/\.(local|lan|home|box|localdomain|home\.arpa|fritz\.box|bbox\.lan|livebox\.home|freebox\.fr)$/i, '');

const KINDS = [
  ['phone', /iphone|android|galaxy|pixel|redmi|xiaomi|oneplus|huawei|honor|oppo|realme|motorola|phone/i],
  ['tablet', /ipad|tab\b|tablet/i],
  ['console', /playstation|ps[345]\b|xbox|nintendo|switch|steam ?deck/i],
  ['tv', /tv|chromecast|roku|fire ?stick|apple ?tv|shield|bravia|webos|tizen/i],
  ['printer', /print|epson|canon|brother|laserjet|officejet|deskjet/i],
  ['speaker', /sonos|echo|alexa|homepod|google ?home|nest ?(audio|mini)|speaker/i],
  ['watch', /watch/i],
  ['camera', /camera|\bcam\b|\bring\b|arlo|hikvision|dahua|reolink|ezviz/i],
  ['nas', /\bnas\b|synology|qnap|diskstation|truenas|unraid|dlna|media ?server/i],
  ['bulb', /\bhue\b|bulb|lamp|tuya|shelly|sonoff|tapo|kasa|meross|espressif|yeelight|wiz/i],
  ['laptop', /laptop|macbook|notebook|thinkpad|zenbook|vivobook/i],
  ['router', /\bswitch\b|\bGS\d{3}|\bTL-SG|repeater|extender|\bmesh\b|access ?point|\borbi\b|deco\b/i],
  ['desktop', /desktop|-pc\b|^pc-|imac|mac ?mini|workstation|prodesk/i],
];

/**
 * The name a device shows when the user gave it none: the one a person gave it (a speaker's room), else
 * its own name unless it is a code (BRN94DDF8278EB6), else its model, else that code. '' when nothing is known.
 */
function displayName({ friendly = '', names = [], model = '' }) {
  return friendly || names.find((name) => !looksLikeCode(name)) || model || names[0] || '';
}

/** The kind of a device, for its icon: from what it is to the network, then its names and maker. */
function kindOf({ self = false, gateway = false, names = [], vendor = '', label = '', friendly = '', model = '', services = [] }) {
  if (self) return 'desktop';
  if (gateway) return 'router';
  if (services.includes('printer')) return 'printer';
  const text = [label, friendly, model, ...names, vendor].join(' ');
  for (const [kind, pattern] of KINDS) if (pattern.test(text)) return kind;
  return 'question';
}

module.exports = {
  isLan, subnets, hostsOf, inSubnet, routeHolds, normalMac, isRandomMac, vendorOf, netbiosQuery, parseNetbios, ptrQuery,
  parsePtr, readName, shortName, kindOf, toNumber, toIp, MAX_HOSTS, servicesQuery, parseRecords, servicesInfo,
  mdnsSaid, parseDhcp, looksLikeCode, appleModel, SSDP_SEARCH, ssdpLocation, parseUpnp, pageTitle, pageRedirect, displayName,
};
