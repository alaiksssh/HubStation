import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ipp = require('../src/main/ipp.js');
const parts = require('../src/main/printparts.js');
const { Printer } = require('../src/main/printer.js');
const { Phone } = require('../src/main/phone.js');
const { startFakePrinter, blankJpeg } = require('./fakePrinter.cjs');

const { TAG, GROUP } = ipp;
const t = (key, params) => (params ? `${key} ${JSON.stringify(params)}` : key);
const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hubstation-printer-'));
const settingsOf = (data = {}) => ({ data, saved: 0, save() { this.saved += 1; } });

test('IPP: a request and an answer, with several values, ranges and a collection', () => {
  const body = ipp.encode({
    op: ipp.OP.printJob, id: 7, data: Buffer.from('%PDF-1.4'),
    groups: [
      { group: GROUP.operation, attrs: [[TAG.charset, 'attributes-charset', 'utf-8'], [TAG.keyword, 'requested-attributes', ['a', 'b']]] },
      { group: GROUP.job, attrs: ipp.jobTemplate({ copies: 2, sides: 'two-sided-long-edge', color: 'monochrome', pages: [[1, 3], [5, 5]] }) },
    ],
  });
  assert.equal(body.readUInt16BE(0), 0x0200);
  assert.equal(body.readUInt16BE(2), ipp.OP.printJob);
  assert.ok(body.subarray(-8).toString() === '%PDF-1.4');
  const decoded = ipp.decode(body.subarray(0, body.length - 8));
  assert.equal(decoded.id, 7);
  const [op] = ipp.groupAttrs(decoded, GROUP.operation);
  assert.deepEqual([...op['requested-attributes']], ['a', 'b']);
  const [job] = ipp.groupAttrs(decoded, GROUP.job);
  assert.equal(job.copies, 2);
  assert.equal(job.sides, 'two-sided-long-edge');
  assert.equal(job['print-color-mode'], 'monochrome');
  assert.deepEqual(job['page-ranges'].map((r) => [...r]), [[1, 3], [5, 5]]);
  // A collection (media-col) becomes an object, and the attribute after it is read as usual.
  const answer = Buffer.concat([
    Buffer.from([2, 0, 0, 0, 0, 0, 0, 1, GROUP.printer]),
    raw(TAG.begCollection, 'media-col-ready', ''),
    raw(TAG.memberAttrName, '', 'media-size-name'),
    raw(TAG.keyword, '', 'iso_a4_210x297mm'),
    raw(TAG.endCollection, '', ''),
    raw(TAG.integer, 'marker-levels', int(20)),
    raw(TAG.integer, '', int(80)),
    Buffer.from([GROUP.end]),
  ]);
  const printer = ipp.groupAttrs(ipp.decode(answer), GROUP.printer)[0];
  assert.deepEqual(printer['media-col-ready'], { 'media-size-name': 'iso_a4_210x297mm' });
  assert.deepEqual([...printer['marker-levels']], [20, 80]);
});

function int(n) {
  const b = Buffer.alloc(4);
  b.writeInt32BE(n);
  return b;
}
function raw(tag, name, value) {
  const n = Buffer.from(name);
  const v = Buffer.isBuffer(value) ? value : Buffer.from(value);
  const head = Buffer.alloc(3);
  head[0] = tag;
  head.writeUInt16BE(n.length, 1);
  const len = Buffer.alloc(2);
  len.writeUInt16BE(v.length);
  return Buffer.concat([head, n, len, v]);
}

