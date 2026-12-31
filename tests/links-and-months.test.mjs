// 零依赖，用无头 Chrome + CDP。运行：node --test tests/links-and-months.test.mjs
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


test('出处链接保留网址路径、参数和锚点中的半角逗号', async () => {
  const urls = [
    'https://en.wikipedia.org/wiki/Paris,_Texas',
    'https://example.com/maps/31.2304,121.4737',
    'https://example.com/search?ids=1,2,3&lang=zh#a,b',
    'http://example.com/a,,b',
    'https://example.com/Cloud_(a,b)',
  ];
  await open('#/map', ind({ meta: { name: '出处行业' }, layers: [{ id: 'a', nodes: urls.map((src) => ({ t: '要点', d: '内容', src })) }] }));
  const got = await evaluate(() => [...document.querySelectorAll('.node .srcline')].map((e) => ({
    links: [...e.querySelectorAll('a')].map((a) => ({ href: a.getAttribute('href'), label: a.textContent })),
    text: e.textContent,
  })));
  assert.equal(got.length, urls.length);
  got.forEach((g, i) => {
    assert.deepEqual(g.links.map((a) => a.href), [urls[i]]);
    assert.equal(g.text, '出处：' + g.links[0].label);
    assert.ok(urls[i].replace(/^https?:\/\//, '').startsWith(g.links[0].label.replace(/…$/, '')));
  });
});

test('网址内部含逗号时，句末逗号和分隔两个网址的逗号不进入链接', async () => {
  const cases = [
    ['https://example.com/a,b,', ['https://example.com/a,b']],
    ['https://example.com/a,b,, 下文', ['https://example.com/a,b']],
    ['(https://example.com/Cloud_(a,b),)', ['https://example.com/Cloud_(a,b)']],
    ['（见 https://zh.wikipedia.org/wiki/云（计算）,测试/条目,）', ['https://zh.wikipedia.org/wiki/云（计算）,测试/条目']],
    ['https://example.com/a,b,https://example.com/c,d', ['https://example.com/a,b', 'https://example.com/c,d']],
    ['https://example.com/a,b,,http://example.com/c', ['https://example.com/a,b', 'http://example.com/c']],
    ['https://example.com/a,b, https://example.com/c', ['https://example.com/a,b', 'https://example.com/c']],
    ['https://example.com/a,b,<b>', ['https://example.com/a,b']],
    ['https://example.com/a,b?x="><img src=x onerror="window.__xss=1">', ['https://example.com/a,b?x=']],
  ];
  await open('#/map', ind({ meta: { name: '出处行业' }, layers: [{ id: 'a', nodes: cases.map((c) => ({ t: '要点', d: '内容', src: c[0] })) }] }));
  const got = await evaluate(() => [...document.querySelectorAll('.node .srcline')].map((e) =>
    [...e.querySelectorAll('a')].map((a) => a.getAttribute('href'))));
  assert.deepEqual(got, cases.map((c) => c[1]));
  assert.equal(await evaluate(() => document.querySelectorAll('#stage img, #stage .node b b').length), 0);
  assert.deepEqual(await handlers(), []);
});

async function checkNews(snapshot, cases) {
  await open('#/news', ind({
    meta: { name: '动态行业', snapshot },
    news: cases.map((c, i) => ({ date: c[0], title: '动态' + i, body: '内容' })),
  }));
  const got = await evaluate(() => {
    const result = {};
    document.querySelectorAll('.ev').forEach((e) => {
      result[e.querySelector('h3').textContent] = [e.querySelector('.dt').textContent, e.classList.contains('new')];
    });
    return result;
  });
  cases.forEach((c, i) => {
    assert.deepEqual(got['动态' + i], [c[0], c[1]], '快照 ' + snapshot + '，动态 ' + c[0]);
  });
  assert.equal(Object.keys(got).length, cases.length);
}

test('只写到月份的动态与最近 90 天有交集时标红点', async () => {
  // 2026-12-29 往前 90 天是 2026-09-30
  await checkNews('2026-12-29', [
    ['2026-09', true],
    ['2026-09-30', true],
    ['2026-09-29', false],
    ['2026-09-01', false],
    ['2026-08', false],
    ['2026-10', true],
    ['2026-12', true],
  ]);
  // 2026-12-30 往前 90 天是 2026-10-01，整个九月都在范围外
  await checkNews('2026-12-30', [
    ['2026-09', false],
    ['2026-10', true],
    ['', false],
    ['未知', false],
    ['2026-13', false],
    ['2026-00', false],
  ]);
});

test('按月判断最近 90 天时正确处理闰年二月和跨年', async () => {
  // 2024-05-29 往前 90 天是闰日 2024-02-29
  await checkNews('2024-05-29', [['2024-02', true], ['2024-02-29', true], ['2024-02-28', false]]);
  await checkNews('2024-05-30', [['2024-02', false]]);
  // 2025-05-29 往前 90 天是 2025-02-28
  await checkNews('2025-05-29', [['2025-02', true]]);
  await checkNews('2025-05-30', [['2025-02', false]]);
  // 2027-03-31 往前 90 天是 2026-12-31
  await checkNews('2027-03-31', [['2026-12', true], ['2027-01', true], ['2026-11', false]]);
  await checkNews('2027-04-01', [['2026-12', false]]);
});

async function renderedSources(sources) {
  await open('#/map', ind({ meta: { name: '出处行业' }, layers: [{ id: 'a', nodes: sources.map((src) => ({ t: '要点', d: '内容', src })) }] }));
  return evaluate(() => [...document.querySelectorAll('.node .srcline')].map((e) => ({
    links: [...e.querySelectorAll('a')].map((a) => a.getAttribute('href')),
    text: e.textContent,
  })));
}

test('出处链接保留网址路径、参数和锚点中的半角分号', async () => {
  const urls = [
    'https://example.com/app;jsessionid=abc/page',
    'https://example.com/search?a=1;b=2&c=3',
    'https://example.com/doc#part;two',
    'https://example.com/Cloud_(a;b,c)',
    'https://example.com/search?q=北京;上海&lang=zh',
  ];
  const got = await renderedSources(urls);
  assert.deepEqual(got.map((g) => g.links), urls.map((u) => [u]));
  got.forEach((g) => assert.equal(g.text, '出处：' + g.links[0].replace(/^https?:\/\//, '')));
});

test('保留网址内分号的同时拆开多条出处', async () => {
  const cases = [
    ['https://example.com/a;b; https://example.com/c;d', ['https://example.com/a;b', 'https://example.com/c;d'], '出处：example.com/a;b；example.com/c;d'],
    ['https://example.com/a;b;https://example.com/c', ['https://example.com/a;b', 'https://example.com/c'], '出处：example.com/a;b；example.com/c'],
    ['https://example.com/a;b；https://example.com/c', ['https://example.com/a;b', 'https://example.com/c'], '出处：example.com/a;b；example.com/c'],
    ['来源一;https://example.com/a;b;第二份 https://example.com/c', ['https://example.com/a;b', 'https://example.com/c'], '出处：来源一；example.com/a;b；第二份 example.com/c'],
    ['https://example.com/a;b;;', ['https://example.com/a;b'], '出处：example.com/a;b'],
    ['(https://example.com/a;b);第三份', ['https://example.com/a;b'], '出处：(example.com/a;b)；第三份'],
    ['(https://example.com/a;b;)', ['https://example.com/a;b'], '出处：(example.com/a;b；)'],
  ];
  const got = await renderedSources(cases.map((c) => c[0]));
  assert.deepEqual(got, cases.map((c) => ({ links: c[1], text: c[2] })));
});

test('网址后的半角逗号接正文时，正文不进入链接', async () => {
  const cases = [
    ['https://example.com/a,正文', ['https://example.com/a'], '出处：example.com/a,正文'],
    ['https://example.com/a,b?x=1,2,,参见下文', ['https://example.com/a,b?x=1,2'], '出处：example.com/a,b?x=1,2,,参见下文'],
    ['https://example.com/a#b,详见 https://example.com/c', ['https://example.com/a#b', 'https://example.com/c'], '出处：example.com/a#b,详见 example.com/c'],
    ['https://example.com/a,《报告》', ['https://example.com/a'], '出处：example.com/a,《报告》'],
    ['https://example.com/a,続き', ['https://example.com/a'], '出处：example.com/a,続き'],
    ['https://example.com/a,(https://example.com/b)', ['https://example.com/a', 'https://example.com/b'], '出处：example.com/a,(example.com/b)'],
    ['https://example.com/a,www.example.org/b', ['https://example.com/a'], '出处：example.com/a,www.example.org/b'],
  ];
  const got = await renderedSources(cases.map((c) => c[0]));
  assert.deepEqual(got, cases.map((c) => ({ links: c[1], text: c[2] })));
});

test('逗号分隔正文时仍保留网址内部逗号和原有分隔方式', async () => {
  const cases = [
    ['https://zh.wikipedia.org/wiki/北京,上海/详情', ['https://zh.wikipedia.org/wiki/北京,上海/详情']],
    ['https://example.com/search?q=a,中文&lang=zh#b,c', ['https://example.com/search?q=a,中文&lang=zh#b,c']],
    ['https://example.com/a,中文#section', ['https://example.com/a,中文#section']],
    ['https://example.com/a,中文?x=1', ['https://example.com/a,中文?x=1']],
    ['https://example.com/a,,b,,', ['https://example.com/a,,b']],
    ['https://example.com/a,b, 正文', ['https://example.com/a,b']],
    ['https://example.com/a,b,http://example.com/c,d', ['https://example.com/a,b', 'http://example.com/c,d']],
  ];
  const got = await renderedSources(cases.map((c) => c[0]));
  assert.deepEqual(got.map((g) => g.links), cases.map((c) => c[1]));
});

test('不存在的动态日期不参与时间排序，也不标为近期', async () => {
  const dates = ['2026-02-31', '2026-01-01', '2026-13-01', '2026-03-01', '2026-02-29', '2026-02', '2026-02-00', '2026-03'];
  await open('#/news', ind({
    meta: { name: '动态行业', snapshot: '2026-03-05' },
    news: dates.map((date, i) => ({ date, title: '动态' + i, body: '内容' })),
  }));
  const got = await evaluate(() => [...document.querySelectorAll('.ev')].map((e) => [
    e.querySelector('.dt').textContent, e.classList.contains('new'),
  ]));
  assert.deepEqual(got, [
    ['2026-03-01', true], ['2026-03', true], ['2026-02', true], ['2026-01-01', true],
    ['2026-02-31', false], ['2026-13-01', false], ['2026-02-29', false], ['2026-02-00', false],
  ]);
  await checkNews('2025-03-05', [
    ['2025-02-29', false], ['2025-02-28', true], ['2025-02', true],
  ]);
  await checkNews('2024-03-05', [
    ['2024-02-29', true], ['2024-02', true], ['2024-02-30', false],
  ]);
});

test('不存在的快照日期不会把动态标为近期', async () => {
  await checkNews('2026-02-31', [['2026-02-28', false], ['2026-02', false]]);
  await checkNews('2025-02-29', [['2025-02-28', false], ['2025-02', false]]);
  await checkNews('2026-13-01', [['2026-12-01', false], ['2026-12', false]]);
  await checkNews('2024-02-29', [['2024-02-29', true], ['2024-02', true], ['2023-11', false]]);
});

test('本文件覆盖的页面没有未捕获异常和 console error', () => {
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(consoleErrors, []);
});
