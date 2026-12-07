// Colour themes: a background and a main colour, chosen apart. Every colour of the app comes from the
// CSS properties these give. The main process keeps the colours of the window bar in step
// (THEME_BARS in main.js). FileDeck and GearScope offer the same backgrounds and colours.

// The colours of kinds of things (kills, tracks, disks…): bright on dark, deeper on light, to stay
// readable. Some backgrounds bring their own.
const STATUS = {
  dark: {
    cpu: '#818cf8', gpu: '#22d3ee', ram: '#f472b6', net: '#fb923c', disk: '#2dd4bf', charge: '#60a5fa',
    ok: '#4ade80', warn: '#fbbf24', low: '#f87171', violet: '#a78bfa', liked: '#f472b6',
  },
  light: {
    cpu: '#4f46e5', gpu: '#0891b2', ram: '#db2777', net: '#ea580c', disk: '#0d9488', charge: '#2563eb',
    ok: '#16a34a', warn: '#b45309', low: '#dc2626', violet: '#7c3aed', liked: '#db2777',
  },
  ocean: {
    cpu: '#60a5fa', gpu: '#22d3ee', ram: '#a78bfa', net: '#38bdf8', disk: '#2dd4bf', charge: '#60a5fa',
    ok: '#34d399', warn: '#fbbf24', low: '#f87171', violet: '#a78bfa', liked: '#f472b6',
  },
  pastel: {
    cpu: '#a5b4fc', gpu: '#9de7f5', ram: '#f9a8d4', net: '#fdba74', disk: '#99f6e4', charge: '#93c5fd',
    ok: '#86efac', warn: '#fde68a', low: '#fca5a5', violet: '#c4b5fd', liked: '#f9a8d4',
  },
  // Greys of different lightness, so tracks stay apart; warnings and deaths keep their colour.
  mono: {
    cpu: '#e4e4e7', gpu: '#c4c4c9', ram: '#a1a1aa', net: '#d4d4d8', disk: '#b4b4bb', charge: '#d4d4d8',
    ok: '#e4e4e7', warn: '#fcd34d', low: '#f87171', violet: '#c4c4c9', liked: '#f4f4f5',
  },
};

/**
 * Background, surfaces, text and lines. `scheme` tells Chromium how to draw its own controls;
 * `status` names the colours of kinds of things, `shade` the shade of the main colour. "Auto" has
 * no colours of its own: it is Grey or Light, as Windows is dark or light.
 */
export const BASES = {
  auto: { name: 'theme.auto', auto: { dark: 'grey', light: 'light' } },
  grey: {
    name: 'theme.grey',
    scheme: 'dark',
    colors: {
      bg: '#161618', surface: '#1e1e21', 'surface-alt': '#28282c', text: '#ececee', dim: '#9a9aa3', off: '#56565d',
      border: '#ffffff1a', track: '#ffffff1a', hover: '#ffffff12',
    },
  },
  oled: {
    name: 'theme.oled',
    scheme: 'dark',
    colors: {
      bg: '#000000', surface: '#0a0a0b', 'surface-alt': '#141416', text: '#f5f5f5', dim: '#8a8a8f', off: '#45454a',
      border: '#ffffff17', track: '#ffffff1a', hover: '#ffffff10',
    },
  },
  ocean: {
    name: 'theme.ocean',
    scheme: 'dark',
    status: 'ocean',
    colors: {
      bg: '#0a1628', surface: '#0f1e36', 'surface-alt': '#142744', text: '#e6f1ff', dim: '#7e93b0', off: '#3d4c63',
      border: '#38bdf826', track: '#ffffff1a', hover: '#ffffff12',
    },
  },
  pastel: {
    name: 'theme.pastel',
    scheme: 'dark',
    status: 'pastel',
    shade: 'soft',
    colors: {
      bg: '#15161e', surface: '#1c1e29', 'surface-alt': '#232634', text: '#f5f5fa', dim: '#9ca0b5', off: '#50566a',
      border: '#ffffff1f', track: '#ffffff1a', hover: '#ffffff12',
    },
  },
  mono: {
    name: 'theme.mono',
    scheme: 'dark',
    status: 'mono',
    colors: {
      bg: '#0d0d0f', surface: '#161618', 'surface-alt': '#1e1e21', text: '#f4f4f5', dim: '#8b8b93', off: '#52525b',
      border: '#ffffff1a', track: '#ffffff1a', hover: '#ffffff12',
    },
  },
  light: {
    name: 'theme.light',
    scheme: 'light',
    colors: {
      bg: '#eef0f3', surface: '#ffffff', 'surface-alt': '#f4f5f7', text: '#17191e', dim: '#5c6370', off: '#a2a8b3',
      border: '#00000021', track: '#00000017', hover: '#0000000d',
    },
  },
};

