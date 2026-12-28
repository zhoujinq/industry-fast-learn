
// 边界回归：自定义 data.js 缺字段、空数组、属性注入、搜索高亮、损坏的 localStorage、窄屏和键盘焦点。
// 零依赖，用无头 Chrome + CDP。运行：node --test tests/hardening.test.mjs
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function findChrome() {
  const cands = [process.env.CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser'].filter(Boolean);
  return cands.find((p) => fs.existsSync(p));
}

let dataOverride = null;
const server = http.createServer((req, res) => {
  const urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (urlPath === '/data.js' && dataOverride != null) {
    res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
    res.end(dataOverride);
    return;
  }
  const file = path.join(ROOT, urlPath === '/' ? 'index.html' : urlPath);
  if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404); res.end('not found'); return;
  }
  const type = file.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'text/html; charset=utf-8';
  res.writeHead(200, { 'content-type': type });
  fs.createReadStream(file).pipe(res);
});

let chrome, profile, ws, sid, msgId = 0;
const pending = new Map();
const pageErrors = [];
const consoleErrors = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function send(method, params = {}) {
  const id = ++msgId;
  ws.send(JSON.stringify({ id, method, params, sessionId: sid }));
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error('CDP 超时 ' + method)); } }, 20000);
  });
}
function sendRoot(method, params = {}) {
  const id = ++msgId;
  ws.send(JSON.stringify({ id, method, params }));
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error('CDP 超时 ' + method)); } }, 20000);
  });
}

async function evaluate(fn, ...args) {
  const expr = '(' + fn.toString() + ')(' + args.map((a) => JSON.stringify(a)).join(',') + ')';
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result.value;
}

async function waitFor(fn, what, timeout = 8000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    try { if (await evaluate(fn)) return; } catch { /* 导航中 */ }
    await sleep(80);
  }
  throw new Error('等待超时：' + what);
}

let BASE = '';
async function open(hash = '', data = null) {
  dataOverride = data;
  await send('Page.navigate', { url: 'about:blank' });
  await sleep(40);
  await send('Page.navigate', { url: BASE + hash });
  await waitFor(() => document.readyState === 'complete' && !!document.querySelector('#stage') && document.querySelector('#stage').children.length > 0, '页面加载 ' + hash);
  await sleep(80);
}

async function startIndustry(name) {
  await evaluate((n) => {
    const q = document.querySelector('#q');
    q.value = n;
    document.querySelector('#go').click();
  }, name);
  await sleep(120);
}

const handlers = () => evaluate(() => {
  const out = [];
  document.querySelectorAll('*').forEach((el) => {
    for (const a of el.attributes) if (/^on/i.test(a.name)) out.push(el.tagName + ' ' + a.name);
  });
  return out;
});

before(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  BASE = 'http://127.0.0.1:' + server.address().port + '/';
  const CHROME = findChrome();
  if (!CHROME) throw new Error('找不到 Chrome');
  profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ifl-hard-'));
  chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run', '--disable-extensions', '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank'], { stdio: 'ignore' });
  let wsurl;
  for (let i = 0; i < 80; i++) {
    try {
      const port = fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0];
      wsurl = (await (await fetch('http://127.0.0.1:' + port + '/json/version')).json()).webSocketDebuggerUrl;
      break;
    } catch { await sleep(200); }
  }
  ws = new WebSocket(wsurl);
  await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id); pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message)); else p.resolve(msg.result);
      return;
    }
    if (msg.method === 'Runtime.exceptionThrown') pageErrors.push(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text);
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') consoleErrors.push(msg.params.args.map((a) => a.value ?? a.description ?? '').join(' '));
    if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') consoleErrors.push(msg.params.entry.text);
  });
  const { targetId } = await sendRoot('Target.createTarget', { url: 'about:blank' });
  sid = (await sendRoot('Target.attachToTarget', { targetId, flatten: true })).sessionId;
  for (const m of ['Page.enable', 'Runtime.enable', 'Log.enable']) await send(m);
});

after(async () => {
  try { chrome?.kill(); } catch {}
  server.close();
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
});

const MISSING = [
  'window.INDUSTRIES = [',
  '{ meta: { name: "缺字段行业", snapshot: "2026-12-01", version: "v0" } },',
  '{ meta: { name: "空数组行业", snapshot: "2026-12-01", version: "v0", about: "x" }, layers: [], terms: [], probes: [], news: [], quiz: [] },',
  '{ meta: { name: "半缺行业" }, layers: [{ id: "a", name: "A层" }], terms: [{ id: "t1", name: "词一", layer: "a" }], probes: ["t1", "nope"], news: [{ date: "2026-11", title: "动态" }], quiz: [{ q: "题?", options: ["a", "b"] }] }',
  '];'
].join('\n');

