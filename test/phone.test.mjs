import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { Phone, isPrivate, viaOf, deviceKind, addresses, withSwitcher } = require('../src/main/phone.js');
const { Tools, alive } = require('../src/main/tools.js');

const KEY = 'k'.repeat(43);

test('private networks only: home, link-local, loopback, Tailscale', () => {
  for (const ip of ['192.168.0.12', '10.0.0.5', '172.16.3.4', '127.0.0.1', '::1', '::ffff:192.168.1.9', '100.101.102.103', 'fd7a:115c:a1e0::1', '169.254.1.1']) {
    assert.equal(isPrivate(ip), true, ip);
  }
  for (const ip of ['8.8.8.8', '100.128.0.1', '172.32.0.1', '::ffff:1.2.3.4', '2a01:cb00::1', '']) assert.equal(isPrivate(ip), false, ip);
  assert.equal(deviceKind('Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X)'), 'iphone');
  assert.equal(deviceKind('Mozilla/5.0 (Linux; Android 15)'), 'android');
  const list = addresses(47800, {
    Tailscale: [{ address: '100.101.102.103', family: 'IPv4', internal: false }],
    Ethernet: [{ address: '192.168.0.29', family: 'IPv4', internal: false }],
    'vEthernet (WSL)': [{ address: '172.20.0.1', family: 'IPv4', internal: false }],
  });
  assert.deepEqual(list.map((a) => [a.url, a.tailscale]), [['http://192.168.0.29:47800', false], ['http://100.101.102.103:47800', true]]);
});

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'hubstation-test-'));
}

