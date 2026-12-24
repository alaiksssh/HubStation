// HubStation: the hub of the user's tools. It lives in the notification area, opens the tools on the
// PC, watches the home network, and is the one door of the phone (phone.js): one pairing, then every
// tool's phone page goes through it.
const { app, BrowserWindow, Tray, Menu, Notification, ipcMain, protocol, net, nativeTheme, nativeImage, shell, dialog } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');
const { Store } = require('./store');
const { Log } = require('./log');
const i18n = require('./i18n');
const { Tools } = require('./tools');
const { Network } = require('./network');
const { Listener } = require('./listen');
const { Phone } = require('./phone');
const { Printer } = require('./printer');
const { resolveTheme, themeColors } = require('../shared/themes.mjs');
const os = require('node:os');
const { randomBytes } = require('node:crypto');

const SRC = path.join(__dirname, '..');
// HUBSTATION_DATA gives a check run its own data, away from the user's.
const dataDir = process.env.HUBSTATION_DATA || path.join(app.getPath('appData'), 'HubStation');
app.setPath('userData', dataDir);
// The tools write their link here (tools.js); a check run gives its own folder to both sides.
const linksDir = process.env.HUBSTATION_LINKS || path.join(dataDir, 'links');

const log = new Log(path.join(dataDir, 'logs'));
log.captureConsole();
log.captureCrashes();

const quiet = process.argv.includes('--hidden');
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => showWindow());
}

protocol.registerSchemesAsPrivileged([{ scheme: 'hub', privileges: { standard: true, secure: true, supportFetchAPI: true } }]);

const settings = new Store(path.join(dataDir, 'settings.json'), {
  language: '', theme: 'auto', accent: 'cyan', notifyNew: true, closeToTray: true, startWithWindows: null, trayHint: false,
}, { backups: 7 });
const netStore = new Store(path.join(dataDir, 'network.json'), {}, { backups: 7 });

let win = null;
let tray = null;
let quitting = false;
let pageTab = '';

/** The language of the settings, else Windows' own when it is one of the app's. */
function setLanguage() {
  const wanted = settings.data.language || (app.getLocale().startsWith('fr') ? 'fr' : 'en');
  i18n.setLanguage(wanted);
}
setLanguage();
const { t } = i18n;

const tools = new Tools({
  linksDir,
  t,
  // A check run writes down the programs it would start instead of starting them.
  launch: process.env.HUBSTATION_LAUNCH_LOG ? (exe, args = []) => fs.appendFileSync(process.env.HUBSTATION_LAUNCH_LOG, `${[exe, ...args].join(' ')}\n`) : null,
  // It also sees none of the user's programs running: only the links of its own folder count.
  ...(process.env.HUBSTATION_LAUNCH_LOG ? { running: async () => new Set() } : {}),
});

// Names devices say by themselves. A check run hears nothing of the user's network.
const listener = new Listener({ onHeard: (said) => network.hear(said) });

const network = new Network({
  store: netStore,
  t,
  ask: (address) => listener.ask(address),
  onChange: () => changed(),
  onNew: (devices) => {
    if (!settings.data.notifyNew || !Notification.isSupported()) return;
    const names = devices.map((device) => device.label || device.name || device.vendor || device.ip);
    const note = new Notification({
      title: t('notify.newTitle', { count: devices.length }),
      body: names.slice(0, 4).join(', '),
      icon: path.join(SRC, 'ui', 'icon.png'),
    });
    note.on('click', () => showWindow('network'));
    note.show();
  },
});

/**
 * A page laid out as an A4 PDF by Chromium, for the pictures and texts sent to the printer (printer.js).
 * The page goes through a file: an address holding a large picture would be too long.
 */
async function htmlToPdf(html) {
  const file = path.join(os.tmpdir(), `hubstation-print-${randomBytes(6).toString('hex')}.html`);
  fs.writeFileSync(file, html);
  const page = new BrowserWindow({ show: false, webPreferences: { sandbox: true, javascript: false } });
  try {
    await page.loadFile(file);
    return await page.webContents.printToPDF({ pageSize: 'A4', printBackground: true, preferCSSPageSize: true });
  } finally {
    page.destroy();
    fs.rm(file, { force: true }, () => {});
  }
}