const XSS = [
  'window.INDUSTRIES = [{',
  'meta: { name: "<img src=x onerror=window.__xss=1>", snapshot: "2026-12-01", version: "v", about: "<svg onload=window.__xss=1>" },',
  'layers: [{ id: "a\\" onclick=\\"window.__xss=1", name: "<img src=x onerror=window.__xss=1>", full: "<i>f</i>", oneLine: "x", sells: "s", buyers: "b", money: "m", nodes: [{ t: "n", d: "d", src: "https://ok.example/" }] }],',
  'terms: [{ id: "t\\" onmouseover=\\"window.__xss=1", name: "<img src=x onerror=window.__xss=1>Token", en: "Token", layer: "a\\" onclick=\\"window.__xss=1", tier: 0, l1: "一句话 Token", l2: "案例", l3: "边界" }],',
  'probes: ["t\\" onmouseover=\\"window.__xss=1"],',
  'news: [{ date: "2026-11-20", layer: "a\\" onclick=\\"window.__xss=1", title: "<img src=x onerror=window.__xss=1>", body: "body" }],',
  'quiz: [{ q: "<img src=x onerror=window.__xss=1>?", options: ["<b>A</b>", "B", "C", "D"], answer: 0, why: "why" }]',
  '}];'
].join('\n');

test('缺字段和空数组的自定义行业不会把页面打崩', async () => {
  await open('', MISSING);
  assert.equal(await evaluate(() => document.querySelector('#stage h1')?.textContent), '几小时摸清一个陌生行业');
  await startIndustry('缺字段行业');
  assert.equal(await evaluate(() => document.querySelector('#stage h1')?.textContent), '先摸个底');
  await evaluate(() => { document.querySelector('#back').click(); });
  await sleep(80);
  await startIndustry('空数组行业');
  assert.equal(await evaluate(() => document.querySelector('#stage h1')?.textContent), '先摸个底');
  const steps = await evaluate(() => {
    const ok = document.querySelector('#ok');
    if (ok) { ok.disabled = false; ok.click(); }
    const seen = [];
    for (const k of ['map', 'terms', 'news', 'quiz']) {
      const b = document.querySelector('#steps [data-go="' + k + '"]');
      if (b) { b.disabled = false; b.click(); }
      seen.push(k + ':' + (document.querySelector('.empty')?.textContent || document.querySelector('#stage h1')?.textContent || ''));
    }
    return seen;
  });
  assert.match(steps[0], /还没有分层/);
  assert.match(steps[2], /还没有半年动态/);
  assert.match(steps[3], /还没有自检题/);
});

test('半缺字段的行业能走完地图、关键词、动态和自检', async () => {
  await open('', MISSING);
  await startIndustry('半缺行业');
  assert.equal(await evaluate(() => document.querySelector('#stage h1')?.textContent), '先摸个底');
  const seen = await evaluate(() => {
    document.querySelectorAll('.seg input[value="2"]').forEach((i) => i.click());
    const ok = document.querySelector('#ok');
    if (ok) ok.click();
    const out = [];
    for (const k of ['map', 'terms', 'news', 'quiz']) {
      const b = document.querySelector('#steps [data-go="' + k + '"]');
      if (b) b.click();
      out.push((document.querySelector('#stage h1')?.textContent || '') + '/' + document.querySelector('#stage').children.length);
    }
    return out;
  });
  assert.equal(seen[0].startsWith('行业地图/'), true, seen.join(' | '));
  assert.equal(seen[1].startsWith('关键词/'), true, seen.join(' | '));
  assert.equal(seen[2].startsWith('半年动态/'), true, seen.join(' | '));
  assert.equal(seen[3].startsWith('自检/'), true, seen.join(' | '));
});

test('深链遇到缺 layers 的第一个行业时停在可用页面', async () => {
  await open('#/map', MISSING);
  const h1 = await evaluate(() => document.querySelector('#stage h1')?.textContent);
  assert.ok(h1 === '行业地图' || h1 === '几小时摸清一个陌生行业', h1);
  assert.ok(await evaluate(() => document.querySelector('#stage').children.length > 0));
});

test('INDUSTRIES 不是数组，或条目没有行业名时，首页仍能打开', async () => {
  await open('', 'window.INDUSTRIES = "not array";');
  assert.equal(await evaluate(() => document.querySelector('#stage h1')?.textContent), '几小时摸清一个陌生行业');
  assert.match(await evaluate(() => document.querySelector('.hintline')?.textContent || ''), /还没有内置行业/);
  await open('', 'window.INDUSTRIES = [null, 3, { layers: [] }, { meta: { name: "正常" }, layers: [], terms: [], probes: [], news: [], quiz: [] }];');
  assert.match(await evaluate(() => document.querySelector('.hintline')?.textContent || ''), /正常/);
  assert.doesNotMatch(await evaluate(() => document.querySelector('.hintline')?.textContent || ''), /null/);
});

