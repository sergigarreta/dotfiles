#!/usr/bin/env node
// mac-bridge: MCP server (streamable HTTP, JSON responses) that lets a Roverspace
// Claude session drive this Mac's iOS simulator and Android emulator.
// Only the tools below exist; nothing else can be run through it.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';

const PORT = Number(process.env.MB_PORT || 8765);
const HOME = os.homedir();
const STATE = path.join(HOME, '.mac-bridge');
const TOKEN = fs.readFileSync(path.join(STATE, 'token'), 'utf8').trim();
const IOS_UDID = process.env.MB_IOS_UDID || '384B1CDE-EC30-47A8-9517-B158C39ECC35';
const IOS_BUNDLE = 'com.rover.Rover-com';
const ANDROID_PKG = 'com.rover.android';
const METRO_LOCAL = 'http://127.0.0.1:8081/status';
fs.mkdirSync(STATE, { recursive: true });

const audit = (line) => fs.appendFileSync(path.join(STATE, 'audit.log'), `${new Date().toISOString()} ${line}\n`);
const strip = (s) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r/g, '\n');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function run(cmd, args, { timeout = 60000, input } = {}) {
  return new Promise((resolve) => {
    const p = execFile(cmd, args, { timeout, maxBuffer: 64 * 1024 * 1024, encoding: 'buffer' }, (err, stdout, stderr) => {
      resolve({ code: err ? (err.code ?? 1) : 0, out: stdout, err: stderr.toString(), text: stdout.toString() });
    });
    if (input !== undefined) { p.stdin.end(input); } else { p.stdin.end(); }
  });
}

// rover-cli can leave children holding stdout open, so write to a file and wait for exit only.
function runToFile(cmd, args, timeout) {
  return new Promise((resolve) => {
    const logPath = path.join(STATE, `run-${Date.now()}.log`);
    const fd = fs.openSync(logPath, 'w');
    const p = spawn(cmd, args, { stdio: ['ignore', fd, fd], cwd: path.join(HOME, 'projects/web') });
    const t = setTimeout(() => p.kill('SIGTERM'), timeout);
    p.on('exit', (code) => { clearTimeout(t); fs.closeSync(fd); resolve({ code, log: strip(fs.readFileSync(logPath, 'utf8')) }); });
  });
}

async function metroStatus(url = METRO_LOCAL) {
  const r = await run('curl', ['-s', '-m', '4', url]);
  return r.text.includes('packager-status:running') ? 'running' : 'unreachable';
}

let lock = Promise.resolve();
const serial = (fn) => { const next = lock.then(fn, fn); lock = next.catch(() => {}); return next; };

const text = (t) => ({ content: [{ type: 'text', text: t }] });
const fail = (t) => ({ content: [{ type: 'text', text: t }], isError: true });
const iosUnsupported = fail('iOS input is not supported yet: no idb/axe on the Mac. Use open_url for navigation, or ask the user.');

async function screenshot(platform) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-'));
  const png = path.join(tmp, 's.png'); const jpg = path.join(tmp, 's.jpg');
  let tapSpace;
  if (platform === 'android') {
    const r = await run('adb', ['exec-out', 'screencap', '-p']);
    fs.writeFileSync(png, r.out); tapSpace = { units: 'px', w: 1080, h: 2400 };
  } else {
    await run('xcrun', ['simctl', 'io', IOS_UDID, 'screenshot', png]); tapSpace = { units: 'pt', w: 402, h: 874 };
  }
  await run('sips', ['-Z', '1280', '-s', 'format', 'jpeg', '-s', 'formatOptions', '70', png, '--out', jpg]);
  const dims = (await run('sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', jpg])).text.match(/\d+/g).slice(-2).map(Number);
  const data = fs.readFileSync(jpg).toString('base64');
  fs.rmSync(tmp, { recursive: true, force: true });
  const meta = { ts_utc: new Date().toISOString(), platform, image: { w: dims[0], h: dims[1] }, tap_space: tapSpace,
    to_tap: `x_tap = x_img * ${(tapSpace.w / dims[0]).toFixed(4)}, y_tap = y_img * ${(tapSpace.h / dims[1]).toFixed(4)}` };
  return [{ type: 'image', data, mimeType: 'image/jpeg' }, { type: 'text', text: JSON.stringify(meta) }];
}