const printer = new Printer({
  settings,
  t,
  devices: () => network.view().devices,
  onChange: () => changed(),
  toPdf: htmlToPdf,
  // A check run talks to its fake printer (HUBSTATION_PRINTER) and writes its scans in its own folder;
  // without a fake one it never looks for the user's printer.
  fixed: process.env.HUBSTATION_PRINTER || '',
  enabled: Boolean(process.env.HUBSTATION_PRINTER) || !process.env.HUBSTATION_DATA,
  scansDir: process.env.HUBSTATION_SCANS || 'C:\\Scans',
  notify: (title, body) => {
    if (!Notification.isSupported()) return;
    const note = new Notification({ title, body, icon: path.join(SRC, 'ui', 'icon.png') });
    note.on('click', () => showWindow('printer'));
    note.show();
  },
});

/** Everything the pages show. The phone gets less: see phoneState. */
async function hubState({ pc = false } = {}) {
  const { base: theme, accent } = resolveTheme(settings.data.theme, settings.data.accent);
  return {
    version: app.getVersion(),
    language: i18n.language(),
    theme,
    accent,
    tools: await tools.list(),
    network: network.view(),
    printer: printer.view({ pc }),
  };
}

const phone = new Phone({
  settings,
  tools,
  t,
  printer,
  hello: () => {
    const { base: theme, accent } = resolveTheme(settings.data.theme, settings.data.accent);
    return { language: i18n.language(), theme, accent };
  },
  state: hubState,
  onMet: (ip, said) => network.hear({ ip, ...said }),
  actions: null, // Set below: the actions use the phone too.
  onChange: () => changed(),
});

