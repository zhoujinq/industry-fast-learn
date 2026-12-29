// 零依赖，用无头 Chrome + CDP。运行：node --test tests/round73.test.mjs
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


const termState = (id) => evaluate((id) => {
  const el = [...document.querySelectorAll('.term')].find((t) => t.dataset.t === id);
  if (!el) return null;
  const r = el.getBoundingClientRect();
  const h = document.querySelector('.top').getBoundingClientRect().bottom;
  return { open: el.classList.contains('open'), top: r.top, bottom: r.bottom, header: h, height: innerHeight, y: scrollY };
}, id);

test('中文输入法组字时搜索框不被重建，选完字后按输入结果筛选', async () => {
  const data = ind({ meta: { name: '输入法行业' }, terms: [
    { id: 'cloud', name: '云计算', l1: '按需提供计算资源', l2: '案例' },
    { id: 'disk', name: '硬盘', l1: '保存数据', l2: '案例' },
  ] });
  await open('#/terms', data);
  await evaluate(() => {
    const s = document.querySelector('#sq');
    s.focus();
    window.__search = s;
  });
  await send('Input.imeSetComposition', { text: 'y', selectionStart: 1, selectionEnd: 1 });
  await send('Input.imeSetComposition', { text: 'yun', selectionStart: 3, selectionEnd: 3 });
  assert.deepEqual(await evaluate(() => ({
    same: window.__search === document.querySelector('#sq'),
    value: document.querySelector('#sq').value,
  })), { same: true, value: 'yun' });
  await send('Input.imeSetComposition', { text: '云', selectionStart: 1, selectionEnd: 1 });
  await send('Input.insertText', { text: '云' });
  await sleep(100);
  assert.deepEqual(await evaluate(() => ({
    value: document.querySelector('#sq').value,
    focused: document.activeElement.id,
    terms: [...document.querySelectorAll('.term')].map((t) => t.dataset.t),
    marks: [...document.querySelectorAll('.term .hd b mark')].map((m) => m.textContent),
  })), { value: '云', focused: 'sq', terms: ['cloud'], marks: ['云'] });

  await send('Input.imeSetComposition', { text: '计算', selectionStart: 2, selectionEnd: 2 });
  await send('Input.imeSetComposition', { text: '', selectionStart: 0, selectionEnd: 0 });
  await sleep(100);
  assert.equal(await evaluate(() => document.querySelector('#sq').value), '云');
  assert.deepEqual(await evaluate(() => [...document.querySelectorAll('.term')].map((t) => t.dataset.t)), ['cloud']);

  await evaluate(() => {
    const s = document.querySelector('#sq');
    s.value = '';
    s.dispatchEvent(new Event('input'));
  });
  assert.equal(await evaluate(() => document.querySelectorAll('.term').length), 2);
});

test('输入法组字结束时点击档位按钮，搜索内容和点击都能保留', async () => {
  const data = ind({ meta: { name: '输入法行业' }, terms: [
    { id: 'cloud', name: '云计算', l1: '按需提供计算资源', l2: '案例' },
    { id: 'disk', name: '硬盘', l1: '保存数据', l2: '案例' },
  ] });
  await open('#/terms', data);
  await evaluate(() => document.querySelector('#sq').focus());
  await send('Input.imeSetComposition', { text: '云', selectionStart: 1, selectionEnd: 1 });
  const pos = await evaluate(() => {
    const r = document.querySelector('[data-lv="1"]').getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  });
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pos.x, y: pos.y, button: 'left', clickCount: 1 });
  await sleep(80);
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pos.x, y: pos.y, button: 'left', clickCount: 1 });
  await sleep(80);
  assert.deepEqual(await evaluate(() => ({
    level: document.querySelector('[data-lv].on')?.dataset.lv,
    value: document.querySelector('#sq').value,
    terms: [...document.querySelectorAll('.term')].map((t) => t.dataset.t),
    order: [...document.querySelector('#stage').children].slice(0, 5).map((e) => e.className || e.tagName),
    searches: document.querySelectorAll('#sq').length,
  })), { level: '1', value: '云', terms: ['cloud'], order: ['lede', 'H1', 'goal', 'tools', 'srcline'], searches: 1 });

  await evaluate(() => {
    const s = document.querySelector('#sq');
    s.focus();
    s.setSelectionRange(0, 1, 'backward');
    s.dispatchEvent(new InputEvent('input', { bubbles: true }));
  });
  assert.deepEqual(await evaluate(() => {
    const s = document.querySelector('#sq');
    return [s.selectionStart, s.selectionEnd, s.selectionDirection];
  }), [0, 1, 'backward']);
});