/**
 * The main colour: buttons, selection, bars, the playhead. Each has a deeper shade for the light
 * background and a softer one for Pastel.
 */
export const ACCENTS = {
  cyan: { name: 'accent.cyan', dark: '#22d3ee', light: '#0891b2', soft: '#9de7f5' },
  blue: { name: 'accent.blue', dark: '#60a5fa', light: '#2563eb', soft: '#93c5fd' },
  violet: { name: 'accent.violet', dark: '#a78bfa', light: '#7c3aed', soft: '#c4b5fd' },
  pink: { name: 'accent.pink', dark: '#f472b6', light: '#db2777', soft: '#f9a8d4' },
  red: { name: 'accent.red', dark: '#f87171', light: '#dc2626', soft: '#fca5a5' },
  orange: { name: 'accent.orange', dark: '#fb923c', light: '#ea580c', soft: '#fdba74' },
  green: { name: 'accent.green', dark: '#4ade80', light: '#16a34a', soft: '#86efac' },
  yellow: { name: 'accent.yellow', dark: '#facc15', light: '#a16207', soft: '#fde68a' },
  white: { name: 'accent.white', dark: '#e4e4e7', light: '#3f3f46', soft: '#f4f4f5' },
};

export const DEFAULT_BASE = 'grey';
export const DEFAULT_ACCENT = 'cyan';

// The themes of 1.13 and before, each a background and a colour: what a user had chosen stays close.
export const OLD_THEMES = {
  periph: ['grey', 'cyan'], graphite: ['grey', 'blue'], midnight: ['grey', 'violet'],
  oled: ['oled', 'cyan'], sakura: ['grey', 'pink'], forest: ['grey', 'green'],
};

/** A background and a colour that exist, from anything saved. */
export function resolveTheme(theme, accent) {
  const old = Object.hasOwn(OLD_THEMES, theme) && !Object.hasOwn(BASES, theme) ? OLD_THEMES[theme] : null;
  const base = Object.hasOwn(BASES, theme) ? theme : old?.[0] || DEFAULT_BASE;
  const main = Object.hasOwn(ACCENTS, accent) ? accent : old?.[1] || DEFAULT_ACCENT;
  return { base, accent: main };
}

/** The background drawn for a chosen one: "Auto" becomes Grey or Light, as Windows is (`dark`). */
export function shownBase(base, dark = true) {
  const auto = BASES[base]?.auto;
  return auto ? auto[dark ? 'dark' : 'light'] : base;
}

/** The shade of a main colour on a background: the hex the previews and the app show. */
export function accentOn(base, accent, dark = true) {
  const shown = BASES[shownBase(base, dark)];
  return ACCENTS[accent][shown.shade || shown.scheme];
}

/**
 * Every CSS property of a theme, with the colour-scheme it is drawn in. `dark` says whether Windows
 * is dark, for "Auto". `base` is the background chosen, `shown` the one drawn.
 */
export function themeColors(theme, accent, { dark = true } = {}) {
  const chosen = resolveTheme(theme, accent);
  const shown = shownBase(chosen.base, dark);
  const base = BASES[shown];
  const tone = base.scheme;
  return {
    ...chosen,
    shown,
    scheme: tone,
    colors: {
      ...base.colors,
      ...STATUS[base.status || tone],
      accent: accentOn(shown, chosen.accent),
      // Text on the main colour: dark on the bright shades of dark themes, white on the deep ones.
      'on-accent': tone === 'dark' ? base.colors.bg === '#000000' ? '#000000' : '#0d0e11' : '#ffffff',
    },
  };
}
