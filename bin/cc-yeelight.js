#!/usr/bin/env node
const net = require('node:net');
const dgram = require('node:dgram');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

// ---------- paths ----------

const XDG_CONFIG = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
const CONFIG_DIR = path.join(XDG_CONFIG, 'cc-yeelight');
const CONFIG_PATH = process.env.CC_YEELIGHT_CONFIG || path.join(CONFIG_DIR, 'config.json');
const FRONT_STATE_PATH =
  process.env.CC_YEELIGHT_FRONT_STATE || path.join(os.tmpdir(), 'cc-yeelight-front.json');
const BG_STATE_PATH =
  process.env.CC_YEELIGHT_BG_STATE || path.join(os.tmpdir(), 'cc-yeelight-bg.json');
const CLAUDE_SETTINGS_PATH = path.join(os.homedir(), '.claude', 'settings.json');

// ---------- defaults ----------

const DEFAULTS = {
  port: 55443,
  // breaths: 0 = infinite (loops until cancel), 1+ = finite (auto-restores after)
  notification: { color: 0xffa500, minBright: 20, maxBright: 90, durationMs: 1500, breaths: 1 },
  stop: { color: 0x00ff00, minBright: 20, maxBright: 90, durationMs: 1000, breaths: 1 },
  focused: {
    softPulse: { color: 0xffa500, minBright: 25, maxBright: 55, durationMs: 2000, breaths: 1 },
    needInput: { color: 0xff0000, bright: 50 },
    working: { color: 0x00ff00, bright: 50 },
    done: { color: 0xffffff, bright: 50 },
  },
};

const CONFIG_TEMPLATE = {
  host: null,
  port: 55443,
  notification: { color: 16753920, minBright: 20, maxBright: 90, durationMs: 1500, breaths: 1 },
  stop: { color: 65280, minBright: 20, maxBright: 90, durationMs: 1000, breaths: 1 },
  focused: {
    softPulse: { color: 16753920, minBright: 25, maxBright: 55, durationMs: 2000, breaths: 1 },
    needInput: { color: 16711680, bright: 50 },
    working: { color: 65280, bright: 50 },
    done: { color: 16777215, bright: 50 },
  },
};

const HOOK_BINDINGS = {
  Notification: 'cc-yeelight notify',
  Stop: 'cc-yeelight stop-event',
  UserPromptSubmit: 'cc-yeelight working',
  SessionStart: 'cc-yeelight session-start',
  SessionEnd: 'cc-yeelight session-end',
};

// ---------- config ----------

function deepMerge(base, over) {
  if (typeof over !== 'object' || over === null) return over ?? base;
  if (typeof base !== 'object' || base === null) return over;
  const out = Array.isArray(base) ? [...base] : { ...base };
  for (const k of Object.keys(over)) {
    out[k] = typeof base?.[k] === 'object' && base[k] !== null && !Array.isArray(base[k])
      ? deepMerge(base[k], over[k])
      : over[k];
  }
  return out;
}

function loadConfig() {
  let fileCfg = {};
  if (fs.existsSync(CONFIG_PATH)) {
    try {
      fileCfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    } catch (err) {
      console.error(`config parse error (${CONFIG_PATH}): ${err.message}`);
    }
  }
  const merged = deepMerge(DEFAULTS, fileCfg);
  return {
    host: process.env.CC_YEELIGHT_HOST || fileCfg.host || null,
    port: Number(process.env.CC_YEELIGHT_PORT || fileCfg.port || DEFAULTS.port),
    notification: merged.notification,
    stop: merged.stop,
    focused: merged.focused,
  };
}

function requireHost(cfg) {
  if (cfg.host) return;
  console.error(
    `No host configured.\n` +
      `  1. Run "cc-yeelight init" to create ${CONFIG_PATH}\n` +
      `  2. Run "cc-yeelight discover" to find your bar's IP\n` +
      `  3. Edit ${CONFIG_PATH} and set "host": "<ip>"\n` +
      `  (Or set the CC_YEELIGHT_HOST env var.)`,
  );
  process.exit(0); // exit 0 so hooks never block Claude
}

// ---------- focus detection (macOS) ----------