test('首页用输入法选字时按回车不会提前开始，普通回车仍能开始', async () => {
  await open('', ind({ meta: { name: '输入法行业' } }));
  const first = await evaluate(() => {
    const q = document.querySelector('#q');
    q.value = '输入法行业';
    q.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true }));
    return !!document.querySelector('#q');
  });
  assert.equal(first, true);
  await evaluate(() => {
    document.querySelector('#q').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  });
  assert.equal(await evaluate(() => document.querySelector('#stage h1').textContent), '先摸个底');
});

test('词条深链把页面后面的词滚到可见位置，且不被顶栏挡住', async () => {
  for (const [width, height] of [[1440, 900], [390, 844]]) {
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 500 });
    try {
      await open('#/terms');
      const ids = await evaluate(() => [...document.querySelectorAll('.term')].map((t) => t.dataset.t));
      const id = ids[ids.length - 1];
      await open('#/terms/' + encodeURIComponent(id));
      const s = await termState(id);
      assert.ok(s && s.open);
      assert.ok(s.y > 0, JSON.stringify(s));
      assert.ok(s.top >= s.header - 1 && s.top < s.height, JSON.stringify(s));

      await open('#/terms/不存在的词');
      assert.equal(await evaluate(() => scrollY), 0);
      await open('#/terms');
      assert.equal(await evaluate(() => scrollY), 0);
    } finally {
      await send('Emulation.clearDeviceMetricsOverride');
    }
  }
});

test('页面已打开时修改地址片段会进入对应页面，并保留当前行业和进度', async () => {
  const first = { meta: { name: '第一行业' }, terms: [{ id: 'one', name: '一', l1: '第一', l2: '案例' }] };
  const second = { meta: { name: '第二行业' }, layers: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }],
    terms: [
      { id: 'alpha', name: '甲', layer: 'a', tier: 0, l1: '甲词', l2: '案例' },
      { id: '乙/二', name: '乙', layer: 'b', tier: 2, l1: '乙词', l2: '案例' },
    ],
    probes: ['alpha'],
    quiz: [{ q: '题', options: ['a', 'b', 'c', 'd'], answer: 1, why: '原因' }] };
  const data = 'window.INDUSTRIES=' + JSON.stringify([first, second]);
  await open('', data);
  await evaluate(() => { location.hash = '#/map'; });
  await waitFor(() => document.querySelector('#stage h1')?.textContent === '行业地图', '首页改地址进入地图');

  await open('', data);
  await startIndustry('第二行业');
  await evaluate(() => {
    document.querySelector('.seg input[value="0"]').click();
    document.querySelector('#ok').click();
    document.querySelector('#steps [data-go="quiz"]').click();
    document.querySelector('.opt[data-o="2"]').click();
    location.hash = '#/terms';
  });
  await waitFor(() => !!document.querySelector('#sq'), '进入关键词');
  await evaluate(() => {
    document.querySelectorAll('.chipsrow [data-ly]')[1].click();
    const s = document.querySelector('#sq');
    s.value = '甲';
    s.dispatchEvent(new Event('input'));
    location.hash = '#/terms/' + encodeURIComponent('乙/二');
  });
  await waitFor(() => [...document.querySelectorAll('.term.open')].some((t) => t.dataset.t === '乙/二'), '打开目标词条');
  assert.match(await evaluate(() => document.querySelector('#meta').textContent), /第二行业/);

  await evaluate(() => { location.hash = '#/quiz'; });
  await waitFor(() => !!document.querySelector('.q'), '返回自检');
  assert.equal(await evaluate(() => document.querySelector('.opt[data-o="2"]')?.classList.contains('sel')), true);

  await evaluate(() => { history.back(); });
  await waitFor(() => !!document.querySelector('#sq'), '后退返回关键词');

  await evaluate(() => { location.hash = '#other'; });
  await sleep(150);
  assert.equal(await evaluate(() => document.querySelector('#stage h1')?.textContent), '关键词');
});

