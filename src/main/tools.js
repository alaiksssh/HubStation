// The tools HubStation opens: where each is installed, whether it runs, and whether its phone page
// can be reached through HubStation.
//
// A tool with a phone page writes a "link" file into the `links` folder of HubStation's data while it
// runs: its local port and a key. HubStation alone sends phones there (phone.js), adding the key, so
// the tool's server listens on 127.0.0.1 only and needs no pairing of its own. A link whose program
// stopped (it crashed, or the PC restarted) is ignored.
//
// A phone page asked while its tool is stopped starts that tool in the background (`--hub-serve`):
// no window, only its phone server, and it quits by itself once no page has asked it anything for a
// while. So only HubStation needs to stay open on the PC. A tool started that way opens its window
// as usual when the user starts it on the PC.
const fs = require('node:fs');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');

const local = process.env.LOCALAPPDATA || '';
const programs = process.env.ProgramFiles || 'C:\\Program Files';

/** The known tools, in the order of the pages. `exe` lists the places an install may be. */
const TOOLS = [
  {
    id: 'clipshelf', name: 'ClipShelf', process: 'ClipShelf.exe', phone: true,
    exe: [path.join(local, 'Programs', 'clipshelf', 'ClipShelf.exe')],
  },
  {
    id: 'filedeck', name: 'FileDeck', process: 'FileDeck.exe', phone: true,
    // FileDeck was MediaDeck up to 1.5.1, and MediaShelf before: an install not updated yet keeps the
    // old program and writes its link under the old id. The installer kept the folder of MediaShelf.
    oldIds: ['mediadeck'],
    oldProcesses: ['MediaDeck.exe'],
    exe: [
      path.join(local, 'Programs', 'mediashelf', 'FileDeck.exe'), path.join(local, 'Programs', 'filedeck', 'FileDeck.exe'),
      path.join(local, 'Programs', 'mediashelf', 'MediaDeck.exe'), path.join(local, 'Programs', 'mediadeck', 'MediaDeck.exe'),
    ],
  },
  {
    id: 'gearscope', name: 'GearScope', process: 'GearScope.exe', phone: true,
    exe: [path.join(programs, 'GearScope', 'GearScope.exe')],
  },
  // The PDF editor (1.5.1): on the PC only. The scans saved as PDF open in it when it is installed.
  {
    id: 'pageforge', name: 'PageForge', process: 'PageForge.exe', phone: false,
    exe: [path.join(local, 'Programs', 'pageforge', 'PageForge.exe')],
  },
];

const LINK_ID = /^[a-z][a-z0-9-]{1,30}$/;
/** How long a phone page waits for a tool started in the background: GearScope goes through its admin task. */
const SERVE_WAIT = 30e3;
const KEY = /^[A-Za-z0-9_-]{32,128}$/;

/** Whether a process with this id runs. */
function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it runs, but belongs to someone else (an elevated app).
    return error.code === 'EPERM';
  }
}

/** The names of the programs running now, lower case. */
function runningNames() {
  return new Promise((resolve) => {
    execFile('tasklist.exe', ['/FO', 'CSV', '/NH'], { windowsHide: true, timeout: 10e3, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
      const names = new Set();
      for (const line of String(stdout || '').split(/\r?\n/)) {
        const match = /^"([^"]+)"/.exec(line);
        if (match) names.add(match[1].toLowerCase());
      }
      resolve(names);
    });
  });
}

class Tools {
  constructor({ linksDir, t = (key) => key, running = runningNames, launch = null, exists = fs.existsSync, now = Date.now, wait = SERVE_WAIT }) {
    Object.assign(this, { linksDir, t, running, exists, now, wait });
    this.launchProgram = launch || ((exe, args = []) => {
      const child = spawn(exe, args, { detached: true, stdio: 'ignore', windowsHide: false });
      child.on('error', (error) => console.error(`Cannot start ${exe}:`, error.message));
      child.unref();
    });
    this.names = new Set();
    this.checked = 0;
    // The background starts under way, by tool: phone pages asking at the same time wait for one start.
    this.starting = new Map();
    fs.mkdirSync(linksDir, { recursive: true });
  }