async function waitReady(platform, seconds) {
  const start = Date.now();
  while (Date.now() - start < seconds * 1000) {
    await sleep(platform === 'android' ? 2000 : 4000);
    const r = platform === 'android'
      ? await run('adb', ['logcat', '-d', '-s', 'ReactNativeJS:V'])
      : await run('xcrun', ['simctl', 'spawn', IOS_UDID, 'log', 'show', '--last', '1m', '--style', 'compact', '--predicate', 'subsystem == "com.facebook.react.log"'], { timeout: 20000 });
    if (/Running "/.test(r.text)) return { ready: true, seconds: Math.round((Date.now() - start) / 1000) };
  }
  return { ready: false, seconds };
}

const P = { type: 'string', enum: ['android', 'ios'] };
const TOOLS = [
  { name: 'status', description: 'Devices, installed Rover app builds, and Metro reachability on the Mac.', inputSchema: { type: 'object', properties: {} } },
  { name: 'set_metro', description: 'Point the app at a Metro server. host: a Roverspace URL like http://dev.<ws>.<owner>.coder:8081, or "clear" for Metro on the Mac. Checks Metro answers and reports the host the app will actually use. Relaunch afterwards.', inputSchema: { type: 'object', properties: { platform: P, host: { type: 'string' } }, required: ['platform', 'host'] } },
  { name: 'set_api_host', description: 'Point the app at an API: "local", "staging" or a URL (rover-cli mobile change-api-host).', inputSchema: { type: 'object', properties: { platform: P, host: { type: 'string' } }, required: ['platform', 'host'] } },
  { name: 'relaunch', description: 'Restart the app, wait until React Native logs Running "<app>" (up to wait_s), then return a screenshot.', inputSchema: { type: 'object', properties: { platform: P, wait_s: { type: 'number', default: 60 }, screenshot: { type: 'boolean', default: true } }, required: ['platform'] } },
  { name: 'screenshot', description: 'Screenshot of the device, as an image plus tap-coordinate metadata.', inputSchema: { type: 'object', properties: { platform: P }, required: ['platform'] } },
  { name: 'tap', description: 'Tap at device coordinates (Android px of 1080x2400). Use the to_tap formula from screenshot metadata.', inputSchema: { type: 'object', properties: { platform: P, x: { type: 'number' }, y: { type: 'number' } }, required: ['platform', 'x', 'y'] } },
  { name: 'swipe', description: 'Swipe between two device coordinates.', inputSchema: { type: 'object', properties: { platform: P, x1: { type: 'number' }, y1: { type: 'number' }, x2: { type: 'number' }, y2: { type: 'number' }, ms: { type: 'number', default: 300 } }, required: ['platform', 'x1', 'y1', 'x2', 'y2'] } },
  { name: 'type_text', description: 'Type text into the focused field.', inputSchema: { type: 'object', properties: { platform: P, text: { type: 'string' } }, required: ['platform', 'text'] } },
  { name: 'key', description: 'Press back, home or enter (Android).', inputSchema: { type: 'object', properties: { platform: P, key: { type: 'string', enum: ['back', 'home', 'enter'] } }, required: ['platform', 'key'] } },
  { name: 'open_url', description: 'Open a rover:// deeplink or http(s) URL in the app.', inputSchema: { type: 'object', properties: { platform: P, url: { type: 'string' } }, required: ['platform', 'url'] } },
  { name: 'logs', description: 'Recent native/JS logs from the device. JS console also streams to your Metro log.', inputSchema: { type: 'object', properties: { platform: P, lines: { type: 'number', default: 100 }, grep: { type: 'string' } }, required: ['platform'] } },
  { name: 'fetch', description: 'Download and install the latest CI debug build from S3 (or a commit). Slow (~1-5 min). Only call it when errors show the native build is outdated.', inputSchema: { type: 'object', properties: { platform: P, commit: { type: 'string' } }, required: ['platform'] } },
];

const handlers = {
  async status() {
    const s = { metro_on_mac_8081: await metroStatus() };
    const pk = (await run('adb', ['shell', 'dumpsys', 'package', ANDROID_PKG])).text;
    s.android = { devices: (await run('adb', ['devices'])).text.split('\n').slice(1).filter(Boolean),
      version: pk.match(/versionName=(\S+)/)?.[1], debuggable: /flags=\[[^\]]*DEBUGGABLE/.test(pk) };
    const ai = (await run('xcrun', ['simctl', 'appinfo', IOS_UDID, IOS_BUNDLE])).text;
    s.ios = { udid: IOS_UDID, booted: (await run('xcrun', ['simctl', 'list', 'devices', 'booted'])).text.includes(IOS_UDID),
      version: ai.match(/CFBundleShortVersionString = "?([^";]+)/)?.[1] };
    try { s.installed_builds = JSON.parse(fs.readFileSync(path.join(STATE, 'installed-builds.json'), 'utf8')); } catch {}
    return text(JSON.stringify(s, null, 1));
  },
  async set_metro({ platform, host }) {
    if (host !== 'clear' && !/^https?:\/\/[\w.-]+(:\d+)?\/?$/.test(host)) return fail('host must be http(s)://name[:port] or "clear"');
    if (platform === 'android') {
      const pk = (await run('adb', ['shell', 'dumpsys', 'package', ANDROID_PKG])).text;
      if (!/flags=\[[^\]]*DEBUGGABLE/.test(pk)) return fail('Installed Android app is not a debug build, so it ignores Metro. Call fetch first.');
    }
    const r = await runToFile('rover-cli', ['mobile', 'change-metro-host', platform, host], 90000);
    if (platform === 'android') await run('adb', ['reverse', 'tcp:8081', 'tcp:8081']);
    const used = r.log.match(/Metro host changed to (\S+)/)?.[1] || (host === 'clear' ? 'default (localhost:8081)' : '?');
    const metro = await metroStatus();
    const msg = `exit=${r.code} requested=${host} app_will_use=${used} metro_via_mac_8081=${metro}`;
    return metro === 'running' && r.code === 0 ? text(msg + '. Relaunch to apply.') : fail(msg + '. Metro is not answering through the Mac; start Metro or check the forward.\n' + r.log.slice(-800));
  },
  async set_api_host({ platform, host }) {
    if (!/^(local|staging|https?:\/\/[\w.:-]+\/?)$/.test(host)) return fail('host must be local, staging or a URL');
    const r = await runToFile('rover-cli', ['mobile', 'change-api-host', platform, host], 60000);
    return text(`exit=${r.code}\n${r.log.slice(-600)}`);
  },
  async relaunch({ platform, wait_s = 60, screenshot: shot = true }) {
    if (platform === 'android') {
      await run('adb', ['reverse', 'tcp:8081', 'tcp:8081']); await run('adb', ['logcat', '-c']);
      await run('adb', ['shell', 'am', 'force-stop', ANDROID_PKG]);
      await run('adb', ['shell', 'monkey', '-p', ANDROID_PKG, '-c', 'android.intent.category.LAUNCHER', '1']);
    } else {
      await run('xcrun', ['simctl', 'terminate', IOS_UDID, IOS_BUNDLE]);
      const l = await run('xcrun', ['simctl', 'launch', IOS_UDID, IOS_BUNDLE]);
      if (l.code) return fail('launch failed: ' + l.err);
    }
    const w = await waitReady(platform, Math.min(wait_s, 180));
    if (!shot) return text(`relaunched ${platform}; react_native_running=${w.ready} after ${w.seconds}s`);
    // "Running" is logged before the first frame; poll until the screen is no longer blank/splash
    // (a blank or "Loading from…" JPEG is ~18 KB, a drawn screen is 90 KB+).
    let img, drawnAfter = 0;
    for (const t0 = Date.now(); ; ) {
      img = await screenshot(platform);
      drawnAfter = Math.round((Date.now() - t0) / 1000);
      if (img[0].data.length > 55000 || Date.now() - t0 > 25000) break;
      await sleep(1500);
    }
    const drawn = img[0].data.length > 55000;
    const head = { type: 'text', text: `relaunched ${platform}; react_native_running=${w.ready} after ${w.seconds}s; screen_drawn=${drawn} after +${drawnAfter}s` };
    return { content: [head, ...img] };
  },
  async screenshot({ platform }) { return { content: await screenshot(platform) }; },
  async tap({ platform, x, y }) {
    if (platform === 'ios') return iosUnsupported;
    await run('adb', ['shell', 'input', 'tap', String(Math.round(x)), String(Math.round(y))]); return text(`tapped ${x},${y}`);
  },
  async swipe({ platform, x1, y1, x2, y2, ms = 300 }) {
    if (platform === 'ios') return iosUnsupported;
    await run('adb', ['shell', 'input', 'swipe', ...[x1, y1, x2, y2, ms].map((n) => String(Math.round(n)))]); return text('swiped');
  },
  async type_text({ platform, text: t }) {
    if (platform === 'ios') return iosUnsupported;
    const esc = t.replace(/([\\'"`$&|;<>()*?!#~ ])/g, (m) => (m === ' ' ? '%s' : '\\' + m));
    await run('adb', ['shell', 'input', 'text', esc]); return text(`typed ${t.length} chars`);
  },
  async key({ platform, key }) {
    if (platform === 'ios') return iosUnsupported;
    await run('adb', ['shell', 'input', 'keyevent', { back: '4', home: '3', enter: '66' }[key]]); return text(`key ${key}`);
  },
  async open_url({ platform, url }) {
    if (!/^(rover|https?):\/\/\S+$/.test(url)) return fail('only rover:// and http(s):// URLs');
    const r = platform === 'android'
      ? await run('adb', ['shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', url, ANDROID_PKG])
      : await run('xcrun', ['simctl', 'openurl', IOS_UDID, url]);
    return text(`exit=${r.code} ${r.err.slice(0, 300)}`);
  },
  async logs({ platform, lines = 100, grep }) {
    const n = Math.min(lines, 1000);
    const r = platform === 'android'
      ? await run('adb', ['logcat', '-d', '-t', String(n * 5), '*:W', 'ReactNativeJS:V'])
      : await run('xcrun', ['simctl', 'spawn', IOS_UDID, 'log', 'show', '--last', '3m', '--style', 'compact', '--predicate', 'process == "Rover.com"'], { timeout: 30000 });
    let out = r.text.split('\n');
    if (grep) { const re = new RegExp(grep, 'i'); out = out.filter((l) => re.test(l)); }
    return text(out.slice(-n).join('\n') || '(no lines)');
  },
  async fetch({ platform, commit }) {
    if (commit && !/^[0-9a-f]{7,40}$/.test(commit)) return fail('commit must be a hex sha');
    const args = ['mobile', 'fetch', platform, ...(commit ? ['--commit', commit] : [])];
    const r = await runToFile('rover-cli', args, 600000);
    const tail = r.log.split('\n').filter((l) => l.trim() && !l.includes('🐶')).slice(-15).join('\n');
    if (/ExpiredToken|Unable to locate credentials|SSO session|Token has expired|aws sso login/i.test(r.log)) return fail('needs_auth: AWS SSO on the Mac has expired. Ask the user to run `aws sso login --profile dev` on the Mac.\n' + tail);
    const sha = r.log.match(/\/([0-9a-f]{7})-(ios|android)-debug/)?.[1];
    if (platform === 'ios' && r.code === 0) {
      // fetch installs on its own default simulator; install on the pinned one too.
      const dir = path.join(HOME, 'Downloads', `${sha}-ios-debug-simulator`, 'Rover.com.app');
      if (sha && fs.existsSync(dir)) await run('xcrun', ['simctl', 'install', IOS_UDID, dir], { timeout: 180000 });
    }
    if (r.code === 0 && sha) {
      const f = path.join(STATE, 'installed-builds.json'); let s = {}; try { s = JSON.parse(fs.readFileSync(f, 'utf8')); } catch {}
      s[platform] = { sha, installed_utc: new Date().toISOString() }; fs.writeFileSync(f, JSON.stringify(s, null, 1));
    }
    return r.code === 0 ? text(`fetched ${platform} ${sha ?? '?'}\n${tail}`) : fail(`exit=${r.code}\n${tail}`);
  },
};

async function rpc(msg) {
  const { id, method, params = {} } = msg;
  if (id === undefined) return null; // notification
  const ok = (result) => ({ jsonrpc: '2.0', id, result });
  switch (method) {
    case 'initialize': return ok({ protocolVersion: params.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'mac-bridge', version: '0.1.0' },
      instructions: 'Drives the Mac iOS simulator and Android emulator for the Rover app. You do the analysis; screenshots come back as images. JS console logs also stream to your own Metro log.' });
    case 'ping': return ok({});
    case 'tools/list': return ok({ tools: TOOLS });
    case 'tools/call': {
      const h = handlers[params.name];
      if (!h) return { jsonrpc: '2.0', id, error: { code: -32602, message: `unknown tool ${params.name}` } };
      const args = params.arguments || {};
      if (args.platform && !['android', 'ios'].includes(args.platform)) return ok(fail('platform must be android or ios'));
      audit(`call ${params.name} ${JSON.stringify(args).slice(0, 300)}`);
      try { return ok(await serial(() => h(args))); } catch (e) { audit(`error ${params.name} ${e.message}`); return ok(fail(String(e.message))); }
    }
    default: return { jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } };
  }
}

http.createServer(async (req, res) => {
  if (!req.url.startsWith('/mcp')) { res.writeHead(404).end(); return; }
  if (req.headers.authorization !== `Bearer ${TOKEN}`) { audit(`401 ${req.socket.remoteAddress}`); res.writeHead(401).end(); return; }
  if (req.method === 'GET') { res.writeHead(405, { Allow: 'POST' }).end(); return; }
  if (req.method === 'DELETE') { res.writeHead(200).end(); return; }
  let body = ''; for await (const c of req) body += c;
  let msg; try { msg = JSON.parse(body); } catch { res.writeHead(400).end(); return; }
  const out = Array.isArray(msg) ? (await Promise.all(msg.map(rpc))).filter(Boolean) : await rpc(msg);
  if (!out || (Array.isArray(out) && !out.length)) { res.writeHead(202).end(); return; }
  const payload = JSON.stringify(out);
  res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'mac-bridge' }).end(payload);
}).listen(PORT, '127.0.0.1', () => audit(`listening 127.0.0.1:${PORT}`));
