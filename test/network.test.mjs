import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const parts = require('../src/main/netparts.js');
const { Network, parseTailscale, magicPacket } = require('../src/main/network.js');

const lan = (address, cidr = `${address}/24`, mac = '30:56:0f:90:a7:30') => ({ address, cidr, mac, family: 'IPv4', internal: false });

test('subnets: home networks only, the one with the gateway first, wide ones cut', () => {
  const found = parts.subnets({
    Ethernet: [lan('192.168.0.29')],
    'Wi-Fi': [lan('10.1.2.3', '10.1.2.3/16')],
    Tailscale: [lan('100.101.102.103', '100.101.102.103/32')],
    'vEthernet (WSL)': [lan('172.20.0.1', '172.20.0.1/20')],
    Loopback: [{ address: '127.0.0.1', cidr: '127.0.0.1/8', family: 'IPv4', internal: true }],
  }, '192.168.0.1');
  assert.deepEqual(found.map((s) => s.cidr), ['192.168.0.0/24', '10.1.0.0/22']);
  assert.equal(found[0].hasGateway, true);
  assert.equal(found[0].mac, '30:56:0F:90:A7:30');
  const hosts = parts.hostsOf(found[0]);
  assert.equal(hosts.length, 253); // 254 usable minus this PC.
  assert.ok(!hosts.includes('192.168.0.29') && !hosts.includes('192.168.0.0') && !hosts.includes('192.168.0.255'));
  assert.equal(parts.hostsOf(found[1]).length, 1021);
});

test('MAC addresses: normal form, multicast and random ones', () => {
  assert.equal(parts.normalMac('48-83-c7-bb-ef-54'), '48:83:C7:BB:EF:54');
  assert.equal(parts.normalMac('ff-ff-ff-ff-ff-ff'), '');
  assert.equal(parts.normalMac('01-00-5e-00-00-fb'), '');
  assert.equal(parts.normalMac('00-00-00-00-00-00'), '');
  assert.equal(parts.isRandomMac('DA:A1:19:00:00:01'), true);
  assert.equal(parts.isRandomMac('F0:B4:79:00:00:01'), false);
  assert.equal(parts.vendorOf('F0:B4:79:00:00:01'), 'Apple');
  assert.equal(parts.vendorOf('B8:27:EB:12:34:56'), 'Raspberry Pi Foundation');
  assert.equal(parts.vendorOf('DA:A1:19:00:00:01'), '');
});

test('NetBIOS: the question for "*" and the computer name of an answer', () => {
  const query = parts.netbiosQuery(0x1234);
  assert.equal(query.length, 50);
  assert.equal(query.subarray(13, 45).toString(), `CK${'A'.repeat(30)}`);
  const entry = (name, suffix, flags) => Buffer.concat([Buffer.from(name.padEnd(15, ' '), 'latin1'), Buffer.from([suffix, flags >> 8, flags & 255])]);
  const answer = Buffer.concat([
    Buffer.from([0x12, 0x34, 0x84, 0, 0, 0, 0, 1, 0, 0, 0, 0]),
    query.subarray(12, 46),
    Buffer.from([0, 0x21, 0, 1, 0, 0, 0, 0, 0, 0]),
    Buffer.from([3]),
    entry('WORKGROUP', 0, 0x8400),
    entry('HOME-LAPTOP', 0x20, 0x0400),
    entry('HOME-LAPTOP', 0, 0x0400),
    Buffer.alloc(6),
  ]);
  assert.equal(parts.parseNetbios(answer), 'HOME-LAPTOP');
  assert.equal(parts.parseNetbios(Buffer.alloc(5)), '');
});

