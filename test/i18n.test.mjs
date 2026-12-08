import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DICTIONARIES, translator } from '../src/shared/i18n.mjs';

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
// Keys built from a value at run time: the tool ids, the kinds of devices and phones, the services
// a device offers, the nav tabs,
// the themes and colours.
const DYNAMIC = [/^printer\.(state|reason|color|job|phase)\./, /^tool\.\w+\.text$/, /^kind\./, /^network\.service\./, /^phone\.kind\./, /^nav\./, /^theme\./, /^accent\./];

function sources(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'locales' ? [] : sources(file);
    return /\.(m?js)$/.test(entry.name) ? [fs.readFileSync(file, 'utf8')] : [];
  });
}

test('every language has the same keys, placeholders and plural forms', () => {
  const { en, fr } = DICTIONARIES;
  assert.deepEqual(Object.keys(fr).sort(), Object.keys(en).sort());
  const holes = (text) => JSON.stringify(text).match(/\{\w+\}/g)?.sort() || [];
  for (const key of Object.keys(en)) {
    assert.equal(typeof fr[key], typeof en[key], key);
    assert.deepEqual([...new Set(holes(fr[key]))], [...new Set(holes(en[key]))], key);
  }
});

test('every key is used, and every key used exists', () => {
  const code = sources(SRC).join('\n');
  const used = new Set([...code.matchAll(/\bt\(\s*'([\w.]+)'/g)].map((match) => match[1]));
  for (const key of used) assert.ok(Object.hasOwn(DICTIONARIES.en, key), `missing: ${key}`);
  for (const key of Object.keys(DICTIONARIES.en)) {
    // Keys picked by a condition (a ? 'x' : 'y') appear as plain strings.
    assert.ok(used.has(key) || code.includes(`'${key}'`) || DYNAMIC.some((pattern) => pattern.test(key)), `unused: ${key}`);
  }
});

test('plurals and placeholders', () => {
  const { t } = translator('fr');
  assert.equal(t('network.counts', { count: 1 }), '1 appareil en ligne');
  assert.equal(t('network.counts', { count: 8 }), '8 appareils en ligne');
  assert.equal(t('nope.key'), 'nope.key');
});