test('printer parts: reasons, cartridges, page ranges, kinds of files', () => {
  assert.deepEqual(parts.reasons(['none']), []);
  assert.deepEqual(parts.reasons(['media-empty-error', 'toner-low-warning', 'toner-low-report', 'other']), [
    { name: 'media-empty', level: 'error' }, { name: 'toner-low', level: 'warning' },
  ]);
  const supplies = parts.supplies({ 'marker-names': ['BK', 'C'], 'marker-colors': ['#000000', '#00FFFF#FF00FF'], 'marker-levels': [8, -3], 'marker-low-levels': [10, 10] });
  assert.deepEqual(supplies.map((s) => [s.name, s.color, s.level, s.isLow]), [['BK', '#000000', 8, true], ['C', '#00FFFF', null, false]]);
  assert.equal(parts.pageRanges(''), null);
  assert.deepEqual(parts.pageRanges(' 5, 1-3 '), [[1, 3], [5, 5]]);
  for (const bad of ['0', '3-1', '1-3,2', 'a']) assert.throws(() => parts.pageRanges(bad));
  assert.equal(parts.printKind('x.bin', Buffer.from('%PDF-1.7')), 'pdf');
  assert.equal(parts.printKind('photo', Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'jpeg');
  assert.equal(parts.printKind('a.png', Buffer.from([0x89, 0x50, 0x4e, 0x47])), 'image');
  assert.equal(parts.printKind('notes.txt', Buffer.from('hi')), 'text');
  assert.equal(parts.printKind('report.docx', Buffer.from('PK')), null);
  assert.match(parts.layoutHtml('text', 'a<b>.txt', Buffer.from('<script>x</script>')), /&lt;script&gt;/);
  assert.equal(parts.decodeText(Buffer.from([0xe9, 0x74, 0xe9])), 'été');
  assert.equal(parts.safeScanFile('Scan 1.pdf'), 'Scan 1.pdf');
  for (const bad of ['../x.pdf', 'a\\b.pdf', 'x.exe', '.pdf', 'C:x.pdf']) assert.equal(parts.safeScanFile(bad), null, bad);
});

test('scanner parts: the request, the status, the capabilities', () => {
  const xml = parts.scanSettings({ source: 'Feeder', color: 'Grayscale8', dpi: 200 });
  assert.match(xml, /<pwg:InputSource>Feeder<\/pwg:InputSource>/);
  assert.match(xml, /<scan:XResolution>200</);
  assert.match(xml, /<pwg:Width>2480</);
  assert.deepEqual(parts.scannerStatus('<scan:ScannerStatus><pwg:State>Idle</pwg:State><scan:AdfState>ScannerAdfLoaded</scan:AdfState></scan:ScannerStatus>'), { state: 'Idle', adf: 'ScannerAdfLoaded' });
  const caps = parts.scannerCaps('<scan:Adf><x/></scan:Adf><scan:XResolution>300</scan:XResolution><scan:XResolution>100</scan:XResolution><scan:ColorMode>RGB24</scan:ColorMode>');
  assert.deepEqual([caps.feeder, caps.duplex, caps.resolutions, caps.colors], [true, false, [100, 300], ['RGB24']]);
});

test('the PDF of scanned pages: one page per JPEG, sizes from the resolution, a valid table', () => {
  const pages = [blankJpeg(2480, 3507), blankJpeg(1240, 1754, 1)];
  assert.deepEqual(parts.jpegInfo(pages[1]), { width: 1240, height: 1754, channels: 1, density: 300 });
  const pdf = parts.pdfFromJpegs(pages, 300);
  const text = pdf.toString('latin1');
  assert.ok(text.startsWith('%PDF-1.4'));
  assert.match(text, /\/Count 2/);
  assert.match(text, /\/MediaBox \[0 0 595\.2 841\.68\]/);
  assert.match(text, /\/ColorSpace \/DeviceGray/);
  // Every entry of the table points at the start of its object.
  const xref = Number(/startxref\n(\d+)/.exec(text)[1]);
  const entries = text.slice(xref).split('\n').slice(3).filter((line) => / n $/.test(line));
  assert.equal(entries.length, 8);
  entries.forEach((line, at) => {
    const head = `${at + 1} 0 obj\n`;
    const offset = Number(line.slice(0, 10));
    assert.equal(text.slice(offset, offset + head.length), head);
  });
});

test('the printer: state, toner warnings once, a print job with its options, cancel', async () => {
  const fake = await startFakePrinter({ levels: [8, 80, 70, 60], reasons: ['media-empty-error'] });
  const settings = settingsOf();
  const notes = [];
  let changes = 0;
  const printer = new Printer({ settings, t, fixed: fake.address, scansDir: tempDir(), notify: (title, body) => notes.push([title, body]), onChange: () => { changes += 1; } });
  await printer.refresh();
  const view = printer.view({ pc: true });
  assert.equal(view.found, true);
  assert.equal(view.status.reachable, true);
  assert.deepEqual(view.status.supplies.map((s) => s.level), [8, 80, 70, 60]);
  assert.deepEqual(view.status.reasons, [{ name: 'media-empty', level: 'error' }]);
  assert.equal(view.scanner.state, 'Idle');
  assert.equal(view.scanner.feeder, true);
  assert.deepEqual(notes.map((note) => note[0]), ['printer.notifyLowTitle', 'printer.notifyProblemTitle']);
  await printer.refresh();
  assert.equal(notes.length, 2, 'the same warnings are not given twice');
  // A new cartridge, then low again later: warned again.
  fake.levels = [100, 80, 70, 60];
  fake.reasons = ['none'];
  await printer.refresh();
  fake.levels = [5, 80, 70, 60];
  await printer.refresh();
  assert.equal(notes.length, 3);
  assert.ok(changes > 0);

  const { id } = await printer.print({ name: 'doc.pdf', data: Buffer.from('%PDF-1.4 test'), options: { copies: 3, duplex: true, mono: true, pages: '2-4' }, from: 'iPhone' });
  const job = fake.jobs.at(-1);
  assert.equal(job.id, id);
  assert.equal(job.format, 'application/pdf');
  assert.equal(job.user, 'iPhone');
  assert.equal(job.data.toString(), '%PDF-1.4 test');
  assert.equal(job.attrs.copies, 3);
  assert.equal(job.attrs.sides, 'two-sided-long-edge');
  assert.equal(job.attrs['print-color-mode'], 'monochrome');
  assert.deepEqual([...job.attrs['page-ranges']], [2, 4]);
  await printer.print({ name: 'photo.jpg', data: blankJpeg(), options: { pages: '1' } });
  assert.equal(fake.jobs.at(-1).format, 'image/jpeg');
  assert.equal(fake.jobs.at(-1).attrs['page-ranges'], undefined, 'a photo has no pages to pick');
  await printer.refresh();
  assert.deepEqual(printer.view().active.map((item) => item.id), [id, id + 1]);
  await printer.cancel(id);
  assert.equal(fake.jobs.find((item) => item.id === id).state, 7);
  assert.equal(printer.view().jobs.find((item) => item.id === id).state, 7);
  await assert.rejects(printer.print({ name: 'a.docx', data: Buffer.from('PK') }), /printer.unsupported/);
  await assert.rejects(printer.print({ name: 'a.pdf', data: Buffer.from('%PDF'), options: { pages: '3-1' } }), /printer.badPages/);
  await assert.rejects(printer.print({ name: 'a.png', data: Buffer.from([0x89, 0x50, 0x4e, 0x47]) }), /printer.unsupported/, 'no layout without Electron');
  printer.stop();
  await fake.close();
});

test('the scanner: the feeder gives every sheet as one PDF, pages can be added, JPG gives one file per page', async () => {
  const fake = await startFakePrinter({ adf: 'ScannerAdfLoaded', feederPages: 3 });
  const dir = tempDir();
  const printer = new Printer({ settings: settingsOf(), t, fixed: fake.address, scansDir: dir });
  await printer.refresh();
  const first = await printer.scan();
  assert.match(first, /^Scan \d{4}-\d\d-\d\d \d\d-\d\d-\d\d\.pdf$/);
  assert.match(fake.scans[0], /<pwg:InputSource>Feeder</);
  let pdf = fs.readFileSync(path.join(dir, first), 'latin1');
  assert.match(pdf, /\/Count 3/);
  assert.deepEqual(fs.readdirSync(dir), [first], 'no part file left behind');
  // The glass: one page, added to the same file.
  fake.adf = 'ScannerAdfEmpty';
  assert.equal(printer.view().scan.canAdd, true);
  const added = await printer.scan({ add: true });
  assert.equal(added, first);
  assert.match(fake.scans[1], /<pwg:InputSource>Platen</);
  pdf = fs.readFileSync(path.join(dir, first), 'latin1');
  assert.match(pdf, /\/Count 4/);
  // Grey, 200 dpi, JPEG files.
  printer.setScanOptions({ color: 'Grayscale8', dpi: 200, format: 'jpg' });
  fake.adf = 'ScannerAdfLoaded';
  fake.feederPages = 2;
  const jpg = await printer.scan();
  assert.match(fake.scans[2], /Grayscale8/);
  assert.match(fake.scans[2], /<scan:XResolution>200</);
  assert.match(jpg, / - 1\.jpg$/);
  assert.equal(fs.readdirSync(dir).filter((name) => name.endsWith('.jpg')).length, 2);
  assert.equal(printer.view().scan.canAdd, false);
  await printer.listScans();
  assert.equal(printer.view().scans.length, 3);
  assert.equal(printer.scanPath('../settings.json'), null);
  assert.ok(printer.scanPath(first));
  printer.stop();
  await fake.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a check run without a fake printer never looks for one', async () => {
  const printer = new Printer({ settings: settingsOf(), t, enabled: false, devices: () => [{ key: 'a', mac: 'AA', ip: '10.0.0.9', services: ['printer'] }] });
  assert.equal(printer.target(), null);
  await printer.refresh();
  assert.equal(printer.view().found, false);
  await assert.rejects(printer.scan(), /printer.none/);
});

test('the printer is the first one of the network scan, then followed by its MAC address', () => {
  const devices = [{ key: 'a', mac: 'AA', ip: '192.168.1.20', services: ['printer'], online: true, model: 'Laser' }];
  const settings = settingsOf();
  const printer = new Printer({ settings, t, devices: () => devices });
  assert.equal(printer.target().ipp, 'http://192.168.1.20:631/ipp/print');
  assert.equal(settings.data.printer.mac, 'AA');
  devices[0].ip = '192.168.1.33';
  assert.equal(printer.target().escl, 'http://192.168.1.33/eSCL');
  assert.equal(settings.data.printer.ip, '192.168.1.33');
});

test('the phone: a file sent to the printer, a scan read back, both only for a paired phone', async () => {
  const fake = await startFakePrinter();
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, 'Scan 1.pdf'), '%PDF-1.4 scan');
  const settings = settingsOf({ phone: { on: true, port: 0, devices: [] } });
  const printer = new Printer({ settings, t, fixed: fake.address, scansDir: dir });
  await printer.refresh();
  let server = null;
  const phone = new Phone({
    settings, tools: { link: () => null, serve: async () => null }, t, printer, hello: () => ({}), state: async () => ({}), actions: {},
    listen: (srv) => new Promise((resolve) => { server = srv; srv.listen(0, '127.0.0.1', resolve); }),
  });
  await phone.start();
  const port = server.address().port;
  const token = phone.pair(phone.code, 'iPhone');
  const call = (method, url, { body, headers = {} } = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: url, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end(body);
  });
  const cookie = `hubstation=${token}`;
  let res = await call('POST', '/api/print?name=a.pdf&copies=2', { body: '%PDF-1.4 phone', headers: { 'X-Hub': '1' } });
  assert.equal(res.status, 401, 'not paired');
  res = await call('POST', '/api/print?name=a.pdf&copies=2', { body: '%PDF-1.4 phone', headers: { cookie } });
  assert.equal(res.status, 403, 'without the X-Hub header');
  res = await call('POST', '/api/print?name=a.pdf&copies=2&duplex=1', { body: '%PDF-1.4 phone', headers: { cookie, 'X-Hub': '1' } });
  assert.equal(res.status, 200);
  assert.ok(JSON.parse(res.body).value.id);
  assert.equal(fake.jobs.at(-1).data.toString(), '%PDF-1.4 phone');
  assert.equal(fake.jobs.at(-1).user, 'phone.kind.iphone');
  assert.equal(fake.jobs.at(-1).attrs.copies, 2);
  res = await call('GET', `/api/scans/${encodeURIComponent('Scan 1.pdf')}`, { headers: { cookie } });
  assert.equal(res.status, 200);
  assert.equal(res.headers['content-type'], 'application/pdf');
  assert.equal(res.body.toString(), '%PDF-1.4 scan');
  res = await call('GET', `/api/scans/${encodeURIComponent('..\\settings.json')}`, { headers: { cookie } });
  assert.equal(res.status, 404);
  res = await call('GET', '/api/scans/x.pdf');
  assert.equal(res.status, 401);
  await phone.stop();
  printer.stop();
  await fake.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