/** What the user may do, from the PC page and, for some, from a phone (phone.js PHONE_ACTIONS). */
const actions = {
  scan: () => network.scan().then(() => network.view()),
  renameDevice: ({ key, label }) => network.rename(String(key), label),
  markKnown: ({ keys }) => network.markKnown(keys === 'all' ? 'all' : [].concat(keys).map(String)),
  forgetDevice: ({ key }) => network.forget(String(key)),
  wake: ({ key }) => network.wake(String(key)),
  refreshTailscale: () => network.refreshTailscale(),
  launchTool: ({ id }) => tools.launch(String(id)),
  printerWatch: () => printer.watch(),
  printerRefresh: () => printer.refresh(),
  printCancel: ({ id }) => printer.cancel(Number(id)),
  scanStart: ({ add }, from = '') => printer.scan({ add: Boolean(add), from }),
  scanOptions: ({ color, dpi, format }) => printer.setScanOptions({ color, dpi, format }),
  // From here on, the PC only. The phone sends its files through its own route (phone.js, /api/print).
  // The phone's one address, at home and outside: Tailscale carries the PC's home address (network.js).
  shareHomeAddress: () => network.shareHomeAddress(homeAddress()),
  // Where a route asked by this PC is approved: Tailscale's list of machines.
  openTailscaleAdmin: () => shell.openExternal('https://login.tailscale.com/admin/machines'),
  printFile: ({ name, data, options }) => printer.print({ name, data: Buffer.from(data || []), options: options || {}, from: os.hostname() }),
  chooseScanDir: async () => {
    const chosen = await dialog.showOpenDialog(win, { title: t('printer.chooseDir'), defaultPath: printer.scanDir, properties: ['openDirectory', 'createDirectory'] });
    if (chosen.canceled || !chosen.filePaths[0]) return false;
    return printer.setScanOptions({ dir: chosen.filePaths[0] });
  },
  openScan: ({ name }) => {
    const file = printer.scanPath(name);
    if (!file) throw new Error(t('printer.scanGone'));
    // A PDF scan opens in PageForge, the PDF editor of the series, when it is installed.
    if (/\.pdf$/i.test(file) && tools.installed('pageforge')) return tools.launch('pageforge', [file]);
    return shell.openPath(file).then((problem) => {
      if (problem) throw new Error(problem);
    });
  },
  showScan: ({ name }) => {
    const file = printer.scanPath(name);
    if (file) shell.showItemInFolder(file);
    else shell.openPath(printer.scanDir);
  },
  choosePrinter: ({ mac }) => printer.choose(String(mac)),
  phoneOn: ({ on }) => phone.setOn(Boolean(on)),
  newCode: () => {
    phone.newCode();
    changed();
  },
  forgetPhone: ({ id }) => phone.forget(String(id)),
  renamePhone: ({ id, name }) => phone.rename(String(id), name),
  setAuto: ({ minutes }) => network.setAuto(minutes, { firstIn: null }),
  setSettings: (patch) => applySettings(patch || {}),
  openDevicePage: ({ key }) => {
    const { ip } = network.device(String(key));
    if (!ip) throw new Error(t('network.noAddress'));
    return shell.openExternal(`http://${ip}/`);
  },
  openExternal: ({ url }) => {
    if (!/^https?:\/\//.test(String(url))) throw new Error(t('main.denied'));
    return shell.openExternal(String(url));
  },
  qr: async ({ text }) => require('qrcode').toDataURL(String(text), { margin: 1, width: 360, errorCorrectionLevel: 'M' }),
  quit: () => {
    quitting = true;
    app.quit();
  },
};
phone.actions = actions;

/** Settings the PC page changes. Only known keys, each checked. */
function applySettings(patch) {
  const data = settings.data;
  if (typeof patch.language === 'string' && ['', 'en', 'fr'].includes(patch.language)) {
    data.language = patch.language;
    setLanguage();
    updateTray();
  }
  if (typeof patch.theme === 'string' || typeof patch.accent === 'string') {
    const chosen = resolveTheme(patch.theme ?? data.theme, patch.accent ?? data.accent);
    data.theme = chosen.base;
    data.accent = chosen.accent;
    applyNativeTheme();
  }
  for (const key of ['notifyNew', 'closeToTray']) if (typeof patch[key] === 'boolean') data[key] = patch[key];
  if (typeof patch.startWithWindows === 'boolean') {
    data.startWithWindows = patch.startWithWindows;
    applyLoginItem();
  }
  settings.save();
  changed();
}

/**
 * The installed app, and only it: its installer puts the uninstaller next to it. A build run from
 * dist\win-unpacked is packaged too, and once put itself in the start with Windows in place of the
 * installed one.
 */
function installedCopy() {
  return app.isPackaged && !process.env.HUBSTATION_DATA
    && fs.existsSync(path.join(path.dirname(process.execPath), 'Uninstall HubStation.exe'));
}

/** Starting with Windows, hidden: the phone finds HubStation without anyone opening it. */
function applyLoginItem() {
  // A run from the sources, a build folder or a check must never register itself.
  if (!installedCopy()) return;
  app.setLoginItemSettings({ openAtLogin: Boolean(settings.data.startWithWindows), args: ['--hidden'] });
}

function applyNativeTheme() {
  const { theme } = settings.data;
  nativeTheme.themeSource = theme === 'auto' ? 'system' : theme === 'light' ? 'light' : 'dark';
  paintBar();
}

// The window has no bar of Windows: the page draws its own (name and version), and Electron draws the
// minimize, maximize and close buttons over it, in the colours of the theme, as in FileDeck.
const BAR_HEIGHT = 46;
function barColors() {
  const { colors } = themeColors(settings.data.theme, settings.data.accent, { dark: nativeTheme.shouldUseDarkColors });
  return { color: colors.bg, symbolColor: colors.text };
}

/** The colours of the theme on the window's buttons, after a change of theme. */
function paintBar() {
  if (!win || win.isDestroyed()) return;
  const { color, symbolColor } = barColors();
  win.setBackgroundColor(color);
  win.setTitleBarOverlay({ color, symbolColor, height: BAR_HEIGHT });
}

let changeTimer = null;
/** Something changed: the PC page and the phones read the state again, once for many changes. */
function changed() {
  phone.changed();
  if (changeTimer) return;
  changeTimer = setTimeout(() => {
    changeTimer = null;
    if (win && !win.isDestroyed()) win.webContents.send('changed');
  }, 150);
}

function handle(channel, fn) {
  ipcMain.handle(channel, async (event, ...args) => {
    try {
      return { value: await fn(...args) };
    } catch (error) {
      return { error: error.message || String(error) };
    }
  });
}

/** The PC's address on the home network, the one the phone's QR code gives ('' when none). */
function homeAddress() {
  const home = phone.view().addresses.find((address) => !address.tailscale);
  return home ? new URL(home.url).hostname : '';
}

handle('state', async () => ({
  ...(await hubState({ pc: true })),
  phone: { ...phone.view(), share: network.homeShare(homeAddress()) },
  settings: {
    language: settings.data.language,
    notifyNew: settings.data.notifyNew,
    closeToTray: settings.data.closeToTray,
    startWithWindows: Boolean(settings.data.startWithWindows),
    packaged: installedCopy(),
  },
  tab: pageTab,
}));
handle('call', async (name, body) => {
  if (!Object.hasOwn(actions, name)) throw new Error(t('main.denied'));
  return actions[name](body || {});
});
ipcMain.on('pageError', (event, message) => console.error('Page error:', message));

function showWindow(tab = '') {
  if (tab) pageTab = tab;
  if (!win || win.isDestroyed()) createWindow();
  else {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    if (tab) win.webContents.send('showTab', tab);
  }
}

function createWindow() {
  win = new BrowserWindow({
    width: 1080,
    height: 720,
    minWidth: 720,
    minHeight: 480,
    show: false,
    title: 'HubStation',
    icon: path.join(SRC, 'ui', 'icon.png'),
    autoHideMenuBar: true,
    backgroundColor: barColors().color,
    titleBarStyle: 'hidden',
    titleBarOverlay: { ...barColors(), height: BAR_HEIGHT },
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
    },
  });
  win.removeMenu();
  win.once('ready-to-show', () => {
    if (!process.env.HUBSTATION_OFFSCREEN) win.show();
  });
  win.on('close', (event) => {
    if (quitting || !settings.data.closeToTray) return;
    event.preventDefault();
    win.hide();
    if (!settings.data.trayHint && Notification.isSupported()) {
      settings.data.trayHint = true;
      settings.save();
      new Notification({ title: 'HubStation', body: t('notify.trayHint'), icon: path.join(SRC, 'ui', 'icon.png') }).show();
    }
  });
  win.on('closed', () => {
    win = null;
  });
  // Links to the outside open in the browser, never in the app.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith('hub://app/')) event.preventDefault();
  });
  win.webContents.on('render-process-gone', (event, details) => console.error('Page gone:', details.reason));
  win.loadURL('hub://app/ui/index.html');
}