const TERM_TO_APP = {
  Apple_Terminal: ['Terminal'],
  'iTerm.app': ['iTerm2', 'iTerm'],
  vscode: ['Code', 'Code - Insiders', 'Cursor'],
  WezTerm: ['WezTerm'],
  ghostty: ['Ghostty'],
  WarpTerminal: ['Warp', 'WarpTerminal'],
  alacritty: ['Alacritty'],
  kitty: ['kitty'],
  Tabby: ['Tabby'],
  Hyper: ['Hyper'],
};

function frontmostAppName() {
  try {
    const out = execFileSync('/usr/bin/lsappinfo', ['front'], {
      encoding: 'utf8', timeout: 1200, stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const m = /"([^"]+)"/.exec(out);
    if (m) return m[1];
  } catch {}
  try {
    return execFileSync(
      '/usr/bin/osascript',
      ['-e', 'tell application "System Events" to name of first process whose frontmost is true'],
      { encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim() || null;
  } catch {}
  return null;
}

function isTerminalFocused() {
  if (process.platform !== 'darwin') return false;
  const term = process.env.TERM_PROGRAM;
  if (!term) return false;
  const expected = TERM_TO_APP[term] || [term];
  const front = frontmostAppName();
  if (!front) return false;
  const f = front.toLowerCase();
  return expected.some((n) => f === n.toLowerCase());
}

// ---------- TCP transport ----------

function sendCommands(host, port, requests, { timeoutMs = 3000, drainMs = 350 } = {}) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host, port });
    const responses = [];
    let buffer = '';
    let settled = false;
    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      err ? reject(err) : resolve(responses);
    };
    const timer = setTimeout(
      () => finish(new Error(`Yeelight timeout (${host}:${port})`)),
      timeoutMs,
    );
    sock.on('connect', () => {
      for (const req of requests) sock.write(JSON.stringify(req) + '\r\n');
      setTimeout(() => finish(null), drainMs);
    });
    sock.on('data', (chunk) => {
      buffer += chunk.toString();
      const lines = buffer.split('\r\n');
      buffer = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        try { responses.push(JSON.parse(line)); } catch {}
      }
    });
    sock.on('error', (err) => finish(err));
  });
}

// ---------- state capture / restore ----------

const FRONT_PROPS = ['power', 'color_mode', 'ct', 'rgb', 'bright', 'hue', 'sat'];
const BG_PROPS = ['bg_power', 'bg_lmode', 'bg_ct', 'bg_rgb', 'bg_bright', 'bg_hue', 'bg_sat'];

async function captureState(cfg) {
  const res = await sendCommands(cfg.host, cfg.port, [
    { id: 1, method: 'get_prop', params: [...FRONT_PROPS, ...BG_PROPS] },
  ]);
  const r = res.find((x) => x.id === 1)?.result || [];
  return {
    front: {
      power: r[0] || 'on',
      color_mode: Number(r[1]) || 2,
      ct: Number(r[2]) || 4000,
      rgb: Number(r[3]) || 0,
      bright: Number(r[4]) || 50,
      hue: Number(r[5]) || 0,
      sat: Number(r[6]) || 0,
    },
    bg: {
      power: r[7] || 'off',
      lmode: Number(r[8]) || 1,
      ct: Number(r[9]) || 4000,
      rgb: Number(r[10]) || 0,
      bright: Number(r[11]) || 50,
      hue: Number(r[12]) || 0,
      sat: Number(r[13]) || 0,
    },
  };
}

async function ensureFrontStateSaved(cfg) {
  if (fs.existsSync(FRONT_STATE_PATH)) return;
  const s = await captureState(cfg);
  fs.writeFileSync(FRONT_STATE_PATH, JSON.stringify(s.front));
}

async function ensureBgStateSaved(cfg) {
  if (fs.existsSync(BG_STATE_PATH)) return;
  const s = await captureState(cfg);
  fs.writeFileSync(BG_STATE_PATH, JSON.stringify(s.bg));
}

