'use strict';
// The pure parts of the printer page (printer.js): what the printer's answers mean, the scan request,
// and a small PDF writer that puts scanned JPEG pages one per page. They touch no network and no disk,
// so the tests check them alone.

/** The printer's IPP state as the page shows it: 'idle', 'printing' or 'stopped'. */
function stateName(code) {
  return code === 4 ? 'printing' : code === 5 ? 'stopped' : 'idle';
}

// Reasons that only describe the printer and need no word to the user.
const QUIET_REASONS = new Set(['none', 'other', 'moving-to-paused', 'spool-area-full', 'printer-restarted', 'identify-printer-requested']);

/**
 * The reasons of the printer's state without their level suffix, with that level: 'error' stops the
 * printer, 'warning' and 'report' do not (RFC 8011, 5.4.12). A reason without suffix counts as an error.
 */
function reasons(list) {
  const out = [];
  for (const raw of [].concat(list || [])) {
    const text = String(raw || '');
    const match = /^(.*?)-(error|warning|report)$/.exec(text);
    const name = match ? match[1] : text;
    if (!name || QUIET_REASONS.has(name)) continue;
    if (out.some((item) => item.name === name)) continue;
    out.push({ name, level: match ? match[2] : 'error' });
  }
  return out;
}

/** The toner (or ink) cartridges, from the marker-* attributes. Levels below 0 are "unknown". */
function supplies(attrs) {
  const list = (v) => (v === undefined || v === null ? [] : Array.isArray(v) ? v : [v]);
  const names = list(attrs['marker-names']);
  const colors = list(attrs['marker-colors']);
  const levels = list(attrs['marker-levels']);
  const lows = list(attrs['marker-low-levels']);
  const types = list(attrs['marker-types']);
  return names.map((name, at) => {
    const level = Number.isInteger(levels[at]) && levels[at] >= 0 ? Math.min(100, levels[at]) : null;
    const low = Number.isInteger(lows[at]) && lows[at] >= 0 ? lows[at] : 10;
    // Some printers give one colour as "#00FFFF#FF00FF" for a cartridge holding two: the first is kept.
    const color = /^#[0-9a-f]{6}/i.exec(String(colors[at] || ''))?.[0] || '#888888';
    return { name: String(name), color, level, low, type: String(types[at] || 'toner'), isLow: level !== null && level <= low };
  });
}

/** "2-5" or "3" or "1-2, 6" as IPP page ranges, in order and without overlap; null for all pages. */
function pageRanges(text) {
  const clean = String(text || '').replace(/\s+/g, '');
  if (!clean) return null;
  const ranges = [];
  for (const part of clean.split(/[,;]/)) {
    if (!part) continue;
    const match = /^(\d+)(?:-(\d+))?$/.exec(part);
    if (!match) throw new Error('pages');
    const first = Number(match[1]);
    const last = match[2] ? Number(match[2]) : first;
    if (first < 1 || last < first) throw new Error('pages');
    ranges.push([first, last]);
  }
  ranges.sort((a, b) => a[0] - b[0]);
  for (let i = 1; i < ranges.length; i += 1) if (ranges[i][0] <= ranges[i - 1][1]) throw new Error('pages');
  return ranges;
}

const IMAGE_EXT = ['.png', '.gif', '.webp', '.bmp', '.svg', '.avif'];
const TEXT_EXT = ['.txt', '.md', '.csv', '.log', '.json', '.xml', '.ini', '.cfg'];

/**
 * How a file gets printed: 'pdf' and 'jpeg' go to the printer as they are, 'image' and 'text' are
 * first laid out on A4 pages (a PDF made by HubStation), anything else is refused. The first bytes
 * win over the name, since a phone may send a photo named oddly.
 */
function printKind(name, data) {
  const head = data ? data.subarray(0, 8) : Buffer.alloc(0);
  if (head.subarray(0, 5).toString('latin1') === '%PDF-') return 'pdf';
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'jpeg';
  const ext = (/\.[^.\\/]+$/.exec(String(name || '').toLowerCase()) || [''])[0];
  if (ext === '.pdf') return 'pdf';
  if (ext === '.jpg' || ext === '.jpeg') return 'jpeg';
  if (IMAGE_EXT.includes(ext) || head.subarray(1, 4).toString('latin1') === 'PNG' || head.subarray(0, 3).toString('latin1') === 'GIF') return 'image';
  if (TEXT_EXT.includes(ext)) return 'text';
  return null;
}