function updateTray() {
  if (!tray) return;
  tray.setToolTip('HubStation');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: t('tray.open'), click: () => showWindow() },
    { label: t('tray.scan'), click: () => network.scan() },
    { type: 'separator' },
    { label: t('tray.quit'), click: () => actions.quit() },
  ]));
}

app.whenReady().then(async () => {
  console.log('Start');
  log.write('INFO', `Start ${app.getVersion()}`);
  protocol.handle('hub', (request) => {
    const url = new URL(request.url);
    const file = path.normalize(path.join(SRC, decodeURIComponent(url.pathname)));
    if (!file.startsWith(SRC + path.sep) || file.startsWith(path.join(SRC, 'main'))) return new Response('Not found', { status: 404 });
    return net.fetch(pathToFileURL(file).toString());
  });
  // The first start of the installed app turns on the start with Windows; the user may turn it off.
  if (settings.data.startWithWindows === null) {
    settings.data.startWithWindows = installedCopy();
    settings.save();
  }
  applyLoginItem();
  applyNativeTheme();
  nativeTheme.on('updated', () => {
    paintBar();
    changed();
  });
  tray = new Tray(nativeImage.createFromPath(path.join(SRC, 'ui', 'icon.png')).resize({ width: 16, height: 16 }));
  tray.on('click', () => showWindow());
  updateTray();
  if (!quiet) createWindow();
  await phone.start();
  printer.start();
  // Tailscale is read at once (a local command), so its block is right before the first scan.
  network.refreshTailscale();
  if (!process.env.HUBSTATION_DATA) listener.start();
  // HUBSTATION_SCAN=off: a check scans only when it asks.
  network.setAuto(netStore.data.autoMinutes ?? 5, { firstIn: process.env.HUBSTATION_SCAN === 'off' ? null : 4000 });
  // A tool that starts or stops changes the tiles: its link file comes or goes.
  try {
    fs.watch(linksDir, () => changed());
  } catch (error) {
    console.error('Cannot watch the links:', error.message);
  }
});

app.on('window-all-closed', () => {
  // HubStation stays in the notification area: the phone still needs it.
});

app.on('before-quit', () => {
  quitting = true;
  network.stop();
  listener.stop();
  printer.stop();
  settings.flush();
  netStore.flush();
  phone.stop();
  log.write('INFO', 'Quit');
});