async function restoreFrontState(cfg) {
  if (!fs.existsSync(FRONT_STATE_PATH)) {
    await sendCommands(cfg.host, cfg.port, [{ id: 1, method: 'stop_cf', params: [] }]);
    return;
  }
  let s;
  try { s = JSON.parse(fs.readFileSync(FRONT_STATE_PATH, 'utf8')); }
  catch { try { fs.unlinkSync(FRONT_STATE_PATH); } catch {} return; }

  const cmds = [{ id: 1, method: 'stop_cf', params: [] }];
  if (s.power === 'off') {
    cmds.push({ id: 2, method: 'set_power', params: ['off', 'smooth', 300] });
  } else {
    cmds.push({ id: 2, method: 'set_power', params: ['on', 'smooth', 200] });
    if (s.color_mode === 1) cmds.push({ id: 3, method: 'set_rgb', params: [s.rgb, 'smooth', 300] });
    else if (s.color_mode === 3) cmds.push({ id: 3, method: 'set_hsv', params: [s.hue, s.sat, 'smooth', 300] });
    else cmds.push({ id: 3, method: 'set_ct_abx', params: [s.ct, 'smooth', 300] });
    if (s.bright > 0) cmds.push({ id: 4, method: 'set_bright', params: [s.bright, 'smooth', 300] });
  }
  await sendCommands(cfg.host, cfg.port, cmds, { drainMs: 700, timeoutMs: 4000 });
  try { fs.unlinkSync(FRONT_STATE_PATH); } catch {}
}

async function restoreBgState(cfg) {
  if (!fs.existsSync(BG_STATE_PATH)) {
    await sendCommands(cfg.host, cfg.port, [{ id: 1, method: 'bg_stop_cf', params: [] }]);
    return;
  }
  let s;
  try { s = JSON.parse(fs.readFileSync(BG_STATE_PATH, 'utf8')); }
  catch { try { fs.unlinkSync(BG_STATE_PATH); } catch {} return; }

  const cmds = [{ id: 1, method: 'bg_stop_cf', params: [] }];
  if (s.power === 'off') {
    cmds.push({ id: 2, method: 'bg_set_power', params: ['off', 'smooth', 300] });
  } else {
    cmds.push({ id: 2, method: 'bg_set_power', params: ['on', 'smooth', 200] });
    if (s.lmode === 1) cmds.push({ id: 3, method: 'bg_set_rgb', params: [s.rgb, 'smooth', 300] });
    else if (s.lmode === 3) cmds.push({ id: 3, method: 'bg_set_hsv', params: [s.hue, s.sat, 'smooth', 300] });
    else cmds.push({ id: 3, method: 'bg_set_ct_abx', params: [s.ct, 'smooth', 300] });
    if (s.bright > 0) cmds.push({ id: 4, method: 'bg_set_bright', params: [s.bright, 'smooth', 300] });
  }
  await sendCommands(cfg.host, cfg.port, cmds, { drainMs: 700, timeoutMs: 4000 });
  try { fs.unlinkSync(BG_STATE_PATH); } catch {}
}

// ---------- behaviors ----------

function breathExpression({ color, minBright, maxBright, durationMs }) {
  return `${durationMs},1,${color},${maxBright},${durationMs},1,${color},${minBright}`;
}

function scheduleDetachedFrontRestore(delayMs) {
  const { spawn } = require('node:child_process');
  const child = spawn(
    process.execPath,
    [__filename, '_restore-front-after', String(delayMs)],
    { detached: true, stdio: 'ignore' },
  );
  child.unref();
}

async function startFrontPulse(cfg, profile) {
  await ensureFrontStateSaved(cfg);
  const breaths = Math.max(0, Number(profile.breaths ?? 0) | 0);
  const count = breaths > 0 ? breaths * 2 : 0;
  await sendCommands(cfg.host, cfg.port, [
    { id: 1, method: 'set_power', params: ['on', 'smooth', 200] },
    // action=1 means stay at last frame when the flow ends — we restore explicitly.
    { id: 2, method: 'start_cf', params: [count, 1, breathExpression(profile)] },
  ]);
  if (breaths > 0) {
    const restoreAfter = profile.durationMs * count + 250;
    scheduleDetachedFrontRestore(restoreAfter);
  }
}