test('自定义内容里的标签和属性引号不会变成可执行脚本', async () => {
  await open('#/map', XSS);
  await evaluate(() => { window.__xss = 0; document.querySelector('.band')?.click(); });
  await sleep(80);
  assert.deepEqual(await handlers(), []);
  assert.equal(await evaluate(() => window.__xss || 0), 0);
  assert.equal(await evaluate(() => document.querySelectorAll('#stage img, #stage svg, #stage script').length), 0);
  assert.equal(await evaluate(() => document.querySelector('.band')?.getAttribute('data-layer')), 'a" onclick="window.__xss=1');

  await open('#/terms', XSS);
  await evaluate(() => {
    const sq = document.querySelector('#sq');
    sq.value = '<img src=x onerror=window.__xss=1>';
    sq.dispatchEvent(new Event('input'));
  });
  await sleep(80);
  assert.deepEqual(await handlers(), []);
  assert.equal(await evaluate(() => document.querySelector('#sq')?.value), '<img src=x onerror=window.__xss=1>');
  assert.equal(await evaluate(() => document.querySelectorAll('#stage img').length), 0);

  await open('#/probe', XSS);
  assert.deepEqual(await handlers(), []);
  await open('#/quiz', XSS);
  assert.equal(await evaluate(() => document.querySelectorAll('#stage img').length), 0);
  assert.match(await evaluate(() => document.querySelector('#stage').textContent), /<b>A<\/b>/);
});

test('搜索命中会高亮，高亮内容先转义', async () => {
  await open('#/terms');
  await evaluate(() => {
    const sq = document.querySelector('#sq');
    sq.value = 'Token';
    sq.dispatchEvent(new Event('input'));
  });
  await sleep(80);
  const marks = await evaluate(() => [...document.querySelectorAll('mark')].map((m) => m.textContent));
  assert.ok(marks.length > 0, '搜索 Token 应出现高亮');
  assert.ok(marks.every((t) => t.toLowerCase() === 'token'), marks.join('|'));

  await open('#/terms', XSS);
  await evaluate(() => {
    const sq = document.querySelector('#sq');
    sq.value = '<img';
    sq.dispatchEvent(new Event('input'));
  });
  await sleep(80);
  assert.equal(await evaluate(() => document.querySelectorAll('mark img').length), 0);
  assert.ok(await evaluate(() => [...document.querySelectorAll('mark')].some((m) => m.textContent === '<img')));
});

test('损坏的 localStorage 不影响打开页面', async () => {
  await open();
  await evaluate(() => {
    localStorage.setItem('industry-fast-learn', '{bad');
    localStorage.setItem('state', 'undefined');
  });
  await send('Page.reload');
  await waitFor(() => document.querySelector('#stage h1')?.textContent === '几小时摸清一个陌生行业', '刷新后首页');
  assert.equal(await evaluate(() => document.querySelector('#stage h1')?.textContent), '几小时摸清一个陌生行业');
});

test('1440×900 与 390×844 没有横向溢出', async () => {
  for (const [w, h] of [[1440, 900], [390, 844]]) {
    await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: w < 500 });
    for (const hash of ['', '#/probe', '#/map', '#/terms', '#/news', '#/quiz']) {
      await open(hash);
      const box = await evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
      assert.ok(box.sw <= box.cw + 1, w + 'x' + h + ' ' + (hash || 'home') + ' scrollWidth ' + box.sw + ' > ' + box.cw);
    }
  }
  await send('Emulation.clearDeviceMetricsOverride');
});

test('键盘焦点看得见，摸底前的步骤按钮不进入 Tab 顺序', async () => {
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await open();
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
  await sleep(60);
  const home = await evaluate(() => {
    const el = document.activeElement;
    const cs = getComputedStyle(el);
    return { id: el.id, style: cs.outlineStyle, width: cs.outlineWidth, visible: el.matches(':focus-visible') };
  });
  assert.equal(home.id, 'q');
  assert.equal(home.visible, true);
  assert.notEqual(home.style, 'none');

  await open('#/probe');
  const disabledSteps = await evaluate(() => [...document.querySelectorAll('#steps button')].every((b) => b.disabled));
  assert.equal(disabledSteps, true);
  let radio = null;
  for (let i = 0; i < 8; i++) {
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
    await sleep(40);
    radio = await evaluate(() => {
      const el = document.activeElement;
      if (!el || el.type !== 'radio') return null;
      const span = el.nextElementSibling;
      const cs = span ? getComputedStyle(span) : null;
      return { outline: cs?.outlineStyle, width: cs?.outlineWidth, visible: el.matches(':focus-visible') };
    });
    if (radio) break;
  }
  assert.ok(radio, 'Tab 应能到达摸底单选项');
  assert.equal(radio.visible, true);
  assert.notEqual(radio.outline, 'none');
  await send('Emulation.clearDeviceMetricsOverride');
});

test('本文件覆盖的页面没有未捕获异常和 console error', () => {
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(consoleErrors, []);
});