const MIME = { '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp', '.svg': 'image/svg+xml', '.avif': 'image/avif', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg' };
function imageMime(name, data) {
  if (data && data.subarray(1, 4).toString('latin1') === 'PNG') return 'image/png';
  if (data && data.subarray(0, 3).toString('latin1') === 'GIF') return 'image/gif';
  const ext = (/\.[^.\\/]+$/.exec(String(name || '').toLowerCase()) || [''])[0];
  return MIME[ext] || 'application/octet-stream';
}

const escapeHtml = (text) => String(text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** The page HubStation lays a picture or a text on before turning it into a PDF (printer.js). */
function layoutHtml(kind, name, data) {
  const style = '@page { size: A4; margin: 10mm } html, body { margin: 0 } '
    + 'img { display: block; max-width: 100%; max-height: 277mm; margin: 0 auto; object-fit: contain } '
    + 'pre { font: 10pt/1.35 Consolas, "Courier New", monospace; white-space: pre-wrap; overflow-wrap: anywhere; margin: 0 }';
  const body = kind === 'image'
    ? `<img src="data:${imageMime(name, data)};base64,${data.toString('base64')}">`
    : `<pre>${escapeHtml(decodeText(data))}</pre>`;
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(name)}</title><style>${style}</style></head><body>${body}</body></html>`;
}

/** A text file's characters: UTF-8 (with or without BOM), UTF-16 with BOM, else Windows' latin1. */
function decodeText(data) {
  if (data[0] === 0xff && data[1] === 0xfe) return data.subarray(2).toString('utf16le');
  if (data[0] === 0xfe && data[1] === 0xff) return Buffer.from(data.subarray(2)).swap16().toString('utf16le');
  const text = data.toString('utf8');
  if (!text.includes('�')) return text.replace(/^﻿/, '');
  return data.toString('latin1');
}

// ---------------------------------------------------------------- Scanner (eSCL)

// A4 in the eSCL unit, the 300th of an inch: 210 x 297 mm.
const A4 = { width: 2480, height: 3507 };

/** The eSCL request of one scan job. `source` is 'Platen' (the glass) or 'Feeder'. */
function scanSettings({ source = 'Platen', color = 'RGB24', dpi = 300, format = 'image/jpeg' } = {}) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<scan:ScanSettings xmlns:scan="http://schemas.hp.com/imaging/escl/2011/05/03" xmlns:pwg="http://www.pwg.org/schemas/2010/12/sm">
  <pwg:Version>2.63</pwg:Version>
  <scan:Intent>Document</scan:Intent>
  <pwg:ScanRegions>
    <pwg:ScanRegion>
      <pwg:Height>${A4.height}</pwg:Height>
      <pwg:Width>${A4.width}</pwg:Width>
      <pwg:XOffset>0</pwg:XOffset>
      <pwg:YOffset>0</pwg:YOffset>
      <pwg:ContentRegionUnits>escl:ThreeHundredthsOfInches</pwg:ContentRegionUnits>
    </pwg:ScanRegion>
  </pwg:ScanRegions>
  <pwg:InputSource>${source}</pwg:InputSource>
  <scan:ColorMode>${color}</scan:ColorMode>
  <scan:XResolution>${dpi}</scan:XResolution>
  <scan:YResolution>${dpi}</scan:YResolution>
  <pwg:DocumentFormat>${format}</pwg:DocumentFormat>
  <scan:DocumentFormatExt>${format}</scan:DocumentFormatExt>
</scan:ScanSettings>`;
}

const tag = (xml, name) => new RegExp(`<(?:\\w+:)?${name}>([^<]*)</(?:\\w+:)?${name}>`).exec(String(xml))?.[1] ?? '';

/** The scanner's state: { state: 'Idle'|'Processing'|'Stopped'|..., adf: 'ScannerAdfLoaded'|... }. */
function scannerStatus(xml) {
  return { state: tag(xml, 'State'), adf: tag(xml, 'AdfState') };
}

/** What the scanner can do: a feeder or not, its resolutions, colours and formats. */
function scannerCaps(xml) {
  const text = String(xml);
  const all = (name) => [...text.matchAll(new RegExp(`<(?:\\w+:)?${name}>([^<]*)</(?:\\w+:)?${name}>`, 'g'))].map((m) => m[1]);
  return {
    feeder: /<(?:\w+:)?Adf>/.test(text),
    duplex: /<(?:\w+:)?AdfDuplexInputCaps>/.test(text),
    resolutions: [...new Set(all('XResolution').map(Number).filter(Boolean))].sort((a, b) => a - b),
    colors: [...new Set(all('ColorMode'))],
    formats: [...new Set([...all('DocumentFormat'), ...all('DocumentFormatExt')])],
  };
}

/** Width, height and colour channels of a JPEG, from its frame header. */
function jpegInfo(data) {
  if (!data || data[0] !== 0xff || data[1] !== 0xd8) throw new Error('not a JPEG');
  let i = 2;
  let density = null;
  while (i + 9 < data.length) {
    if (data[i] !== 0xff) { i += 1; continue; }
    const marker = data[i + 1];
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
    const length = data.readUInt16BE(i + 2);
    // JFIF keeps the resolution: unit 1 is dots per inch, 2 per centimetre.
    if (marker === 0xe0 && data.subarray(i + 4, i + 9).toString('latin1') === 'JFIF\0') {
      const unit = data[i + 11];
      const x = data.readUInt16BE(i + 12);
      if (unit === 1 && x > 1) density = x;
      if (unit === 2 && x > 1) density = Math.round(x * 2.54);
    }
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { height: data.readUInt16BE(i + 5), width: data.readUInt16BE(i + 7), channels: data[i + 9], density };
    }
    i += 2 + length;
  }
  throw new Error('JPEG without a frame');
}