async function bgSolid(cfg, color, bright) {
  await ensureBgStateSaved(cfg);
  await sendCommands(
    cfg.host, cfg.port,
    [
      { id: 1, method: 'bg_stop_cf', params: [] },
      { id: 2, method: 'bg_set_power', params: ['on', 'smooth', 200] },
      { id: 3, method: 'bg_set_rgb', params: [color, 'smooth', 300] },
      { id: 4, method: 'bg_set_bright', params: [bright, 'smooth', 300] },
    ],
    { drainMs: 600, timeoutMs: 3500 },
  );
}

async function notify(cfg) {
  if (isTerminalFocused()) {
    await bgSolid(cfg, cfg.focused.needInput.color, cfg.focused.needInput.bright);
    await startFrontPulse(cfg, cfg.focused.softPulse);
  } else {
    await startFrontPulse(cfg, cfg.notification);
  }
}

async function stopEvent(cfg) {
  if (isTerminalFocused()) {
    await bgSolid(cfg, cfg.focused.done.color, cfg.focused.done.bright);
    await restoreFrontState(cfg);
  } else {
    await startFrontPulse(cfg, cfg.stop);
  }
}

async function working(cfg) {
  // UserPromptSubmit always implies focus — the user just typed in the terminal.
  await bgSolid(cfg, cfg.focused.working.color, cfg.focused.working.bright);
  await restoreFrontState(cfg);
}

async function sessionStartCmd(cfg) {
  await ensureBgStateSaved(cfg);
}

async function sessionEndCmd(cfg) {
  await restoreBgState(cfg);
  await restoreFrontState(cfg);
}

async function cancelCmd(cfg) {
  await restoreFrontState(cfg);
  await restoreBgState(cfg);
}

async function quickTest(cfg) {
  console.log(`Pinging ${cfg.host}:${cfg.port} ...`);
  console.log(
    'Focused right now:', isTerminalFocused(),
    `(TERM_PROGRAM=${process.env.TERM_PROGRAM || '<unset>'}, frontmost=${frontmostAppName()})`,
  );
  const before = await captureState(cfg);
  console.log('State before:', JSON.stringify(before, null, 2));
  await ensureFrontStateSaved(cfg);
  await ensureBgStateSaved(cfg);
  console.log('Cycling BG: red 2s -> green 2s -> white 2s ...');
  await bgSolid(cfg, cfg.focused.needInput.color, cfg.focused.needInput.bright);
  await new Promise((r) => setTimeout(r, 2000));
  await bgSolid(cfg, cfg.focused.working.color, cfg.focused.working.bright);
  await new Promise((r) => setTimeout(r, 2000));
  await bgSolid(cfg, cfg.focused.done.color, cfg.focused.done.bright);
  await new Promise((r) => setTimeout(r, 2000));
  console.log('Front: soft amber pulse 4s...');
  await startFrontPulse(cfg, cfg.focused.softPulse);
  await new Promise((r) => setTimeout(r, 4000));
  console.log('Restoring both channels...');
  await restoreFrontState(cfg);
  await restoreBgState(cfg);
  await new Promise((r) => setTimeout(r, 800));
  const after = await captureState(cfg);
  console.log('State after:', JSON.stringify(after, null, 2));
}

// ---------- discovery ----------

function discover(timeoutMs = 4000) {
  return new Promise((resolve) => {
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    const found = new Map();
    const probe = Buffer.from(
      'M-SEARCH * HTTP/1.1\r\n' +
        'HOST: 239.255.255.250:1982\r\n' +
        'MAN: "ssdp:discover"\r\n' +
        'ST: wifi_bulb\r\n\r\n',
    );
    sock.on('message', (data, rinfo) => {
      const text = data.toString();
      const loc = /Location:\s*yeelight:\/\/([^\s\r\n]+)/i.exec(text);
      const addr = loc ? loc[1] : `${rinfo.address}:${rinfo.port}`;
      const get = (name) => {
        const m = new RegExp(`^${name}\\s*:\\s*([^\\r\\n]+)`, 'im').exec(text);
        return m ? m[1].trim() : undefined;
      };
      if (!loc && !get('id')) return;
      found.set(addr, {
        address: addr, id: get('id'), model: get('model'), fw_ver: get('fw_ver'),
        power: get('power'), bright: get('bright'), name: get('name'), support: get('support'),
      });
    });
    sock.bind(0, '0.0.0.0', () => {
      try { sock.setMulticastTTL(2); } catch {}
      const sendOnce = () => sock.send(probe, 1982, '239.255.255.250');
      sendOnce();
      setTimeout(sendOnce, 400);
      setTimeout(sendOnce, 900);
    });
    setTimeout(() => { sock.close(); resolve([...found.values()]); }, timeoutMs);
  });
}

