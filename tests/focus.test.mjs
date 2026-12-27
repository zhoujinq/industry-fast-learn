
// 键盘焦点回归：用键盘激活会重绘当前页的按钮后，焦点应留在原控件上。
// 零依赖，用无头 Chrome + CDP。运行：node --test tests/focus.test.mjs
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


// 键盘激活会重绘当前页的按钮后，焦点应留在刚操作的控件上，而不是掉回页面顶部（BODY）。
async function key(k, code, vk, text) {
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code, windowsVirtualKeyCode: vk, ...(text ? { text } : {}) });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk });
  await sleep(120);
}
async function focusSel(sel, nth = 0) {
  return evaluate((s, n) => {
    const el = document.querySelectorAll(s)[n];
    if (!el) return false;
    el.focus();
    return document.activeElement === el;
  }, sel, nth);
}
const active = () => evaluate(() => {
  const el = document.activeElement;
  if (!el || el === document.body) return { body: true };
  return {
    body: false,
    tag: el.tagName,
    id: el.id || '',
    layer: el.getAttribute('data-layer'),
    lv: el.getAttribute('data-lv'),
    ly: el.getAttribute('data-ly'),
    all: el.hasAttribute('data-all'),
    fold: el.hasAttribute('data-fold'),
    q: el.getAttribute('data-q'),
    o: el.getAttribute('data-o'),
    go: el.getAttribute('data-go'),
    term: el.classList.contains('hd') ? el.parentNode.getAttribute('data-t') : null,
    text: (el.textContent || '').trim().slice(0, 20),
    visible: el.matches(':focus-visible'),
    disabled: !!el.disabled,
  };
});

test('地图页用键盘切换分层后焦点留在所选分层', async () => {
  await open('#/map');
  const n = await evaluate(() => document.querySelectorAll('[data-layer]').length);
  assert.ok(n >= 2, '至少两层');
  assert.equal(await focusSel('[data-layer]', 1), true);
  const want = await evaluate(() => document.querySelectorAll('[data-layer]')[1].getAttribute('data-layer'));
  await key('Enter', 'Enter', 13, '\r');
  const a = await active();
  assert.equal(a.body, false, '焦点不应掉回 BODY');
  assert.equal(a.layer, want);
  assert.equal(await evaluate(() => document.querySelector('[data-layer].on')?.getAttribute('data-layer')), want);
  assert.equal(a.visible, true, '键盘焦点框应仍可见');
});

test('关键词页用键盘切换档位、层筛选和展开词条后焦点留在原控件', async () => {
  await open('#/terms');
  assert.equal(await focusSel('[data-lv]', 2), true);
  await key(' ', 'Space', 32, ' ');
  let a = await active();
  assert.equal(a.body, false, '档位按钮：焦点不应掉回 BODY');
  assert.equal(a.lv, '2');

  const chips = await evaluate(() => document.querySelectorAll('[data-ly]').length);
  assert.ok(chips >= 2);
  assert.equal(await focusSel('[data-ly]', 1), true);
  const ly = await evaluate(() => document.querySelectorAll('[data-ly]')[1].getAttribute('data-ly'));
  await key('Enter', 'Enter', 13, '\r');
  a = await active();
  assert.equal(a.body, false, '层筛选：焦点不应掉回 BODY');
  assert.equal(a.ly, ly);

  assert.equal(await focusSel('[data-ly][data-all]'), true);
  await key('Enter', 'Enter', 13, '\r');
  a = await active();
  assert.equal(a.body, false, '全部筛选：焦点不应掉回 BODY');
  assert.equal(a.all, true);

  const expandable = await evaluate(() => {
    const hs = [...document.querySelectorAll('.term .hd')];
    const i = hs.findIndex((b) => !b.parentNode.classList.contains('flat'));
    return i;
  });
  assert.ok(expandable >= 0, '应有可展开词条');
  await sleep(80);
  assert.equal(await focusSel('.term .hd', expandable), true);
  const tid = await evaluate((i) => document.querySelectorAll('.term .hd')[i].parentNode.getAttribute('data-t'), expandable);
  await key('Enter', 'Enter', 13, '\r');
  a = await active();
  assert.equal(a.body, false, '词条标题：焦点不应掉回 BODY');
  assert.equal(a.term, tid);
  assert.equal(await evaluate((id) => document.querySelector('.term[data-t="' + CSS.escape(id) + '"]').classList.contains('open'), tid), true);
});