test('mDNS: the PTR question and an answer with a compressed name', () => {
  const query = parts.ptrQuery('192.168.0.33', 7);
  assert.equal(parts.readName(query, 12).name, '33.0.168.192.in-addr.arpa');
  assert.deepEqual([...query.subarray(-4)], [0, 12, 0x80, 1]);
  const name = Buffer.from([10, ...Buffer.from('iPhone-Ana'), 5, ...Buffer.from('local'), 0]);
  // The answer: the question again, then a PTR record whose own name points back at it (offset 12).
  const full = Buffer.concat([
    Buffer.from([0, 7, 0x84, 0, 0, 1, 0, 1, 0, 0, 0, 0]),
    query.subarray(12),
    Buffer.from([0xc0, 12, 0, 12, 0x80, 1, 0, 0, 0, 120, 0, name.length]),
    name,
  ]);
  assert.equal(parts.parsePtr(full), 'iPhone-Ana.local');
  assert.equal(parts.shortName('iPhone-Ana.local'), 'iPhone-Ana');
  assert.equal(parts.shortName('nas.home.'), 'nas');
  assert.equal(parts.parsePtr(Buffer.alloc(3)), '');
});

test('devices that speak to the whole network: mDNS answers and DHCP requests', () => {
  const name = (text) => Buffer.concat([...text.split('.').map((label) => Buffer.concat([Buffer.from([Buffer.byteLength(label)]), Buffer.from(label)])), Buffer.from([0])]);
  const record = (owner, type, data) => {
    const head = Buffer.alloc(10);
    head.writeUInt16BE(type, 0);
    head.writeUInt16BE(1, 2);
    head.writeUInt16BE(data.length, 8);
    return Buffer.concat([name(owner), head, data]);
  };
  const packet = (flags, records) => Buffer.concat([Buffer.from([0, 0, flags, 0, 0, 0, 0, records.length, 0, 0, 0, 0]), ...records]);
  const said = [
    record('_companion-link._tcp.local', 12, name('Phone of Sam._companion-link._tcp.local')),
    record('Phone of Sam._companion-link._tcp.local', 16, Buffer.from('\x0crpMd=iPad8,1')),
    record('Phone-of-Sam.local', 1, Buffer.from([192, 168, 0, 33])),
  ];
  assert.deepEqual(parts.mdnsSaid(packet(0x84, said), '192.168.0.33'),
    { name: 'Phone-of-Sam', friendly: 'Phone of Sam', model: 'iPad', services: ['apple'] });
  // The address of another device names nobody, and a question lists what its sender knows of others.
  assert.equal(parts.mdnsSaid(packet(0x84, said.slice(2)), '192.168.0.34'), null);
  assert.equal(parts.mdnsSaid(packet(0, said), '192.168.0.33'), null);

  const dhcp = (options) => {
    const head = Buffer.alloc(240);
    head.set([1, 1, 6, 0]);
    head.set([0xda, 0xa1, 0x19, 0, 0, 1], 28);
    head.writeUInt32BE(0x63825363, 236);
    return Buffer.concat([head, ...options.map(([code, text]) => Buffer.concat([Buffer.from([code, text.length]), Buffer.from(text)])), Buffer.from([255])]);
  };
  assert.deepEqual(parts.parseDhcp(dhcp([[53, '\x01'], [12, 'Galaxy-S22'], [60, 'android-dhcp-14']])),
    { mac: 'DA:A1:19:00:00:01', name: 'Galaxy-S22', model: 'Android' });
  assert.equal(parts.parseDhcp(dhcp([[53, '\x01']])), null);
  assert.equal(parts.parseDhcp(Buffer.alloc(300)), null);
  assert.equal(parts.parseDhcp(dhcp([[12, 'cut']]).subarray(0, 243))?.name ?? '', 'c'.slice(0, 1));
});

test('kinds: from the network role, then names and maker', () => {
  assert.equal(parts.kindOf({ self: true }), 'desktop');
  assert.equal(parts.kindOf({ gateway: true }), 'router');
  assert.equal(parts.kindOf({ names: ['iPhone-de-Alex'] }), 'phone');
  assert.equal(parts.kindOf({ names: ['BRN94DDF8278EB6'], vendor: 'Brother Industries' }), 'printer');
  assert.equal(parts.kindOf({ names: ['HOME-LAPTOP'] }), 'laptop');
  assert.equal(parts.kindOf({ label: 'PS5 salon' }), 'console');
  assert.equal(parts.kindOf({ vendor: 'Netgear' }), 'question');
  assert.equal(parts.kindOf({ names: ['Spring-box'] }), 'question');
});