  /** The link a running tool left, or null; a tool renamed may have left it under its old id. */
  link(id) {
    const old = TOOLS.find((tool) => tool.id === id)?.oldIds || [];
    for (const name of [id, ...old]) {
      const data = this.linkOf(name);
      if (data) return data;
    }
    return null;
  }

  linkOf(id) {
    if (!LINK_ID.test(id)) return null;
    try {
      const data = JSON.parse(fs.readFileSync(path.join(this.linksDir, `${id}.json`), 'utf8'));
      if (data.id !== id || !Number.isInteger(data.port) || data.port < 1 || data.port > 65535 || !KEY.test(String(data.key))) return null;
      if (!alive(data.pid)) return null;
      return data;
    } catch {
      return null;
    }
  }

  /** The installed program of a tool: the one its link names first, then the usual places. */
  exeOf(tool) {
    const linked = this.link(tool.id)?.exe;
    const candidates = [linked, ...tool.exe].filter((file) => typeof file === 'string' && /\.exe$/i.test(file));
    return candidates.find((file) => this.exists(file)) || '';
  }

  /** Reads the running programs again, at most every 2 seconds. */
  async refresh() {
    if (this.now() - this.checked < 2000) return;
    this.checked = this.now();
    this.names = await this.running();
  }

  /** Whether the program of a tool runs, link or not (the last list of programs read). */
  runs(tool) {
    return [tool.process, ...(tool.oldProcesses || [])].some((name) => this.names.has(name.toLowerCase()));
  }

  /** What the pages show of each tool. */
  async list() {
    await this.refresh();
    return TOOLS.map((tool) => {
      const exe = this.exeOf(tool);
      const link = tool.phone ? this.link(tool.id) : null;
      return {
        id: tool.id,
        name: tool.name,
        installed: Boolean(exe),
        running: Boolean(link) || this.runs(tool),
        phone: tool.phone,
        // The phone page answers only while the tool runs a version that writes its link.
        linked: Boolean(link),
        // Started for a phone page, without a window: it will quit by itself.
        background: Boolean(link?.background),
        // Stopped, but its phone page starts it when asked. One that runs without a link is an old
        // version: started again, it would only bring its window up on the PC.
        startable: Boolean(tool.phone && exe && !link && !this.runs(tool)),
        version: link?.version || '',
        // The icons of the tools are copies of their own, kept in ui/tools/.
        icon: `/ui/tools/${tool.id}.png`,
      };
    });
  }

  toolOf(id) {
    const tool = TOOLS.find((item) => item.id === id);
    if (!tool) throw new Error(this.t('tool.unknown'));
    return tool;
  }

  /**
   * Starts a tool on the PC, with `files` to open when given. A running one is left alone: it shows
   * itself at a second start, and opens the files given then.
   */
  launch(id, files = []) {
    const tool = this.toolOf(id);
    const exe = this.exeOf(tool);
    if (!exe) throw new Error(this.t('tool.notInstalled', { name: tool.name }));
    this.launchProgram(exe, files);
    this.checked = 0;
    return true;
  }

  /** Whether a tool is installed on this PC. */
  installed(id) {
    const tool = TOOLS.find((item) => item.id === id);
    return Boolean(tool && this.exeOf(tool));
  }

  /**
   * The link of a tool, starting it in the background first when it is stopped. Null when the tool is
   * not installed, runs without a link (an old version), or did not answer in time (an old version
   * that does not know `--hub-serve` opens its window instead and writes no link).
   */
  serve(id) {
    const now = this.link(id);
    if (now) return Promise.resolve(now);
    const tool = TOOLS.find((item) => item.id === id);
    if (!tool?.phone) return Promise.resolve(null);
    if (this.starting.has(id)) return this.starting.get(id);
    const exe = this.exeOf(tool);
    if (!exe) return Promise.resolve(null);
    const started = (async () => {
      this.checked = 0;
      await this.refresh();
      if (this.runs(tool)) return null;
      this.launchProgram(exe, ['--hub-serve']);
      this.checked = 0;
      const end = Date.now() + this.wait;
      while (Date.now() < end) {
        await new Promise((resolve) => { setTimeout(resolve, 250); });
        const link = this.link(id);
        if (link) return link;
      }
      return null;
    })().finally(() => this.starting.delete(id));
    this.starting.set(id, started);
    return started;
  }
}

module.exports = { Tools, TOOLS, alive, runningNames };