// ---------- init / install-hooks / uninstall-hooks ----------

function initCmd({ force = false } = {}) {
  if (fs.existsSync(CONFIG_PATH) && !force) {
    console.error(`Config already exists at ${CONFIG_PATH}.`);
    console.error('Use "cc-yeelight init --force" to overwrite.');
    return;
  }
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(CONFIG_TEMPLATE, null, 2) + '\n');
  console.log(`Wrote ${CONFIG_PATH}`);
  console.log('Next steps:');
  console.log('  1. cc-yeelight discover       # find your bar IP');
  console.log(`  2. edit ${CONFIG_PATH}  # paste the IP into "host"`);
  console.log('  3. cc-yeelight test           # verify it controls the bar');
  console.log('  4. cc-yeelight install-hooks  # wire into Claude Code globally');
}

function backupClaudeSettings() {
  if (!fs.existsSync(CLAUDE_SETTINGS_PATH)) return null;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').replace(/Z$/, '');
  const dest = `${CLAUDE_SETTINGS_PATH}.bak.${stamp}`;
  fs.copyFileSync(CLAUDE_SETTINGS_PATH, dest);
  return dest;
}

function loadClaudeSettings() {
  if (!fs.existsSync(CLAUDE_SETTINGS_PATH)) return {};
  return JSON.parse(fs.readFileSync(CLAUDE_SETTINGS_PATH, 'utf8'));
}

function writeClaudeSettings(settings) {
  fs.mkdirSync(path.dirname(CLAUDE_SETTINGS_PATH), { recursive: true });
  fs.writeFileSync(CLAUDE_SETTINGS_PATH, JSON.stringify(settings, null, 2) + '\n');
}

function pruneOurHooks(settings) {
  if (!settings.hooks) return 0;
  let removed = 0;
  for (const event of Object.keys(settings.hooks)) {
    settings.hooks[event] = (settings.hooks[event] || []).filter((group) => {
      const before = group.hooks?.length || 0;
      group.hooks = (group.hooks || []).filter((h) => !((h.command || '').includes('cc-yeelight')));
      removed += before - group.hooks.length;
      return group.hooks.length > 0;
    });
    if (settings.hooks[event].length === 0) delete settings.hooks[event];
  }
  if (Object.keys(settings.hooks).length === 0) delete settings.hooks;
  return removed;
}

function installHooksCmd() {
  let settings;
  try { settings = loadClaudeSettings(); }
  catch (err) {
    console.error(`Couldn't parse ${CLAUDE_SETTINGS_PATH}: ${err.message}`);
    process.exit(1);
  }
  const backup = backupClaudeSettings();

  pruneOurHooks(settings);
  settings.hooks = settings.hooks || {};

  for (const [event, command] of Object.entries(HOOK_BINDINGS)) {
    settings.hooks[event] = settings.hooks[event] || [];
    let group = settings.hooks[event].find((g) => (g.matcher ?? '') === '');
    if (!group) {
      group = { matcher: '', hooks: [] };
      settings.hooks[event].push(group);
    }
    group.hooks.push({ type: 'command', command, timeout: 8 });
  }

  writeClaudeSettings(settings);
  console.log(`Installed cc-yeelight hooks into ${CLAUDE_SETTINGS_PATH}`);
  for (const [event, command] of Object.entries(HOOK_BINDINGS)) {
    console.log(`  ${event}: ${command}`);
  }
  if (backup) console.log(`Backup at ${backup}`);
}

function uninstallHooksCmd() {
  if (!fs.existsSync(CLAUDE_SETTINGS_PATH)) {
    console.error(`No ${CLAUDE_SETTINGS_PATH} found — nothing to uninstall.`);
    return;
  }
  let settings;
  try { settings = loadClaudeSettings(); }
  catch (err) {
    console.error(`Couldn't parse ${CLAUDE_SETTINGS_PATH}: ${err.message}`);
    process.exit(1);
  }
  const backup = backupClaudeSettings();
  const removed = pruneOurHooks(settings);
  writeClaudeSettings(settings);
  console.log(`Removed ${removed} cc-yeelight hook entry/entries from ${CLAUDE_SETTINGS_PATH}`);
  if (backup) console.log(`Backup at ${backup}`);
}