/** An mDNS answer as a printer gives it: the instance of its IPP service, and its TXT. */
function printerAnswer() {
  const name = (text) => Buffer.concat([...text.split('.').map((label) => Buffer.concat([Buffer.from([Buffer.byteLength(label)]), Buffer.from(label)])), Buffer.from([0])]);
  const record = (owner, type, data) => Buffer.concat([name(owner), Buffer.from([0, type, 0, 1, 0, 0, 0, 120, data.length >> 8, data.length & 255]), data]);
  const txt = Buffer.concat(['txtvers=1', 'ty=Brother MFC-L3740CDW series', 'product=(Brother MFC-L3740CDW series)'].map((item) => Buffer.concat([Buffer.from([item.length]), Buffer.from(item)])));
  return Buffer.concat([
    Buffer.from([0, 0, 0x84, 0, 0, 0, 0, 3, 0, 0, 0, 0]),
    record('_ipp._tcp.local', 12, name('Brother MFC-L3740CDW series._ipp._tcp.local')),
    record('Brother MFC-L3740CDW series._ipp._tcp.local', 16, txt),
    record('BRN94DDF8278EB6.local', 1, Buffer.from([192, 168, 0, 37])),
  ]);
}

test('what devices say they are: mDNS services, UPnP descriptions, web pages', () => {
  const question = parts.servicesQuery(7);
  assert.equal(question.readUInt16BE(0), 7);
  assert.ok(question.readUInt16BE(4) > 10);
  const records = parts.parseRecords(printerAnswer());
  assert.deepEqual(records.map((record) => record.type), [12, 16, 1]);
  assert.equal(records[2].data, '192.168.0.37');
  assert.deepEqual(parts.servicesInfo(records), { friendly: 'Brother MFC-L3740CDW series', model: 'Brother MFC-L3740CDW series', services: ['printer'] });
  assert.deepEqual(parts.parseRecords(Buffer.alloc(5)), []);
  // A speaker named by its owner, and an Apple model code.
  const cast = parts.servicesInfo([
    { name: '_googlecast._tcp.local', type: 12, data: 'Chromecast-Ultra-1f2e3d4c5b6a79881f2e3d4c5b6a7988._googlecast._tcp.local' },
    { name: 'Chromecast-Ultra-1f2e3d4c5b6a79881f2e3d4c5b6a7988._googlecast._tcp.local', type: 16, data: { fn: 'Salon', md: 'Chromecast Ultra' } },
  ]);
  assert.deepEqual(cast, { friendly: 'Salon', model: 'Chromecast Ultra', services: ['cast'] });
  assert.equal(parts.servicesInfo([{ name: 'Mac._device-info._tcp.local', type: 16, data: { model: 'MacBookPro18,3' } }]).model, 'MacBook Pro');
  assert.equal(parts.servicesInfo([{ name: '6C4A85C1D2E3@Cuisine._raop._tcp.local', type: 0, data: '' }, { name: '_raop._tcp.local', type: 12, data: '6C4A85C1D2E3@Cuisine._raop._tcp.local' }]).friendly, 'Cuisine');

  assert.equal(parts.ssdpLocation('HTTP/1.1 200 OK\r\nLOCATION: http://192.168.0.1:80/RootDevice.xml\r\n\r\n'), 'http://192.168.0.1:80/RootDevice.xml');
  assert.deepEqual(parts.parseUpnp('<root><device><deviceType>urn:schemas-upnp-org:device:InternetGatewayDevice:1</deviceType><friendlyName>SAGEM F@ST3286</friendlyName><manufacturer>SAGEM</manufacturer><modelName>F@ST3286</modelName><modelNumber>F@ST3286</modelNumber></device></root>'),
    { friendly: '', model: 'SAGEM F@ST3286' });
  assert.deepEqual(parts.parseUpnp('<friendlyName>[TV] Samsung 7 Series (55)</friendlyName><manufacturer>Samsung Electronics</manufacturer><modelName>UE55RU7105</modelName>'),
    { friendly: '[TV] Samsung 7 Series (55)', model: 'Samsung Electronics UE55RU7105' });
  assert.deepEqual(parts.parseUpnp('<deviceType>urn:schemas-wifialliance-org:device:WFADevice:1</deviceType><friendlyName>WFADevice</friendlyName>'), { friendly: '', model: '' });

  assert.equal(parts.pageTitle('<html><title>NETGEAR GS308EPP</title>'), 'NETGEAR GS308EPP');
  assert.equal(parts.pageTitle('<title>Redirect to Login</title>'), '');
  assert.equal(parts.pageTitle('<title>Mon Modem</title>'), '');
  assert.equal(parts.pageRedirect('<script>\n\ttop.location.href = "/login.cgi";\n</script>'), '/login.cgi');
  assert.equal(parts.pageRedirect('<meta http-equiv="refresh" content="0; url=/home.html">'), '/home.html');
  assert.equal(parts.pageRedirect('<script>window.location = "http://evil.example/"</script>'), '');
  assert.equal(parts.pageRedirect('<script>window.location = "//evil.example/"</script>'), '');

  // The name shown: one a person gave, the device's own unless a code, its model, then the code.
  assert.equal(parts.displayName({ names: ['BRN94DDF8278EB6'], model: 'Brother MFC-L3740CDW series' }), 'Brother MFC-L3740CDW series');
  assert.equal(parts.displayName({ names: ['HOME-LAPTOP'], model: 'HP' }), 'HOME-LAPTOP');
  assert.equal(parts.displayName({ friendly: 'Salon', names: ['Chromecast-1f2e3d4c'] }), 'Salon');
  assert.equal(parts.displayName({ names: ['BRN94DDF8278EB6'] }), 'BRN94DDF8278EB6');
  assert.equal(parts.displayName({}), '');
  assert.equal(parts.kindOf({ model: 'NETGEAR GS308EPP', vendor: 'Netgear' }), 'router');
  assert.equal(parts.kindOf({ names: ['NPI1234'], services: ['printer'] }), 'printer');
});