test('自检缺少正确答案或答案类型不对时，不把选项 A 当成正确答案', async () => {
  const qs = [
    { q: '缺少答案' },
    { q: '空值', answer: null },
    { q: '假', answer: false },
    { q: '真', answer: true },
    { q: '空字符串', answer: '' },
    { q: '空格', answer: ' ' },
    { q: '空数组', answer: [] },
    { q: '数组', answer: [1] },
    { q: '零', answer: 0 },
    { q: '数字字符串', answer: '2' },
  ].map((q) => ({ options: ['甲', '乙', '丙', '丁'], why: '解释', ...q }));
  const data = ind({ meta: { name: '判题行业' }, quiz: qs });
  await open('#/quiz', data);
  assert.equal(await evaluate(() => document.querySelector('.score').textContent), '2 / 10 对');
  assert.deepEqual(await evaluate(() => [...document.querySelectorAll('.opt.right')].map((b) => b.dataset.q + ':' + b.dataset.o)), ['8:0', '9:2']);

  await evaluate(() => {
    document.querySelector('#again').click();
    document.querySelectorAll('.opt[data-o="0"]').forEach((b) => b.click());
    document.querySelector('#submit').click();
  });
  assert.equal(await evaluate(() => document.querySelector('.score').textContent), '1 / 10 对');
});


test('出处链接保留网址本身的括号，不把引号和句末标点算进网址', async () => {
  const cases = [
    ['https://en.wikipedia.org/wiki/Cloud_(computing)', ['https://en.wikipedia.org/wiki/Cloud_(computing)']],
    ['(https://en.wikipedia.org/wiki/Cloud_(computing))', ['https://en.wikipedia.org/wiki/Cloud_(computing)']],
    ['（见 https://zh.wikipedia.org/wiki/云（计算））', ['https://zh.wikipedia.org/wiki/云（计算）']],
    ['[文档](https://example.com/doc)', ['https://example.com/doc']],
    ['https://example.com/a。', ['https://example.com/a']],
    ['《https://example.com/a》', ['https://example.com/a']],
    ['"https://example.com/a"和"https://example.com/b"', ['https://example.com/a', 'https://example.com/b']],
    ["https://example.com/it's?a=1&b=2；https://example.com/c", ["https://example.com/it's?a=1&b=2", 'https://example.com/c']],
    ['https://example.com/<b>', ['https://example.com/']],
    ['https://example.com/a, https://example.com/b、https://example.com/c', ['https://example.com/a', 'https://example.com/b', 'https://example.com/c']],
    ['<img src=x onerror="window.__xss=1"> javascript:alert(1)', []],
  ];
  await open('#/map', ind({ meta: { name: '出处行业' }, layers: [{ id: 'a', nodes: cases.map((c) => ({ t: '要点', d: '内容', src: c[0] })) }] }));
  const got = await evaluate(() => [...document.querySelectorAll('.node .srcline')].map((e) =>
    [...e.querySelectorAll('a')].map((a) => a.getAttribute('href'))));
  assert.deepEqual(got, cases.map((c) => c[1]));
  assert.equal(await evaluate(() => document.querySelectorAll('#stage img, #stage .node b b').length), 0);
  assert.deepEqual(await handlers(), []);
});

