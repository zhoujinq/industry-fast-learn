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
  profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ifl-deep-'));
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

const ind = (o) => 'window.INDUSTRIES = [' + JSON.stringify(o) + '];';

test('深链 #/terms/<词 id> 对百分号编码的词 id（中文、空格）也能摊开', async () => {
  const data = ind({ meta: { name: '深链行业' }, layers: [{ id: 'a', name: 'A层' }], terms: [
    { id: '服务器', name: '服务器', layer: 'a', tier: 0, l1: '一句话', l2: '案例' },
    { id: 'a b', name: '带空格', layer: 'a', tier: 0, l1: '一句话', l2: '案例' },
    { id: 'server', name: 'Server', layer: 'a', tier: 0, l1: '一句话', l2: '案例' },
  ], probes: [] });
  const opened = () => evaluate(() => [...document.querySelectorAll('.term.open')].map((t) => t.dataset.t));
  await open('#/terms/server', data);
  assert.deepEqual(await opened(), ['server'], 'ASCII 词 id 深链应照常摊开');
  await open('#/terms/' + encodeURIComponent('服务器'), data);
  assert.deepEqual(await opened(), ['服务器'], '中文词 id 在地址栏会被百分号编码');
  await open('#/terms/' + encodeURIComponent('a b'), data);
  assert.deepEqual(await opened(), ['a b'], '带空格的词 id 在地址栏会被百分号编码');
  await open('#/terms/%E0%A4%A', data);
  assert.equal(await evaluate(() => document.querySelector('#stage h1')?.textContent), '关键词', '坏的百分号序列不应让页面报错');
});

test('搜索高亮在大小写转换改变长度的字符（İ）之后仍然对准', async () => {
  const data = ind({ meta: { name: '高亮行业' }, layers: [{ id: 'a', name: 'A层' }], terms: [
    { id: 't1', name: 'İstanbul', en: '', layer: 'a', tier: 0, l1: 'İstanbul city server' },
    { id: 't2', name: 'Server', en: '', layer: 'a', tier: 0, l1: 'İİİ server' },
  ], probes: [] });
  const search = async (q) => {
    await open('#/terms', data);
    await evaluate((v) => { const sq = document.querySelector('#sq'); sq.value = v; sq.dispatchEvent(new Event('input')); }, q);
    await sleep(80);
  };
  await search('stanbul');
  const first = await evaluate(() => [...document.querySelectorAll('mark')].map((m) => m.textContent));
  assert.ok(first.length >= 1, '搜 stanbul 应有高亮');
  assert.deepEqual([...new Set(first)], ['stanbul'], first.join('|'));
  assert.equal(await evaluate(() => document.querySelector('.term[data-t="t1"] .hd b')?.innerHTML), 'İ<mark>stanbul</mark>');
  await search('server');
  const marks = await evaluate(() => [...document.querySelectorAll('mark')].map((m) => m.textContent));
  assert.ok(marks.length >= 2, marks.join('|'));
  assert.ok(marks.every((t) => t.toLowerCase() === 'server'), marks.join('|'));
  assert.equal(await evaluate(() => document.querySelector('.term[data-t="t2"] .hd .one')?.innerHTML), 'İİİ <mark>server</mark>');
});

test('词 id 叫 constructor 时，摸底不会被当成已答，关键词也不会默认展开', async () => {
  const data = ind({ meta: { name: '原型行业' }, layers: [{ id: 'a', name: 'A层' }], terms: [
    { id: 'constructor', name: '构造', layer: 'a', tier: 0, l1: '一句话', l2: '案例' },
    { id: 'toString', name: '转字符串', layer: 'a', tier: 0, l1: '一句话', l2: '案例' },
  ], probes: ['constructor', 'toString'] });
  await open('#/probe', data);
  assert.deepEqual(await evaluate(() => ({ tip: document.querySelector('#ok small').textContent, disabled: document.querySelector('#ok').disabled })),
    { tip: '还差 2 个', disabled: true });
  await evaluate(() => { document.querySelectorAll('.seg input[value="0"]').forEach((i) => { if (!i.checked) i.click(); }); });
  await sleep(80);
  assert.equal(await evaluate(() => document.querySelector('#ok').disabled), false, '两个都勾完后应可定下起点');
  await open('#/terms', data);
  assert.deepEqual(await evaluate(() => [...document.querySelectorAll('.term.open')].map((t) => t.dataset.t)), []);
  await evaluate(() => { document.querySelector('.term[data-t="constructor"] .hd').click(); });
  await sleep(80);
  assert.deepEqual(await evaluate(() => [...document.querySelectorAll('.term.open')].map((t) => t.dataset.t)), ['constructor']);
  await evaluate(() => { document.querySelector('.term[data-t="constructor"] .hd').click(); });
  await sleep(80);
  assert.deepEqual(await evaluate(() => [...document.querySelectorAll('.term.open')].map((t) => t.dataset.t)), [], '再点一次应能收起');
});

