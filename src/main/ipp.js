'use strict';
// IPP (RFC 8010/8011) over plain HTTP, written by hand so that HubStation needs no printer driver
// and no extra package: the printers of the home network all speak it on port 631.

const http = require('http');

const OP = { printJob: 0x0002, validateJob: 0x0004, cancelJob: 0x0008, getJobAttributes: 0x0009, getJobs: 0x000a, getPrinterAttributes: 0x000b };
const GROUP = { operation: 0x01, job: 0x02, end: 0x03, printer: 0x04, unsupported: 0x05 };
const TAG = {
  unsupported: 0x10, unknown: 0x12, noValue: 0x13,
  integer: 0x21, boolean: 0x22, enum: 0x23,
  octetString: 0x30, dateTime: 0x31, resolution: 0x32, rangeOfInteger: 0x33, begCollection: 0x34,
  textWithLanguage: 0x35, nameWithLanguage: 0x36, endCollection: 0x37,
  textWithoutLanguage: 0x41, nameWithoutLanguage: 0x42, keyword: 0x44, uri: 0x45, uriScheme: 0x46,
  charset: 0x47, naturalLanguage: 0x48, mimeMediaType: 0x49, memberAttrName: 0x4a,
};

// Values given as plain numbers or strings get the tag a printer expects for that attribute.
function str(buf) { return Buffer.from(String(buf), 'utf8'); }

function encodeValue(tag, value) {
  switch (tag) {
    case TAG.integer: case TAG.enum: { const b = Buffer.alloc(4); b.writeInt32BE(value); return b; }
    case TAG.boolean: return Buffer.from([value ? 1 : 0]);
    case TAG.rangeOfInteger: { const b = Buffer.alloc(8); b.writeInt32BE(value[0]); b.writeInt32BE(value[1], 4); return b; }
    case TAG.noValue: return Buffer.alloc(0);
    default: return str(value);
  }
}

function attr(tag, name, values) {
  const list = Array.isArray(values) && tag !== TAG.rangeOfInteger ? values
    : (tag === TAG.rangeOfInteger && Array.isArray(values[0]) ? values : [values]);
  const parts = [];
  list.forEach((v, i) => {
    const n = i === 0 ? str(name) : Buffer.alloc(0);
    const val = encodeValue(tag, v);
    const head = Buffer.alloc(3);
    head[0] = tag; head.writeUInt16BE(n.length, 1);
    const len = Buffer.alloc(2); len.writeUInt16BE(val.length);
    parts.push(head, n, len, val);
  });
  return Buffer.concat(parts);
}

// groups: [{ group: GROUP.x, attrs: [[tag, name, value(s)], ...] }]
function encode({ op, id = 1, groups, data }) {
  const head = Buffer.alloc(8);
  head.writeUInt16BE(0x0200); head.writeUInt16BE(op, 2); head.writeInt32BE(id, 4);
  const body = [head];
  for (const g of groups) {
    body.push(Buffer.from([g.group]));
    for (const [tag, name, value] of g.attrs) if (value !== undefined && value !== null) body.push(attr(tag, name, value));
  }
  body.push(Buffer.from([GROUP.end]));
  if (data) body.push(data);
  return Buffer.concat(body);
}

function decodeValue(tag, b) {
  switch (tag) {
    case TAG.integer: case TAG.enum: return b.length === 4 ? b.readInt32BE(0) : null;
    case TAG.boolean: return b[0] === 1;
    case TAG.rangeOfInteger: return [b.readInt32BE(0), b.readInt32BE(4)];
    case TAG.resolution: return { x: b.readInt32BE(0), y: b.readInt32BE(4), units: b[8] === 3 ? 'dpi' : 'dpcm' };
    case TAG.dateTime: return b.toString('hex');
    case TAG.textWithLanguage: case TAG.nameWithLanguage: {
      const l = b.readUInt16BE(0); const tl = b.readUInt16BE(2 + l); return b.subarray(4 + l, 4 + l + tl).toString('utf8');
    }
    case TAG.noValue: case TAG.unknown: case TAG.unsupported: return null;
    default: return b.toString('utf8');
  }
}

// Returns { version, status, id, groups: [{ group, attrs: { name: value | [values] } }] }. Collections become
// plain objects; a value with more than one entry becomes an array, one entry stays bare.
function decode(buf) {
  if (!buf || buf.length < 8) throw new Error('IPP answer too short');
  const res = { version: `${buf[0]}.${buf[1]}`, status: buf.readUInt16BE(2), id: buf.readInt32BE(4), groups: [] };
  let i = 8;
  let group = null;
  // A stack of open collections; the top one receives the member values.
  const stack = [];
  let last = null; // { target, name } of the last attribute, for additional values (empty name)
  let member = null;
  const put = (target, name, value, additional) => {
    if (additional && name in target) {
      if (!Array.isArray(target[name]) || !target[name].__multi) { const a = [target[name]]; a.__multi = true; target[name] = a; }
      target[name].push(value);
    } else target[name] = value;
  };
  while (i < buf.length) {
    const tag = buf[i++];
    if (tag === GROUP.end) { i = buf.length; break; }
    if (tag < 0x10) { group = { group: tag, attrs: {} }; res.groups.push(group); last = null; continue; }
    const nl = buf.readUInt16BE(i); i += 2;
    const name = buf.subarray(i, i + nl).toString('utf8'); i += nl;
    const vl = buf.readUInt16BE(i); i += 2;
    const raw = buf.subarray(i, i + vl); i += vl;
    if (!group) continue;
    const target = stack.length ? stack[stack.length - 1].obj : group.attrs;
    if (tag === TAG.memberAttrName) { member = raw.toString('utf8'); continue; }
    if (tag === TAG.begCollection) {
      const obj = {};
      const key = stack.length ? (member || (last && last.name)) : (name || (last && last.name));
      stack.push({ obj, parent: target, key, additional: stack.length ? !member : !name });
      member = null;
      continue;
    }
    if (tag === TAG.endCollection) {
      const done = stack.pop();
      if (done) { put(done.parent, done.key, done.obj, done.additional); last = { name: done.key }; }
      continue;
    }
    const value = decodeValue(tag, raw);
    if (stack.length) {
      const key = member || (last && last.name);
      put(target, key, value, !member);
      last = { name: key }; member = null;
    } else {
      const key = name || (last && last.name);
      put(target, key, value, !name);
      last = { name: key };
    }
  }
  return res;
}