test('Tailscale status and the Wake-on-LAN packet', () => {
  const status = parseTailscale(JSON.stringify({
    BackendState: 'Running', CurrentTailnet: { Name: 'me@example.com' },
    Self: { ID: '1', HostName: 'PC', DNSName: 'pc.tail.ts.net.', OS: 'windows', TailscaleIPs: ['100.1.1.1'] },
    Peer: {
      a: { ID: '2', HostName: 'phone', OS: 'iOS', TailscaleIPs: ['100.1.1.2'], Online: false, LastSeen: '2026-12-06T10:00:00Z' },
      b: { ID: '3', HostName: 'laptop', OS: 'windows', TailscaleIPs: ['100.1.1.3'], Online: true, LastSeen: '0001-01-01T00:00:00Z' },
    },
  }));
  assert.equal(status.running, true);
  assert.equal(status.self.dns, 'pc.tail.ts.net');
  assert.deepEqual(status.peers.map((p) => p.name), ['laptop', 'phone']);
  assert.equal(status.peers[0].lastSeen, 0);
  const packet = magicPacket('48:83:C7:BB:EF:54');
  assert.equal(packet.length, 102);
  assert.equal(packet.subarray(0, 6).toString('hex'), 'ffffffffffff');
  assert.equal(packet.subarray(96).toString('hex'), '4883c7bbef54');
});

function fakeNetwork(found, { now = () => 1000, names = new Map(), details = new Map() } = {}) {
  const store = { data: {}, saves: 0, save() { this.saves += 1; } };
  const news = [];
  const network = new Network({
    store, t: (key) => key, now, onNew: (devices) => news.push(...devices),
    gateway: async () => '192.168.0.1',
    interfaces: () => ({ Ethernet: [lan('192.168.0.29')] }),
    sweep: async () => ({ gateway: '192.168.0.1', found: new Map(found()) }),
    names: async (hosts, until) => {
      await until;
      return names;
    },
    reverse: async (ip) => (ip === '192.168.0.1' ? 'box' : ''),
    details: async () => details,
    hostname: () => 'HOME-PC',
    tailscale: async () => ({ installed: false, running: false, peers: [], self: null }),
  });
  return { network, store, news };
}