test('自检页用键盘选答案后焦点留在所选选项，交卷后焦点落到重做按钮', async () => {
  await open('#/quiz');
  // 深链 #/quiz 直接给出已交卷结果，先重做
  await evaluate(() => document.querySelector('#again')?.click());
  await sleep(100);
  assert.ok(await evaluate(() => !!document.querySelector('[data-q="0"][data-o="1"]')));
  assert.equal(await focusSel('[data-q="0"][data-o="1"]'), true);
  await key('Enter', 'Enter', 13, '\r');
  let a = await active();
  assert.equal(a.body, false, '选项：焦点不应掉回 BODY');
  assert.equal(a.q, '0');
  assert.equal(a.o, '1');

  const total = await evaluate(() => document.querySelectorAll('.q').length);
  await evaluate((t) => { for (let i = 0; i < t; i++) document.querySelector('[data-q="' + i + '"][data-o="0"]').click(); }, total);
  await sleep(80);
  assert.equal(await evaluate(() => document.querySelector('#submit').disabled), false);
  assert.equal(await focusSel('#submit'), true);
  await key('Enter', 'Enter', 13, '\r');
  a = await active();
  assert.equal(await evaluate(() => !!document.querySelector('#again')), true, '应已交卷');
  assert.equal(a.body, false, '交卷后焦点不应掉回 BODY');
  assert.equal(a.id, 'again');
});


test('摸底后折叠已熟词，用键盘展开时焦点留在展开按钮；换步骤后焦点落到顶栏当前步骤', async () => {
  await open('#/probe');
  await evaluate(() => {
    document.querySelectorAll('.probe').forEach((p) => p.querySelector('input[value="0"]').click());
    document.querySelector('#ok').click();
  });
  await sleep(120);
  await evaluate(() => document.querySelector('#steps [data-go="terms"]').click());
  await sleep(120);
  const folds = await evaluate(() => document.querySelectorAll('[data-fold]').length);
  assert.ok(folds >= 1, '应出现展开已熟词的按钮，实际 ' + folds);
  assert.equal(await focusSel('[data-fold]', 0), true);
  const label = await evaluate(() => document.querySelector('[data-fold]').textContent);
  await key('Enter', 'Enter', 13, '\r');
  let a = await active();
  assert.equal(a.body, false, '展开按钮：焦点不应掉回 BODY');
  assert.equal(a.fold, true);
  assert.notEqual(await evaluate(() => document.querySelector('[data-fold]').textContent), label);

  await evaluate(() => {
    const b = [...document.querySelectorAll('#stage [data-go]')].find((x) => x.getAttribute('data-go') === 'news');
    b.focus();
  });
  await key('Enter', 'Enter', 13, '\r');
  a = await active();
  assert.equal(await evaluate(() => document.querySelector('#stage h1')?.textContent), '半年动态');
  assert.equal(a.body, false, '下一步：焦点不应掉回 BODY');
  assert.equal(a.go, 'news');
});

test('搜索框输入后仍保持焦点和光标（守护）', async () => {
  await open('#/terms');
  await evaluate(() => { const s = document.querySelector('#sq'); s.focus(); });
  await send('Input.insertText', { text: 'a' });
  await sleep(120);
  const s = await evaluate(() => ({ id: document.activeElement.id, pos: document.querySelector('#sq').selectionStart, v: document.querySelector('#sq').value }));
  assert.equal(s.id, 'sq');
  assert.equal(s.v, 'a');
  assert.equal(s.pos, 1);
});

test('本文件覆盖的页面没有未捕获异常和 console error', () => {
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(consoleErrors, []);
});