function groupAttrs(res, group) {
  return res.groups.filter((g) => g.group === group).map((g) => g.attrs);
}

function list(v) { return v === undefined || v === null ? [] : Array.isArray(v) ? v : [v]; }

function post(url, body, { timeout = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url.replace(/^ipps?:/, 'http:'));
    if (!u.port) u.port = '631';
    const req = http.request({
      host: u.hostname, port: u.port, path: u.pathname, method: 'POST',
      headers: { 'Content-Type': 'application/ipp', 'Content-Length': body.length },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(new Error(`IPP HTTP ${res.statusCode}`));
        try { resolve(decode(Buffer.concat(chunks))); } catch (e) { reject(e); }
      });
    });
    req.setTimeout(timeout, () => req.destroy(new Error('IPP timeout')));
    req.on('error', reject);
    req.end(body);
  });
}

function opAttrs(uri, user, extra = []) {
  return [
    [TAG.charset, 'attributes-charset', 'utf-8'],
    [TAG.naturalLanguage, 'attributes-natural-language', 'en'],
    [TAG.uri, 'printer-uri', uri],
    [TAG.nameWithoutLanguage, 'requesting-user-name', user || 'HubStation'],
    ...extra,
  ];
}

// The status codes 0x0000-0x00ff mean success (some with ignored or changed attributes).
function ok(res) { return res.status < 0x0100; }

let nextId = 1;
const rid = () => { nextId = (nextId % 0x7fffffff) + 1; return nextId; };

async function printerAttributes(uri, names) {
  const res = await post(uri, encode({ op: OP.getPrinterAttributes, id: rid(), groups: [{ group: GROUP.operation, attrs: opAttrs(uri, null, [[TAG.keyword, 'requested-attributes', names || ['all', 'media-col-database']]]) }] }));
  if (!ok(res)) throw new Error(`IPP status 0x${res.status.toString(16)}`);
  return groupAttrs(res, GROUP.printer)[0] || {};
}

// options: { copies, sides, color ('color'|'monochrome'), pages: [first, last], media }
function jobTemplate(options = {}) {
  const a = [];
  if (options.copies > 1) a.push([TAG.integer, 'copies', options.copies]);
  if (options.sides) a.push([TAG.keyword, 'sides', options.sides]);
  if (options.color) a.push([TAG.keyword, 'print-color-mode', options.color]);
  if (options.pages) a.push([TAG.rangeOfInteger, 'page-ranges', options.pages]);
  if (options.media) a.push([TAG.keyword, 'media', options.media]);
  return a;
}

async function printJob(uri, { data, format, name, user, options }) {
  const res = await post(uri, encode({
    op: OP.printJob, id: rid(), data,
    groups: [
      { group: GROUP.operation, attrs: opAttrs(uri, user, [[TAG.nameWithoutLanguage, 'job-name', name || 'HubStation'], [TAG.mimeMediaType, 'document-format', format]]) },
      { group: GROUP.job, attrs: jobTemplate(options) },
    ],
  }), { timeout: 120000 });
  if (!ok(res)) throw new Error(`IPP status 0x${res.status.toString(16)}`);
  const job = groupAttrs(res, GROUP.job)[0] || {};
  return { id: job['job-id'], state: job['job-state'], status: res.status };
}

async function jobs(uri, which = 'not-completed') {
  const res = await post(uri, encode({ op: OP.getJobs, id: rid(), groups: [{ group: GROUP.operation, attrs: opAttrs(uri, null, [
    [TAG.keyword, 'which-jobs', which],
    [TAG.keyword, 'requested-attributes', ['job-id', 'job-name', 'job-state', 'job-state-reasons', 'job-originating-user-name', 'job-impressions-completed', 'time-at-creation']],
  ]) }] }));
  if (!ok(res)) throw new Error(`IPP status 0x${res.status.toString(16)}`);
  return groupAttrs(res, GROUP.job);
}

async function cancelJob(uri, id) {
  const res = await post(uri, encode({ op: OP.cancelJob, id: rid(), groups: [{ group: GROUP.operation, attrs: opAttrs(uri, null, [[TAG.integer, 'job-id', id]]) }] }));
  if (!ok(res)) throw new Error(`IPP status 0x${res.status.toString(16)}`);
  return true;
}

module.exports = { OP, GROUP, TAG, encode, decode, groupAttrs, list, post, printerAttributes, printJob, jobs, cancelJob, jobTemplate };