test('scans: the first one is the baseline, later newcomers are reported once', async () => {
  let found = [['192.168.0.1', '48:83:C7:BB:EF:54'], ['192.168.0.32', 'E8:D8:D1:A4:CE:A7']];
  let clock = 1000;
  const { network, news } = fakeNetwork(() => found, {
    now: () => clock,
    names: new Map([['192.168.0.32', { netbios: 'HOME-LAPTOP' }]]),
  });
  await network.scan();
  let view = network.view();
  assert.equal(view.subnet, '192.168.0.0/24');
  assert.deepEqual(view.devices.map((d) => [d.ip, d.isNew, d.online]), [
    ['192.168.0.1', false, true], ['192.168.0.29', false, true], ['192.168.0.32', false, true],
  ]);
  assert.equal(view.devices[0].gateway, true);
  assert.deepEqual(view.devices[0].names, ['box']);
  assert.equal(view.devices[1].self, true);
  assert.equal(view.devices[2].kind, 'laptop');
  assert.equal(news.length, 0);

  clock = 5000;
  found = [['192.168.0.1', '48:83:C7:BB:EF:54'], ['192.168.0.40', 'DA:A1:19:00:00:01']];
  await network.scan();
  view = network.view();
  const phone = view.devices.find((d) => d.ip === '192.168.0.40');
  assert.equal(phone.isNew, true);
  assert.equal(phone.random, true);
  assert.equal(view.devices.find((d) => d.mac === 'E8:D8:D1:A4:CE:A7').online, false);
  assert.equal(view.devices.find((d) => d.mac === 'E8:D8:D1:A4:CE:A7').lastSeen, 1000);
  assert.deepEqual(news.map((d) => d.ip), ['192.168.0.40']);

  network.rename(phone.key, '  iPhone Alex ');
  network.markKnown([phone.key]);
  assert.equal(network.view().devices.find((d) => d.key === phone.key).label, 'iPhone Alex');
  assert.equal(network.view().devices.find((d) => d.key === phone.key).isNew, false);
  await network.scan();
  assert.equal(news.length, 1);
  network.forget(phone.key);
  await network.scan();
  assert.equal(news.length, 2, 'a forgotten device comes back as new');
  assert.throws(() => network.rename('nope', 'x'), /network.unknownDevice/);
});

test('scans: one at a time, and an address taken by another device leaves the old one', async () => {
  let found = [['192.168.0.50', 'AA:00:00:00:00:01']];
  const { network } = fakeNetwork(() => found);
  await Promise.all([network.scan(), network.scan()]);
  assert.equal(network.store.data.lastScanId, 1);
  found = [['192.168.0.50', 'B8:27:EB:00:00:02']];
  await network.scan();
  const old = network.view().devices.find((d) => d.mac === 'AA:00:00:00:00:01');
  assert.equal(old.ip, '');
  assert.equal(old.online, false);
});

test('scans: what a device says it is is kept, and this PC gets its own name', async () => {
  const details = new Map([['192.168.0.37', { friendly: '', model: 'Brother MFC-L3740CDW series', services: ['printer', 'scanner'] }]]);
  const { network } = fakeNetwork(() => [['192.168.0.37', '94:DD:F8:27:8E:B6'], ['192.168.0.29', '30:56:0F:90:A7:30']], {
    details, names: new Map([['192.168.0.37', { mdns: 'BRN94DDF8278EB6' }]]),
  });
  await network.scan();
  const printer = () => network.view().devices.find((d) => d.ip === '192.168.0.37');
  assert.equal(printer().name, 'Brother MFC-L3740CDW series');
  assert.deepEqual(printer().services, ['printer', 'scanner']);
  assert.equal(printer().kind, 'printer');
  assert.equal(network.view().devices.find((d) => d.self).name, 'HOME-PC');
  // Silent on the next scan: it keeps what it said.
  details.clear();
  await network.scan();
  assert.equal(printer().model, 'Brother MFC-L3740CDW series');
});