// ---------- config get/set/list ----------

function parseConfigValue(raw) {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (raw === 'null') return null;
  if (/^0x[0-9a-f]+$/i.test(raw)) return parseInt(raw, 16);
  if (/^#[0-9a-f]{6}$/i.test(raw)) return parseInt(raw.slice(1), 16);
  if (/^-?\d+(\.\d+)?$/.test(raw)) return Number(raw);
  return raw;
}

function getNested(obj, dottedKey) {
  return dottedKey.split('.').reduce(
    (acc, k) => (acc !== undefined && acc !== null ? acc[k] : undefined),
    obj,
  );
}

function setNested(obj, dottedKey, value) {
  const parts = dottedKey.split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const k = parts[i];
    if (typeof cur[k] !== 'object' || cur[k] === null || Array.isArray(cur[k])) {
      cur[k] = {};
    }
    cur = cur[k];
  }
  cur[parts[parts.length - 1]] = value;
}

function deleteNested(obj, dottedKey) {
  const parts = dottedKey.split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    if (typeof cur?.[parts[i]] !== 'object' || cur[parts[i]] === null) return false;
    cur = cur[parts[i]];
  }
  if (parts[parts.length - 1] in cur) {
    delete cur[parts[parts.length - 1]];
    return true;
  }
  return false;
}

function loadConfigFileRaw() {
  if (!fs.existsSync(CONFIG_PATH)) return {};
  try {
    return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch (err) {
    console.error(`config parse error (${CONFIG_PATH}): ${err.message}`);
    process.exit(1);
  }
}

function writeConfigFile(obj) {
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(obj, null, 2) + '\n');
}

function configCmd(args) {
  const sub = args[0];
  switch (sub) {
    case 'path':
      console.log(CONFIG_PATH);
      return;
    case 'list': {
      const cfg = loadConfigFileRaw();
      console.log(JSON.stringify(cfg, null, 2));
      return;
    }
    case 'get': {
      const key = args[1];
      if (!key) {
        console.error('Usage: cc-yeelight config get <dotted.key>');
        process.exit(1);
      }
      const cfg = loadConfigFileRaw();
      const value = getNested(cfg, key);
      if (value === undefined) {
        console.error(`Key "${key}" is not set.`);
        process.exit(1);
      }
      console.log(typeof value === 'object' ? JSON.stringify(value, null, 2) : String(value));
      return;
    }
    case 'set': {
      const key = args[1];
      const raw = args[2];
      if (!key || raw === undefined) {
        console.error('Usage: cc-yeelight config set <dotted.key> <value>');
        console.error('Hex colors accepted (e.g. 0xff0000 or #ff0000)');
        process.exit(1);
      }
      const cfg = loadConfigFileRaw();
      const value = parseConfigValue(raw);
      setNested(cfg, key, value);
      writeConfigFile(cfg);
      console.log(`${key} = ${typeof value === 'object' ? JSON.stringify(value) : value}`);
      return;
    }
    case 'unset':
    case 'delete':
    case 'rm': {
      const key = args[1];
      if (!key) {
        console.error('Usage: cc-yeelight config unset <dotted.key>');
        process.exit(1);
      }
      const cfg = loadConfigFileRaw();
      if (deleteNested(cfg, key)) {
        writeConfigFile(cfg);
        console.log(`deleted ${key}`);
      } else {
        console.error(`Key "${key}" was not set.`);
        process.exit(1);
      }
      return;
    }
    default:
      console.error(
        'Usage: cc-yeelight config <sub> [args]\n\n' +
          '  list                List all current config (JSON)\n' +
          '  get <key>           Read a value by dotted key\n' +
          '  set <key> <value>   Write a value (accepts 0xRRGGBB, #RRGGBB, numbers, booleans)\n' +
          '  unset <key>         Remove a key\n' +
          '  path                Print the config file path\n\n' +
          'Examples:\n' +
          '  cc-yeelight config set notification.breaths 1\n' +
          '  cc-yeelight config set focused.softPulse.maxBright 40\n' +
          '  cc-yeelight config set notification.color 0xff8800\n' +
          '  cc-yeelight config get focused.needInput.color',
      );
      process.exit(1);
  }
}