test('tools: a link counts only while its program runs and with a valid key', async () => {
  const dir = tempDir();
  const tools = new Tools({ linksDir: dir, running: async () => new Set(['gearscope.exe']), exists: (file) => /GearScope|mediashelf/i.test(file) });
  const write = (data) => fs.writeFileSync(path.join(dir, 'filedeck.json'), JSON.stringify({ id: 'filedeck', port: 5000, key: KEY, pid: process.pid, ...data }));
  write({});
  assert.equal(tools.link('filedeck').port, 5000);
  write({ key: 'short' });
  assert.equal(tools.link('filedeck'), null);
  write({ pid: 999999999 });
  assert.equal(tools.link('filedeck'), null);
  write({ id: 'other' });
  assert.equal(tools.link('filedeck'), null);
  assert.equal(tools.link('../settings'), null);
  write({});
  const list = await tools.list();
  assert.deepEqual(list.map((tool) => [tool.id, tool.installed, tool.running, tool.linked]), [
    ['clipshelf', false, false, false], ['filedeck', true, true, true], ['gearscope', true, true, false], ['pageforge', false, false, false],
  ]);
  assert.equal(list[3].phone, false);
  assert.equal(list[1].icon, '/ui/tools/filedeck.png');
  assert.throws(() => tools.launch('clipshelf'), /tool.notInstalled/);
  assert.equal(alive(process.pid), true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('tools: a stopped tool is started once in the background, and its link awaited', async () => {
  const dir = tempDir();
  const started = [];
  const tools = new Tools({
    linksDir: dir,
    running: async () => new Set(),
    exists: (file) => /mediashelf/i.test(file),
    wait: 3000,
    launch: (exe, args) => {
      started.push([exe, args]);
      setTimeout(() => fs.writeFileSync(path.join(dir, 'filedeck.json'), JSON.stringify({ id: 'filedeck', port: 5000, key: KEY, pid: process.pid, background: true })), 400);
    },
  });
  assert.equal((await tools.list())[1].startable, true);
  const [first, second] = await Promise.all([tools.serve('filedeck'), tools.serve('filedeck')]);
  assert.equal(first.port, 5000);
  assert.equal(second, first);
  assert.equal(started.length, 1);
  assert.match(started[0][0], /FileDeck.exe$/);
  assert.deepEqual(started[0][1], ['--hub-serve']);
  const list = await tools.list();
  assert.deepEqual([list[1].linked, list[1].background, list[1].startable], [true, true, false]);
  // Not installed: nothing started, no wait.
  assert.equal(await tools.serve('clipshelf'), null);
  assert.equal(started.length, 1);
  // Started but never linked (an old version): null once the wait is over.
  fs.rmSync(path.join(dir, 'filedeck.json'));
  const slow = new Tools({ linksDir: dir, running: async () => new Set(), exists: (file) => /mediashelf/i.test(file), wait: 600, launch: () => {} });
  assert.equal(await slow.serve('filedeck'), null);
  fs.rmSync(dir, { recursive: true, force: true });
});

/** A phone server on 127.0.0.1 with a fake tool behind it. */
async function setup() {
  const dir = tempDir();
  const seen = [];
  const tool = http.createServer((req, res) => {
    seen.push({ url: req.url, headers: req.headers });
    if (req.url.startsWith('/page')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ETag: '"1"' });
      res.end('<html><body><p>Clips</p></body></html>\n');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/plain', 'Set-Cookie': 'x=1' });
    res.end(`tool ${req.url}`);
  });
  await new Promise((resolve) => tool.listen(0, '127.0.0.1', resolve));
  fs.writeFileSync(path.join(dir, 'filedeck.json'), JSON.stringify({ id: 'filedeck', port: tool.address().port, key: KEY, pid: process.pid }));
  const settings = { data: { phone: { on: true, port: 0 } }, save() {} };
  const calls = [];
  const phone = new Phone({
    settings,
    // No program of this PC is ever started by the tests.
    tools: new Tools({ linksDir: dir, running: async () => new Set(), exists: () => false }),
    t: (key) => key,
    hello: () => ({ language: 'fr', theme: 'grey', accent: 'cyan' }),
    state: async () => ({ tools: [] }),
    actions: { scan: async () => { calls.push('scan'); return 'scanned'; }, phoneOn: () => calls.push('phoneOn') },
    listen: (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', resolve)),
  });
  await phone.start();
  const base = `http://127.0.0.1:${phone.server.address().port}`;
  const close = async () => {
    await phone.stop();
    tool.close();
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return { phone, base, seen, calls, close, settings };
}

test('pairing: a code once, five wrong ones change it, the cookie opens the rest', async () => {
  const { phone, base, close, settings } = await setup();
  try {
    const pair = (code, headers = { 'X-Hub': '1' }) => fetch(`${base}/api/pair`, { method: 'POST', headers, body: JSON.stringify({ code }) });
    assert.equal((await pair(phone.code, {})).status, 403);
    const first = phone.code;
    for (let i = 0; i < 5; i += 1) assert.ok((await (await pair('000000' === first ? '111111' : '000000')).json()).error);
    assert.notEqual(phone.code, first, 'five wrong codes change it');
    const good = await pair(phone.code);
    const cookie = good.headers.get('set-cookie');
    assert.match(cookie, /^hubstation=[\w-]+; Path=\/; Max-Age=\d+; HttpOnly; SameSite=Strict$/);
    const token = cookie.split(';')[0];
    assert.equal(settings.data.phone.devices.length, 1);
    assert.ok(!JSON.stringify(settings.data).includes(token.split('=')[1]), 'only the hash of the token is kept');
    assert.equal((await fetch(`${base}/api/state`)).status, 401);
    const state = await (await fetch(`${base}/api/state`, { headers: { cookie: token } })).json();
    assert.equal(state.value.me.kind, 'other');
    const hello = await (await fetch(`${base}/api/hello`, { headers: { cookie: token } })).json();
    assert.equal(hello.value.paired, true);
    phone.forget(settings.data.phone.devices[0].id);
    assert.equal((await fetch(`${base}/api/state`, { headers: { cookie: token } })).status, 401);
  } finally {
    await close();
  }
});

test('pairing: the code changes every minute, the one before still works a few seconds', async () => {
  const { phone, base, close } = await setup();
  try {
    const pair = (code) => fetch(`${base}/api/pair`, { method: 'POST', headers: { 'X-Hub': '1' }, body: JSON.stringify({ code }) })
      .then((answer) => answer.json()).then((answer) => (answer.value ? 'paired' : 'refused'));
    assert.ok(phone.codeTimer, 'a change is planned while the server runs');
    const view = phone.view();
    assert.equal(view.codeLife, 60e3);
    assert.ok(view.codeEnds > Date.now() + 50e3 && view.codeEnds <= Date.now() + 60e3);
    // The minute ends: a new code, and the one before for a few seconds.
    let old = phone.code;
    phone.newCode({ grace: true });
    assert.notEqual(phone.code, old);
    assert.equal(await pair(old), 'paired', 'the code before, typed as the minute ended');
    assert.equal(phone.previous, null, 'a pairing ends both codes');
    old = phone.code;
    phone.newCode({ grace: true });
    phone.previous.until = Date.now() - 1;
    assert.equal(await pair(old), 'refused', 'too late for the code before');
    // A code changed by hand or by a pairing leaves no way back.
    old = phone.code;
    phone.newCode();
    assert.equal(await pair(old), 'refused');
    await phone.stop();
    assert.equal(phone.codeTimer, null, 'no change planned once stopped');
  } finally {
    await close();
  }
});

test('the relay: key and phone added, cookies dropped both ways; phone actions limited', async () => {
  const { phone, base, seen, calls, close } = await setup();
  try {
    const answer = await fetch(`${base}/api/pair`, { method: 'POST', headers: { 'X-Hub': '1', 'User-Agent': 'iPhone' }, body: JSON.stringify({ code: phone.code }) });
    const cookie = answer.headers.get('set-cookie').split(';')[0];
    const id = phone.data.devices[0].id;
    const bare = await fetch(`${base}/t/filedeck`, { headers: { cookie }, redirect: 'manual' });
    assert.equal(bare.headers.get('location'), '/t/filedeck/');
    const page = await fetch(`${base}/t/filedeck/ui/x.js?v=2`, { headers: { cookie, 'x-hub-key': 'forged', 'x-hub-device': 'forged' } });
    assert.equal(await page.text(), 'tool /ui/x.js?v=2');
    assert.equal(page.headers.get('set-cookie'), null);
    const got = seen.at(-1);
    assert.equal(got.headers['x-hub-key'], KEY);
    assert.equal(got.headers['x-hub-device'], id);
    assert.equal(got.headers['x-hub-prefix'], '/t/filedeck/');
    assert.equal(got.headers.cookie, undefined);
    // A tool's page gets the switcher of tools; its other files come as they are.
    const html = await fetch(`${base}/t/filedeck/page`, { headers: { cookie } });
    const body = await html.text();
    assert.match(body, /<p>Clips<\/p><link rel="stylesheet" href="\/ui\/app\/switcher.css"><script type="module" src="\/ui\/app\/switcher.js"><\/script><\/body>/);
    assert.equal(Number(html.headers.get('content-length')), Buffer.byteLength(body));
    assert.equal(html.headers.get('etag'), null);
    assert.equal(withSwitcher('<p>no body</p>'), '<p>no body</p><link rel="stylesheet" href="/ui/app/switcher.css"><script type="module" src="/ui/app/switcher.js"></script>');
    assert.equal((await fetch(`${base}/ui/app/switcher.js`, { headers: { cookie } })).status, 200);
    const unknown = await fetch(`${base}/t/clipshelf/`, { headers: { cookie, accept: 'text/html' }, redirect: 'manual' });
    assert.equal(unknown.headers.get('location'), '/?open=clipshelf');
    const api = await fetch(`${base}/t/clipshelf/api/state`, { headers: { cookie } });
    assert.equal(api.status, 503);
    const post = (name) => fetch(`${base}/api/${name}`, { method: 'POST', headers: { cookie, 'X-Hub': '1' }, body: '{}' }).then((r) => r.json());
    assert.deepEqual(await post('scan'), { value: 'scanned' });
    assert.equal((await post('phoneOn')).error, 'main.denied');
    assert.deepEqual(calls, ['scan']);
    assert.equal((await fetch(`${base}/main/phone.js`, { headers: { cookie } })).status, 404);
    assert.equal((await fetch(`${base}/ui/app/%2e%2e/%2e%2e/main/phone.js`, { headers: { cookie } })).status, 404);
    assert.equal((await fetch(`${base}/ui/app/kit.js`)).status, 200);
    const manifest = await (await fetch(`${base}/manifest.webmanifest`)).json();
    assert.equal(manifest.display, 'standalone');
  } finally {
    await close();
  }
});

test('how a phone reaches the PC: home network or Tailscale', () => {
  assert.equal(viaOf('192.168.0.40'), 'home');
  assert.equal(viaOf('::ffff:192.168.0.40'), 'home');
  assert.equal(viaOf('100.101.102.103'), 'tailscale');
  assert.equal(viaOf('::ffff:100.64.0.1'), 'tailscale');
  assert.equal(viaOf('100.128.0.1'), 'home');
});

test('a request from the PC\'s own home address came through Tailscale', () => {
  assert.equal(viaOf('192.168.0.29', ['192.168.0.29']), 'tailscale');
  assert.equal(viaOf('::ffff:192.168.0.29', ['192.168.0.29']), 'tailscale');
  assert.equal(viaOf('192.168.0.40', ['192.168.0.29']), 'home');
});

test('tools the phones used lately are started ahead when the page opens', async () => {
  const { phone, close } = await setup();
  try {
    const asked = [];
    phone.tools = { serve: async (id) => asked.push(id) };
    phone.data.served = { filedeck: Date.now() - 1000, clipshelf: Date.now() - 30 * 86400e3 };
    phone.warmTools();
    assert.deepEqual(asked, ['filedeck']);
  } finally {
    await close();
  }
});