/**
 * A PDF holding each JPEG as one page, at the size it was scanned (`dpi`, unless the JPEG says its
 * own). The JPEG bytes go in as they are (DCTDecode): no quality is lost and the file stays small.
 */
function pdfFromJpegs(pages, dpi = 300) {
  const chunks = [];
  let size = 0;
  const offsets = [];
  const write = (part) => {
    const buf = Buffer.isBuffer(part) ? part : Buffer.from(part, 'latin1');
    chunks.push(buf);
    size += buf.length;
  };
  const object = (id, ...parts) => {
    offsets[id] = size;
    write(`${id} 0 obj\n`);
    for (const part of parts) write(part);
    write('\nendobj\n');
  };
  write('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n');
  const count = pages.length;
  // Objects: 1 catalog, 2 page tree, then for each page: page, image, content.
  const pageId = (n) => 3 + n * 3;
  object(1, '<< /Type /Catalog /Pages 2 0 R >>');
  object(2, `<< /Type /Pages /Kids [${pages.map((_, n) => `${pageId(n)} 0 R`).join(' ')}] /Count ${count} >>`);
  pages.forEach((jpeg, n) => {
    const info = jpegInfo(jpeg);
    const res = info.density || dpi;
    const w = +(info.width / res * 72).toFixed(2);
    const hgt = +(info.height / res * 72).toFixed(2);
    const space = info.channels === 1 ? '/DeviceGray' : info.channels === 4 ? '/DeviceCMYK /Decode [1 0 1 0 1 0 1 0]' : '/DeviceRGB';
    object(pageId(n), `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${hgt}] /Resources << /XObject << /Im0 ${pageId(n) + 1} 0 R >> >> /Contents ${pageId(n) + 2} 0 R >>`);
    object(pageId(n) + 1, `<< /Type /XObject /Subtype /Image /Width ${info.width} /Height ${info.height} /ColorSpace ${space} /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>\nstream\n`, jpeg, '\nendstream');
    const content = `q ${w} 0 0 ${hgt} 0 0 cm /Im0 Do Q`;
    object(pageId(n) + 2, `<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  });
  const total = 3 + count * 3;
  const xref = size;
  write(`xref\n0 ${total}\n0000000000 65535 f \n`);
  for (let id = 1; id < total; id += 1) write(`${String(offsets[id]).padStart(10, '0')} 00000 n \n`);
  write(`trailer\n<< /Size ${total} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  return Buffer.concat(chunks);
}

/** "Scan 2026-12-07 14-32-05", the name of a new scan, in local time. */
function scanName(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `Scan ${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}`;
}

/** A file name a phone may ask for in the scans folder: no folder, only a scan's extensions. */
function safeScanFile(name) {
  const text = String(name || '');
  return /^[^\\/:*?"<>|]+\.(pdf|jpe?g)$/i.test(text) && !text.startsWith('.') ? text : null;
}

module.exports = {
  stateName, reasons, supplies, pageRanges, printKind, layoutHtml, decodeText, imageMime,
  scanSettings, scannerStatus, scannerCaps, jpegInfo, pdfFromJpegs, scanName, safeScanFile, A4,
};