test('the home address carried by Tailscale: routes, state, and asking only this PC\'s address', async () => {
  assert.equal(parts.routeHolds('192.168.0.0/24', '192.168.0.29'), true);
  assert.equal(parts.routeHolds('192.168.0.29/32', '192.168.0.29'), true);
  assert.equal(parts.routeHolds('192.168.0.28/32', '192.168.0.29'), false);
  assert.equal(parts.routeHolds('0.0.0.0/0', '192.168.0.29'), false); // an exit node, not a route
  assert.equal(parts.routeHolds('fd7a::/48', '192.168.0.29'), false);
  assert.deepEqual(parseTailscale(JSON.stringify({ BackendState: 'Running', Self: { ID: '1', PrimaryRoutes: ['192.168.0.29/32'] } })).self.routes,
    ['192.168.0.29/32']);

  const asked = [];
  let tail = { installed: true, running: true, peers: [], self: { routes: [] }, advertised: ['10.9.0.0/16'] };
  const store = { data: {}, save() {} };
  const network = new Network({
    store, t: (key) => key, tailscale: async () => tail,
    advertise: async (routes) => {
      asked.push(routes);
      tail = { ...tail, advertised: routes };
    },
  });
  assert.equal(network.homeShare('192.168.0.29'), 'off'); // not read yet
  await network.refreshTailscale();
  assert.equal(network.homeShare(''), 'nohome');
  assert.equal(network.homeShare('192.168.0.29'), 'none');
  await network.shareHomeAddress('192.168.0.29');
  assert.deepEqual(asked.at(-1), ['10.9.0.0/16', '192.168.0.29/32']); // the other route stays
  assert.equal(network.homeShare('192.168.0.29'), 'waiting');
  // The PC's address changed: the old one HubStation asked goes, the new one comes.
  await network.shareHomeAddress('192.168.0.40');
  assert.deepEqual(asked.at(-1), ['10.9.0.0/16', '192.168.0.40/32']);
  tail = { ...tail, self: { routes: ['192.168.0.40/32'] } };
  await network.refreshTailscale();
  assert.equal(network.homeShare('192.168.0.40'), 'on');
  await assert.rejects(network.shareHomeAddress('100.1.1.1'), /phone.shareNoHome/);
  tail = { ...tail, running: false };
  await network.refreshTailscale();
  assert.equal(network.homeShare('192.168.0.40'), 'off');
  await assert.rejects(network.shareHomeAddress('192.168.0.40'), /phone.shareNoTailscale/);
  tail = { installed: false, running: false, peers: [], self: null, advertised: [] };
  await network.refreshTailscale();
  assert.equal(network.homeShare('192.168.0.40'), 'missing');
});

test('names heard between the scans: kept for a device not found yet, then across scans', async () => {
  const mac = 'DA:A1:19:00:00:01';
  const { network, store } = fakeNetwork(() => [['192.168.0.40', mac]]);
  network.hear({ mac, name: 'Galaxy-S22', model: 'Android' });
  await network.scan();
  const phone = () => network.view().devices.find((d) => d.mac === mac);
  assert.equal(phone().name, 'Galaxy-S22');
  assert.equal(phone().model, 'Android');
  await network.scan();
  assert.equal(phone().name, 'Galaxy-S22', 'a silent scan keeps the name heard');
  const { saves } = store;
  network.hear({ mac, name: 'Galaxy-S22' });
  assert.equal(store.saves, saves, 'the same name again changes nothing');
  // By address: what the device calls itself, then the name the user typed for the paired phone.
  network.hear({ ip: '192.168.0.40', friendly: 'Sam' });
  network.hear({ ip: '192.168.0.40', friendly: 'Other' });
  assert.equal(phone().name, 'Sam');
  network.hear({ ip: '192.168.0.40', friendly: 'My phone', sure: true });
  assert.equal(phone().name, 'My phone');
});