// ---------- main ----------

function readPackageVersion() {
  try {
    return require(path.join(__dirname, '..', 'package.json')).version;
  } catch { return 'unknown'; }
}

async function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  const flags = new Set(argv.slice(1));

  if (cmd === '--version' || cmd === '-v' || cmd === 'version') {
    console.log(readPackageVersion());
    return;
  }

  if (cmd === 'init') return initCmd({ force: flags.has('--force') });
  if (cmd === 'install-hooks') return installHooksCmd();
  if (cmd === 'uninstall-hooks') return uninstallHooksCmd();
  if (cmd === 'focus') {
    console.log(JSON.stringify({
      platform: process.platform,
      term_program: process.env.TERM_PROGRAM,
      frontmost: frontmostAppName(),
      focused: isTerminalFocused(),
    }, null, 2));
    return;
  }
  if (cmd === 'discover') {
    console.error('Scanning for Yeelight devices on 239.255.255.250:1982 ...');
    const devs = await discover();
    if (!devs.length) {
      console.error(
        'No devices found. Check: (1) LAN Control ON in Yeelight app, ' +
          '(2) same subnet, (3) firewall allows UDP/1982.',
      );
    } else {
      console.log(JSON.stringify(devs, null, 2));
    }
    return;
  }

  const cfg = loadConfig();

  try {
    switch (cmd) {
      case 'state':         requireHost(cfg); console.log(JSON.stringify(await captureState(cfg), null, 2)); return;
      case 'test':          requireHost(cfg); await quickTest(cfg); return;
      case 'notify':        requireHost(cfg); await notify(cfg); return;
      case 'stop-event':    requireHost(cfg); await stopEvent(cfg); return;
      case 'working':       requireHost(cfg); await working(cfg); return;
      case 'session-start': requireHost(cfg); await sessionStartCmd(cfg); return;
      case 'session-end':   requireHost(cfg); await sessionEndCmd(cfg); return;
      case 'cancel':        requireHost(cfg); await cancelCmd(cfg); return;
      case '_restore-front-after': {
        requireHost(cfg);
        const delayMs = Number(argv[1] || 0);
        await new Promise((r) => setTimeout(r, delayMs));
        await restoreFrontState(cfg);
        return;
      }
      case 'config':        return configCmd(argv.slice(1));
      default:
        console.error(
          `cc-yeelight v${readPackageVersion()}\n\n` +
            'Usage: cc-yeelight <command>\n\n' +
            'Setup:\n' +
            '  init                Create config at ~/.config/cc-yeelight/config.json\n' +
            '  discover            SSDP scan for Yeelight devices on the LAN\n' +
            '  install-hooks       Wire into ~/.claude/settings.json\n' +
            '  uninstall-hooks     Remove cc-yeelight entries from ~/.claude/settings.json\n\n' +
            'Configuration:\n' +
            '  config list                       Print full config\n' +
            '  config get <dotted.key>           Print a single value\n' +
            '  config set <dotted.key> <value>   Update a value (hex colors accepted)\n' +
            '  config unset <dotted.key>         Remove a value\n' +
            '  config path                       Print the config file path\n\n' +
            'Diagnostics:\n' +
            '  state               Print front + bg state of the bar\n' +
            '  focus               Print terminal-focus detection result\n' +
            '  test                Cycle BG colors + soft pulse, then restore\n\n' +
            'Hook commands (also invokable manually):\n' +
            '  notify              Notification event (Claude needs your input)\n' +
            '  stop-event          Stop event (Claude finished a turn)\n' +
            '  working             UserPromptSubmit event (you replied)\n' +
            '  session-start       SessionStart event (snapshot BG state)\n' +
            '  session-end         SessionEnd event (restore BG + front)\n' +
            '  cancel              Manual: stop everything, restore both channels',
        );
        process.exit(0);
    }
  } catch (err) {
    console.error('cc-yeelight error:', err.message);
    process.exit(0);
  }
}

main();