test('自检答案下标无效时不显示 undefined，深链结果也不把它算作答对', async () => {
  const data = ind({ meta: { name: '答案行业' }, layers: [{ id: 'a', name: 'A层' }], terms: [], probes: [], news: [], quiz: [
    { q: '题一', options: ['甲', '乙', '丙', '丁'], answer: 7, why: '因为' },
    { q: '题二', options: ['甲', '乙', '丙', '丁'], answer: 1, why: '因为二' },
  ] });
  await open('#/quiz', data);
  const res = await evaluate(() => ({
    score: document.querySelector('.score')?.textContent,
    qn: [...document.querySelectorAll('.qn')].map((x) => x.textContent),
    text: document.querySelector('#stage').textContent,
    right: document.querySelectorAll('.opt.right').length,
  }));
  assert.doesNotMatch(res.text, /undefined/);
  assert.equal(res.score, '1 / 2 对');
  assert.deepEqual(res.qn, ['第 1 题 · 答错', '第 2 题 · 答对']);
  assert.equal(res.right, 1);
});

test('层 id 叫 all 时，点这一层的筛选只剩这一层的词', async () => {
  const data = ind({ meta: { name: '筛选行业' }, layers: [{ id: 'all', name: '全部层' }, { id: 'b', name: 'B层' }], terms: [
    { id: 't1', name: '一', layer: 'all', tier: 0, l1: 'x' },
    { id: 't2', name: '二', layer: 'b', tier: 0, l1: 'y' },
  ], probes: [] });
  await open('#/terms', data);
  const shown = () => evaluate(() => [...document.querySelectorAll('.term')].map((t) => t.dataset.t));
  await evaluate(() => { document.querySelectorAll('.chipsrow [data-ly]')[1].click(); });
  await sleep(80);
  assert.deepEqual(await shown(), ['t1']);
  await evaluate(() => { document.querySelectorAll('.chipsrow [data-ly]')[2].click(); });
  await sleep(80);
  assert.deepEqual(await shown(), ['t2']);
  await evaluate(() => { document.querySelector('.chipsrow [data-all]').click(); });
  await sleep(80);
  assert.deepEqual(await shown(), ['t1', 't2']);
});

test('自定义内容里的超长连续字符串在 390×844 不造成横向溢出', async () => {
  const L = 'SupercalifragilisticexpialidociousSupercalifragilisticexpialidociousSupercalifragilistic';
  const data = ind({ meta: { name: '长串行业', snapshot: '2026-12-01', version: 'v' },
    layers: [{ id: 'a', name: L, full: L, oneLine: L, sells: L, buyers: 'b', money: 'm', nodes: [{ t: L, d: L, src: 'https://example.com/' + L + L }] }],
    terms: [{ id: 't1', name: L, en: L, layer: 'a', tier: 0, l1: '一句话', l2: L, src: 'https://example.com/' + L }],
    probes: ['t1'],
    news: [{ date: '2026-11-20', layer: 'a', title: L, body: 'https://example.com/' + L + L, why: L, src: 'https://example.com/' + L }],
    quiz: [{ q: L, options: [L, 'b', 'c', 'd'], answer: 0, why: L }] });
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  try {
    for (const hash of ['#/probe', '#/map', '#/terms', '#/news', '#/quiz']) {
      await open(hash, data);
      if (hash === '#/terms') { await evaluate(() => { document.querySelector('[data-lv="2"]').click(); document.querySelector('.term .hd').click(); }); await sleep(60); }
      if (hash === '#/quiz') {
        await evaluate(() => { document.querySelectorAll('.opt[data-o="0"]').forEach((b) => b.click()); }); await sleep(60);
        await evaluate(() => { document.querySelector('#submit')?.click(); }); await sleep(60);
      }
      const box = await evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
      assert.ok(box.sw <= box.cw + 1, hash + ' scrollWidth ' + box.sw + ' > ' + box.cw);
    }
  } finally {
    await send('Emulation.clearDeviceMetricsOverride');
  }
});

test('本文件覆盖的页面没有未捕获异常和 console error', () => {
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(consoleErrors, []);
});