test('搜索时显示已熟层中匹配词的详情，清空搜索后恢复原来的折叠', async () => {
  const data = ind({ meta: { name: '搜索行业' },
    terms: [
      { id: 'a', name: '基础词', tier: 0, l1: '基础解释', l2: '案例' },
      { id: 'b', name: '深水词', tier: 2, l1: '深水解释', l2: '案例' },
    ],
    probes: ['a'] });
  await open('#/probe', data);
  await evaluate(() => {
    document.querySelector('.seg input[value="0"]').click();
    document.querySelector('#ok').click();
    document.querySelector('#steps [data-go="terms"]').click();
  });
  const search = (v) => evaluate((v) => {
    const s = document.querySelector('#sq');
    s.value = v;
    s.dispatchEvent(new Event('input'));
    return {
      terms: [...document.querySelectorAll('.term')].map((t) => t.dataset.t),
      skipped: [...document.querySelectorAll('.skiprow span')].map((t) => t.textContent),
    };
  }, v);
  assert.deepEqual(await search('基础'), { terms: ['a'], skipped: [] });
  assert.deepEqual(await search(''), { terms: ['b'], skipped: ['基础词'] });
});

test('只有一句话和出处的词条可以展开查看出处，再收起', async () => {
  const data = ind({ meta: { name: '简单词条行业' }, terms: [
    { id: 'a', name: '甲', l1: '只有一句话', src: 'https://example.com/a' },
    { id: 'b', name: '乙', l1: '没有其他内容' },
  ] });
  await open('#/terms', data);
  const state = () => evaluate(() => [...document.querySelectorAll('.term')].map((t) =>
    t.dataset.t + ':' + t.classList.contains('open') + ':' + t.classList.contains('flat')));
  assert.deepEqual(await state(), ['a:false:false', 'b:false:true']);
  await evaluate(() => document.querySelectorAll('.term .hd').forEach((b) => b.click()));
  assert.deepEqual(await state(), ['a:true:false', 'b:false:true']);
  assert.equal(await evaluate(() => getComputedStyle(document.querySelector('.term .bd')).display), 'block');
  await evaluate(() => document.querySelector('.term .hd').click());
  assert.deepEqual(await state(), ['a:false:false', 'b:false:true']);
});

test('焦点在出处链接上时，修改地址进入同一类页面后保留对应链接或转到可用位置', async () => {
  const data = ind({ meta: { name: '焦点行业' }, terms: [
    { id: 'a', name: '甲', l1: '甲', l2: '案例', src: 'https://example.com/same' },
    { id: 'b', name: '乙', l1: '乙', l2: '案例', src: 'https://example.com/same；https://example.com/b' },
  ] });
  await open('#/terms/b', data);
  await evaluate(() => {
    document.querySelectorAll('.term[data-t="b"] a')[1].focus();
    location.hash = '#/terms/a';
  });
  await waitFor(() => document.querySelector('.term[data-t="a"]').classList.contains('open'), '打开另一词条');
  assert.deepEqual(await evaluate(() => ({
    tag: document.activeElement.tagName,
    term: document.activeElement.closest('.term')?.dataset.t,
    href: document.activeElement.getAttribute('href'),
  })), { tag: 'A', term: 'b', href: 'https://example.com/b' });

  await evaluate(() => {
    document.querySelectorAll('.term[data-t="b"] a')[0].focus();
    location.hash = '#/terms/b';
  });
  await sleep(150);
  assert.equal(await evaluate(() => document.activeElement.closest('.term')?.dataset.t), 'b');

  await evaluate(() => {
    document.querySelectorAll('.term[data-t="b"] a')[0].focus();
    location.hash = '#/news';
  });
  await waitFor(() => document.querySelector('#stage h1')?.textContent === '半年动态', '进入动态');
  assert.deepEqual(await evaluate(() => ({
    tag: document.activeElement.tagName,
    go: document.activeElement.getAttribute('data-go'),
  })), { tag: 'BUTTON', go: 'news' });
  const live = await evaluate(() => {
    const el = document.querySelector('[role="status"][aria-live="polite"]');
    return el ? { text: el.textContent, focus: document.activeElement.textContent } : null;
  });
  assert.ok(live && live.text.includes(live.focus.trim()), JSON.stringify(live));
});

test('本文件覆盖的页面没有未捕获异常和 console error', () => {
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(consoleErrors, []);
});
