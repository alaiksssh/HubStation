// A pretend network printer for the tests and the checks: IPP on /ipp/print and an eSCL scanner on
// /eSCL, on 127.0.0.1. It keeps what it was sent, so nothing is ever printed or scanned for real.
const http = require('node:http');
const ipp = require('../src/main/ipp.js');

const { TAG, GROUP, OP } = ipp;

/** A JPEG with a frame header and nothing to show: enough for the parsers, never for a viewer. */
function blankJpeg(width = 2480, height = 3507, channels = 3) {
  const soi = Buffer.from([0xff, 0xd8]);
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x01, 0x01, 0x2c, 0x01, 0x2c, 0x00, 0x00]);
  const sof = Buffer.alloc(2 + 2 + 6 + channels * 3);
  sof.writeUInt16BE(0xffc0, 0);
  sof.writeUInt16BE(8 + channels * 3, 2);
  sof[4] = 8;
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  sof[9] = channels;
  return Buffer.concat([soi, app0, sof, Buffer.from([0xff, 0xd9])]);
}

function startFakePrinter(options = {}) {
  const fake = {
    levels: [20, 80, 70, 60],
    reasons: ['none'],
    state: 3,
    formats: ['image/jpeg', 'application/pdf'],
    adf: 'ScannerAdfEmpty',
    feederPages: 2,
    page: blankJpeg(),
    scanDelay: 0,
    jobs: [], // { id, name, format, attrs, data, state }
    scans: [], // the settings XML of each scan job
    requests: [],
    ...options,
  };
  let nextJob = 100;
  let nextScan = 1;
  const scanJobs = new Map();

  function answer(res, id, groups, status = 0) {
    const body = ipp.encode({ op: status, id, groups: [{ group: GROUP.operation, attrs: [[TAG.charset, 'attributes-charset', 'utf-8'], [TAG.naturalLanguage, 'attributes-natural-language', 'en']] }, ...groups] });
    res.writeHead(200, { 'Content-Type': 'application/ipp', 'Content-Length': body.length });
    res.end(body);
  }

  function jobGroup(job) {
    return { group: GROUP.job, attrs: [[TAG.integer, 'job-id', job.id], [TAG.enum, 'job-state', job.state], [TAG.nameWithoutLanguage, 'job-name', job.name], [TAG.nameWithoutLanguage, 'job-originating-user-name', job.user || '']] };
  }

  function onIpp(req, res, body) {
    // The operation's attributes end where the document starts: the decoder reads up to the end tag.
    const end = findEnd(body);
    const message = ipp.decode(body.subarray(0, end + 1));
    const op = body.readUInt16BE(2);
    const id = message.id;
    const operation = ipp.groupAttrs(message, GROUP.operation)[0] || {};
    fake.requests.push(op);
    if (op === OP.getPrinterAttributes) {
      return answer(res, id, [{ group: GROUP.printer, attrs: [
        [TAG.textWithoutLanguage, 'printer-make-and-model', 'Fake Laser 3000'],
        [TAG.enum, 'printer-state', fake.state],
        [TAG.keyword, 'printer-state-reasons', fake.reasons],
        [TAG.boolean, 'printer-is-accepting-jobs', true],
        [TAG.nameWithoutLanguage, 'marker-names', ['BK', 'C', 'M', 'Y']],
        [TAG.nameWithoutLanguage, 'marker-colors', ['#000000', '#00FFFF', '#FF00FF', '#FFFF00']],
        [TAG.integer, 'marker-levels', fake.levels],
        [TAG.integer, 'marker-low-levels', [10, 10, 10, 10]],
        [TAG.keyword, 'marker-types', ['toner', 'toner', 'toner', 'toner']],
        [TAG.mimeMediaType, 'document-format-supported', fake.formats],
        [TAG.keyword, 'sides-supported', ['one-sided', 'two-sided-long-edge', 'two-sided-short-edge']],
        [TAG.keyword, 'print-color-mode-supported', ['auto', 'color', 'monochrome']],
        [TAG.keyword, 'media-ready', 'iso_a4_210x297mm'],
      ] }]);
    }
    if (op === OP.printJob) {
      const attrs = ipp.groupAttrs(message, GROUP.job)[0] || {};
      const job = { id: nextJob += 1, name: operation['job-name'], user: operation['requesting-user-name'], format: operation['document-format'], attrs, data: body.subarray(end + 1), state: 3 };
      fake.jobs.push(job);
      return answer(res, id, [jobGroup(job)]);
    }
    if (op === OP.getJobs) {
      const which = operation['which-jobs'] || 'not-completed';
      const list = fake.jobs.filter((job) => (which === 'completed' ? job.state >= 7 : job.state < 7));
      return answer(res, id, list.map(jobGroup));
    }
    if (op === OP.cancelJob) {
      const job = fake.jobs.find((item) => item.id === operation['job-id']);
      if (!job) return answer(res, id, [], 0x0406);
      job.state = 7;
      return answer(res, id, []);
    }
    return answer(res, id, [], 0x0501);
  }

  function findEnd(body) {
    // Walks the attributes as the decoder does, to find the end-of-attributes tag.
    let i = 8;
    while (i < body.length) {
      const tag = body[i];
      if (tag === GROUP.end) return i;
      if (tag < 0x10) { i += 1; continue; }
      const nl = body.readUInt16BE(i + 1);
      const vl = body.readUInt16BE(i + 3 + nl);
      i += 5 + nl + vl;
    }
    return body.length - 1;
  }

  function onEscl(req, res, path, body) {
    const xml = (text) => {
      res.writeHead(200, { 'Content-Type': 'text/xml' });
      res.end(text);
    };
    if (path === '/eSCL/ScannerStatus') {
      const busy = [...scanJobs.values()].some((job) => !job.done);
      return xml(`<?xml version="1.0"?><scan:ScannerStatus xmlns:pwg="http://www.pwg.org/schemas/2010/12/sm" xmlns:scan="http://schemas.hp.com/imaging/escl/2011/05/03"><pwg:Version>2.63</pwg:Version><pwg:State>${busy ? 'Processing' : 'Idle'}</pwg:State><scan:AdfState>${fake.adf}</scan:AdfState></scan:ScannerStatus>`);
    }
    if (path === '/eSCL/ScannerCapabilities') {
      return xml('<?xml version="1.0"?><scan:ScannerCapabilities xmlns:pwg="http://www.pwg.org/schemas/2010/12/sm" xmlns:scan="http://schemas.hp.com/imaging/escl/2011/05/03"><scan:Platen><scan:PlatenInputCaps><scan:SettingProfiles><scan:SettingProfile><scan:ColorModes><scan:ColorMode>Grayscale8</scan:ColorMode><scan:ColorMode>RGB24</scan:ColorMode></scan:ColorModes><scan:DocumentFormats><pwg:DocumentFormat>image/jpeg</pwg:DocumentFormat></scan:DocumentFormats><scan:SupportedResolutions><scan:DiscreteResolutions><scan:DiscreteResolution><scan:XResolution>100</scan:XResolution></scan:DiscreteResolution><scan:DiscreteResolution><scan:XResolution>200</scan:XResolution></scan:DiscreteResolution><scan:DiscreteResolution><scan:XResolution>300</scan:XResolution></scan:DiscreteResolution><scan:DiscreteResolution><scan:XResolution>600</scan:XResolution></scan:DiscreteResolution></scan:DiscreteResolutions></scan:SupportedResolutions></scan:SettingProfile></scan:SettingProfiles></scan:PlatenInputCaps></scan:Platen><scan:Adf><scan:AdfSimplexInputCaps></scan:AdfSimplexInputCaps></scan:Adf></scan:ScannerCapabilities>');
    }
    if (path === '/eSCL/ScanJobs' && req.method === 'POST') {
      const settings = body.toString('utf8');
      fake.scans.push(settings);
      const feeder = /<pwg:InputSource>Feeder</.test(settings);
      const jobId = `job${nextScan += 1}`;
      scanJobs.set(jobId, { left: feeder ? fake.feederPages : 1, done: false });
      res.writeHead(201, { Location: `/eSCL/ScanJobs/${jobId}` });
      return res.end();
    }
    const next = /^\/eSCL\/ScanJobs\/(\w+)\/NextDocument$/.exec(path);
    if (next && req.method === 'GET') {
      const job = scanJobs.get(next[1]);
      if (!job || job.left <= 0) {
        if (job) job.done = true;
        res.writeHead(404);
        return res.end();
      }
      job.left -= 1;
      if (job.left <= 0 && !/Feeder/.test(fake.scans[fake.scans.length - 1])) job.done = true;
      return setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': fake.page.length });
        res.end(fake.page);
      }, fake.scanDelay);
    }
    const one = /^\/eSCL\/ScanJobs\/(\w+)$/.exec(path);
    if (one && req.method === 'DELETE') {
      const job = scanJobs.get(one[1]);
      if (job) job.done = true;
      res.writeHead(200);
      return res.end();
    }
    res.writeHead(404);
    return res.end();
  }

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const path = new URL(req.url, 'http://x').pathname;
      if (path === '/ipp/print' && req.method === 'POST') return onIpp(req, res, body);
      if (path.startsWith('/eSCL/')) return onEscl(req, res, path, body);
      res.writeHead(404);
      return res.end();
    });
  });
  return new Promise((resolve) => {
    server.listen(options.port || 0, '127.0.0.1', () => {
      fake.address = `127.0.0.1:${server.address().port}`;
      fake.close = () => new Promise((done) => { server.closeAllConnections?.(); server.close(() => done()); });
      resolve(fake);
    });
  });
}

module.exports = { startFakePrinter, blankJpeg };
