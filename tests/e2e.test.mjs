// 端到端测试：用无头 Chrome + CDP 真实打开页面，走完首页 → 摸底 → 地图 → 关键词 → 动态 → 自检。
// 零依赖：只用 Node 自带的 http / child_process 和全局 WebSocket（Node 22+）。
// 运行：node tests/e2e.test.mjs        （Chrome 路径可用 CHROME_PATH 指定，默认自动找 google-chrome / Edge）
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function findChrome() {
  const cands = [process.env.CHROME_PATH,
    '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].filter(Boolean);
  return cands.find((p) => fs.existsSync(p));
}

// ── 本地静态服务 ─────────────────────────────────
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css', '.png': 'image/png' };
const serverHits = [];
const server = http.createServer((req, res) => {
  const urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  const file = path.join(ROOT, urlPath === '/' ? 'index.html' : urlPath);
  if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    serverHits.push({ url: urlPath, status: 404 });
    res.writeHead(404); res.end('not found'); return;
  }
  serverHits.push({ url: urlPath, status: 200 });
  res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const BASE = 'http://127.0.0.1:' + server.address().port + '/';

// ── 启动 Chrome ──────────────────────────────────
const CHROME = findChrome();
if (!CHROME) { console.error('找不到 Chrome/Edge，请用 CHROME_PATH 指定'); process.exit(2); }
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ifl-e2e-'));
const chrome = spawn(CHROME, [
  '--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run', '--no-default-browser-check',
  '--disable-extensions', '--remote-debugging-port=0', '--user-data-dir=' + profile,
  '--window-size=1440,1000', 'about:blank',
], { stdio: 'ignore' });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function browserWs() {
  for (let i = 0; i < 80; i++) {
    try {
      const port = fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0];
      const j = await (await fetch('http://127.0.0.1:' + port + '/json/version')).json();
      if (j.webSocketDebuggerUrl) return j.webSocketDebuggerUrl;
    } catch { /* 还没起来 */ }
    await sleep(250);
  }
  throw new Error('Chrome CDP 连不上');
}

let ws, msgId = 0, sid, pausedHandler = null;
const pending = new Map();
const consoleErrors = [], pageErrors = [], badResponses = [], netFailures = [];
const requestUrls = new Map();

function send(method, params = {}) {
  const id = ++msgId;
  ws.send(JSON.stringify({ id, method, params, sessionId: sid }));
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error('CDP 超时 ' + method)); } }, 20000);
  });
}

async function evaluate(fn, ...args) {
  const expr = '(' + fn.toString() + ')(' + args.map((a) => JSON.stringify(a)).join(',') + ')';
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error('页面内执行失败：' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
  return r.result.value;
}

async function waitFor(fn, what, timeout = 8000, ...args) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    try { if (await evaluate(fn, ...args)) return true; } catch { /* 导航中 */ }
    await sleep(80);
  }
  throw new Error('等待超时：' + what);
}

async function open(hash = '') {
  await send('Page.navigate', { url: 'about:blank' });
  await sleep(50);
  await send('Page.navigate', { url: BASE + hash });
  await waitFor(() => document.readyState === 'complete' && !!document.querySelector('#stage')?.children.length, '页面加载 ' + hash);
  await sleep(150);
}

// 真实点击：在元素中心派发鼠标事件
async function click(sel, index = 0) {
  const box = await evaluate((s, i) => {
    const el = document.querySelectorAll(s)[i];
    if (!el) return null;
    el.scrollIntoView({ block: 'center' });
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, disabled: !!el.disabled };
  }, sel, index);
  if (!box) throw new Error('找不到元素 ' + sel + '[' + index + ']');
  for (const type of ['mousePressed', 'mouseReleased']) {
    await send('Input.dispatchMouseEvent', { type, x: box.x, y: box.y, button: 'left', clickCount: 1 });
  }
  await sleep(120);
  return box;
}

async function typeInto(sel, text) {
  await evaluate((s) => { const el = document.querySelector(s); el.focus(); el.select(); }, sel);
  await send('Input.insertText', { text });
  await sleep(80);
}

const text = (sel) => evaluate((s) => document.querySelector(s)?.textContent.trim() ?? null, sel);
const count = (sel) => evaluate((s) => document.querySelectorAll(s).length, sel);
const h1 = () => text('#stage h1');

let passed = 0, failed = 0;
const failures = [];
function check(cond, name, detail = '') {
  if (cond) { passed++; console.log('  ok   ' + name + (detail ? ' — ' + detail : '')); }
  else { failed++; failures.push(name + (detail ? ' — ' + detail : '')); console.log('  FAIL ' + name + (detail ? ' — ' + detail : '')); }
}
async function step(name, fn) {
  try { await fn(); } catch (e) { check(false, name, e.message); }
}

// 读 data.js，用数据本身推导期望值（换行业后测试仍然成立）
const ctx = { window: {} };
vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'data.js'), 'utf8'), ctx);
const D = ctx.window.INDUSTRIES;
const IND = D[0];
const termOf = (id) => IND.terms.find((t) => t.id === id);

async function answerProbes(pick) {
  // pick(tier) -> 0 熟 / 1 听过 / 2 没见过
  for (const p of IND.probes) {
    const v = pick(termOf(p).tier);
    await click('input[name="p_' + p + '"][value="' + v + '"]');
  }
}
async function startFromHome() {
  await open();
  await evaluate((n) => { const q = document.querySelector('#q'); q.value = n; }, IND.meta.name);
  await click('#go');
  await waitFor(() => document.querySelector('#stage h1')?.textContent === '先摸个底', '进入摸底页');
}

async function main() {
  ws = new WebSocket(await browserWs());
  await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id); pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message)); else p.resolve(msg.result);
      return;
    }
    const P = msg.params;
    if (msg.method === 'Runtime.exceptionThrown') pageErrors.push(P.exceptionDetails.exception?.description || P.exceptionDetails.text);
    if (msg.method === 'Runtime.consoleAPICalled' && P.type === 'error') consoleErrors.push(P.args.map((a) => a.value ?? a.description ?? '').join(' '));
    if (msg.method === 'Log.entryAdded' && P.entry.level === 'error') consoleErrors.push(P.entry.text + ' ' + (P.entry.url || ''));
    if (msg.method === 'Network.requestWillBeSent') requestUrls.set(P.requestId, P.request.url);
    if (msg.method === 'Network.responseReceived' && P.response.status >= 400) badResponses.push(P.response.status + ' ' + P.response.url);
    if (msg.method === 'Fetch.requestPaused' && pausedHandler) pausedHandler(P).catch((e) => pageErrors.push('Fetch 拦截失败：' + e.message));
    if (msg.method === 'Network.loadingFailed' && !P.canceled) netFailures.push((P.errorText || 'failed') + ' ' + (requestUrls.get(P.requestId) || P.requestId));
  });
  const { targetId } = await sendRoot('Target.createTarget', { url: 'about:blank' });
  sid = (await sendRoot('Target.attachToTarget', { targetId, flatten: true })).sessionId;
  for (const m of ['Page.enable', 'Runtime.enable', 'Log.enable', 'Network.enable']) await send(m);

  // ── 首页 ──
  await step('首页', async () => {
    await open();
    check((await h1()) === '几小时摸清一个陌生行业', '首页标题渲染');
    check(await evaluate(() => document.title) === '陌生行业速学', 'document.title 正确');
    if (D.length === 1) check((await evaluate(() => document.querySelector('#q').value)) === IND.meta.name, '只有一个行业时输入框自动填好行业名');
    await evaluate(() => { document.querySelector('#q').value = '不存在的行业'; });
    await click('#go');
    check((await text('#note')).includes('还没内置'), '输入不存在的行业会给出提示，不进入下一步', await text('#note'));
    check((await h1()) === '几小时摸清一个陌生行业', '提示后仍停在首页');
    await typeInto('#q', IND.meta.name);
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await waitFor(() => document.querySelector('#stage h1')?.textContent === '先摸个底', '回车开始');
    check(true, '输入行业名按回车进入摸底页');
    check((await text('#meta')).includes(IND.meta.name) && (await text('#meta')).includes(IND.meta.snapshot), '顶栏显示行业名和数据截至日期', await text('#meta'));
  });

  // ── 摸底 ──
  await step('摸底', async () => {
    check((await count('.probe')) === IND.probes.length, '摸底列出全部 ' + IND.probes.length + ' 个词');
    check(await evaluate(() => document.querySelector('#ok').disabled), '一个都没勾时「定下起点」不可点');
    await click('.step[data-go="map"]');
    check((await h1()) === '先摸个底', '摸底没完成前点顶栏步骤不会跳走');
    await click('input[name="p_' + IND.probes[0] + '"][value="0"]');
    check((await text('#ok small')) === '还差 ' + (IND.probes.length - 1) + ' 个', '勾一个后提示还差几个', await text('#ok small'));
    for (const p of IND.probes.slice(1)) await click('input[name="p_' + p + '"][value="0"]');
    check(!(await evaluate(() => document.querySelector('#ok').disabled)), '全部勾完后「定下起点」可点');
    check((await text('#verdict')).includes('深水层'), '全部选「熟」→ 起点为深水层', await text('#verdict'));
    // 改一个基础层的词为「没见过」→ 起点回到基础层
    const t0 = IND.probes.find((p) => termOf(p).tier === 0);
    await click('input[name="p_' + t0 + '"][value="2"]');
    check((await text('#verdict')).includes('基础层'), '基础层的词选「没见过」→ 起点为基础层', await text('#verdict'));
    // 基础层都熟、进阶层有不熟 → 进阶层
    await click('input[name="p_' + t0 + '"][value="0"]');
    const t1 = IND.probes.find((p) => termOf(p).tier === 1);
    await click('input[name="p_' + t1 + '"][value="1"]');
    check((await text('#verdict')).includes('进阶层'), '基础层都熟、进阶层有「听过」→ 起点为进阶层', await text('#verdict'));
    await click('#back');
    check((await h1()) === '几小时摸清一个陌生行业', '「换个行业」回到首页');
  });

  // ── 地图（起点：基础层）──
  await step('地图', async () => {
    await startFromHome();
    await answerProbes((tier) => (tier === 0 ? 2 : 0));
    await click('#ok');
    await waitFor(() => document.querySelector('#stage h1')?.textContent === '行业地图', '进入地图');
    check((await count('.band')) === IND.layers.length, '剖面画出全部 ' + IND.layers.length + ' 层');
    check((await text('.stratafig .cap')).includes('基础层'), '剖面标出起点：基础层', await text('.stratafig .cap'));
    const first = IND.layers[0];
    check((await evaluate(() => document.querySelector('.band.on')?.dataset.layer)) === first.id, '默认选中最底层 ' + first.name);
    const other = IND.layers[IND.layers.length - 1];
    await click('.band[data-layer="' + other.id + '"]');
    check((await evaluate(() => document.querySelector('.band.on')?.dataset.layer)) === other.id, '点另一层后高亮切到 ' + other.name);
    check((await text('#detail h2')) === other.name, '右侧详情换成 ' + other.name, await text('#detail h2'));
    const detail = await text('#detail');
    check(detail.includes(other.sells) && detail.includes(other.buyers) && detail.includes(other.money), '详情写出这一层卖什么、谁在买、钱怎么收');
    check((await count('#detail .node')) === other.nodes.length, '详情列出这一层要记住的 ' + other.nodes.length + ' 件事');
    await click('.foot [data-go="back"]');
    check((await h1()) === '先摸个底', '「上一步」从地图回到摸底');
    check((await count('.probe input:checked')) === IND.probes.length, '回到摸底后之前的勾选还在');
  });

  // ── 关键词 ──
  await step('关键词', async () => {
    await click('#ok');
    await waitFor(() => document.querySelector('#stage h1')?.textContent === '行业地图', '回到地图');
    await click('.foot [data-go="terms"]');
    await waitFor(() => document.querySelector('#stage h1')?.textContent === '关键词', '进入关键词');
    const total = IND.terms.length;
    check((await count('.term')) === total, '起点为基础层时全部 ' + total + ' 个词都展开列出', String(await count('.term')));
    const allTags = await evaluate(() => [...document.querySelectorAll('.term .lytag')].map((e) => e.textContent.trim()));
    const layerNames = new Set(IND.layers.map((l) => l.name));
    check(allTags.length === total && allTags.every((x) => layerNames.has(x)), '每个词都挂着一个存在的层标签（数据引用没断）',
      allTags.filter((x) => !layerNames.has(x)).length + ' 个词的层标签为空或不存在');

    // 按层筛选
    const L = IND.layers.find((l) => IND.terms.some((t) => t.layer === l.id));
    const inL = IND.terms.filter((t) => t.layer === L.id).length;
    await click('.chipsrow [data-ly="' + L.id + '"]');
    check((await count('.term')) === inL, '按层筛选「' + L.name + '」只剩该层 ' + inL + ' 个词', String(await count('.term')));
    const layerTags = await evaluate(() => [...document.querySelectorAll('.term .lytag')].map((e) => e.textContent));
    check(layerTags.every((x) => x === L.name), '筛选结果里每个词的层标签都是 ' + L.name);
    await click('.chipsrow [data-ly="all"]');
    check((await count('.term')) === total, '点「全部」恢复所有词');

    // 搜索与清空
    const target = IND.terms.find((t) => t.en && /^[A-Za-z]/.test(t.en)) || IND.terms[0];
    const q = target.en || target.name;
    const ql = q.toLowerCase();
    const hits = IND.terms.filter((t) => (t.name + ' ' + (t.en || '') + ' ' + t.l1 + ' ' + (t.l2 || '') + ' ' + (t.l3 || '')).toLowerCase().includes(ql)).length;
    await typeInto('#sq', q);
    check((await count('.term')) === hits, '搜索「' + q + '」命中 ' + hits + ' 个词', String(await count('.term')));
    check(await evaluate(() => document.activeElement?.id === 'sq'), '搜索时输入框保持焦点');
    await typeInto('#sq', 'zzzz不存在的词zzzz');
    check((await count('.empty')) === 1 && (await count('.term')) === 0, '搜不到时显示「没有匹配的词」');
    await evaluate(() => { const s = document.querySelector('#sq'); s.focus(); s.select(); });
    for (const type of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
    await sleep(120);
    check((await count('.term')) === total && (await count('.empty')) === 0, '清空搜索后恢复所有词', String(await count('.term')));

    // 术语详情：展开 / 收起，三档详略
    const t = IND.terms.find((x) => x.l2 && x.l3);
    const sel = '.term[data-t="' + t.id + '"]';
    check(!(await evaluate((s) => document.querySelector(s).classList.contains('open'), sel)), '术语默认收起');
    await click(sel + ' .hd');
    check(await evaluate((s) => document.querySelector(s).classList.contains('open'), sel), '点术语「' + t.name + '」展开详情');
    check((await count(sel + ' dl.lv')) === 0 && (await text(sel + ' .bd')).includes('1 年'), '入行档展开后只提示切到「1 年」看案例');
    await click('[data-lv="1"]');
    check((await text(sel + ' .bd')).includes('生活案例'), '切到「1 年」档出现生活案例');
    check((await count(sel + ' dl.lv')) === 1, '「1 年」档不显示边界与数字');
    await click('[data-lv="2"]');
    check((await text(sel + ' .bd')).includes('边界与数字') && (await count(sel + ' dl.lv')) === 2, '切到「3 年」档再加边界、数字');
    check(await evaluate(() => document.querySelector('[data-lv="2"]').classList.contains('on')), '「3 年」档位按钮高亮');
    await click(sel + ' .hd');
    check(!(await evaluate((s) => document.querySelector(s).classList.contains('open'), sel)), '再点一次收起详情');
    await click('[data-lv="0"]');
  });

  // ── 起点高于基础层时，已熟的层折叠 ──
  await step('已熟折叠', async () => {
    await startFromHome();
    await answerProbes(() => 0);
    await click('#ok');
    await click('.step[data-go="terms"]');
    await waitFor(() => document.querySelector('#stage h1')?.textContent === '关键词', '进入关键词');
    const deep = IND.terms.filter((t) => t.tier === 2).length;
    check((await count('.term')) === deep, '全部「熟」→ 起点深水层，基础/进阶折叠，只展开 ' + deep + ' 个深水词', String(await count('.term')));
    check((await count('.skiprow')) >= 1, '已熟的层收成一排词名');
    await click('[data-fold]');
    check((await count('.term')) === IND.terms.length, '点「展开详情」后已熟的词也能看', String(await count('.term')));
  });

  // ── 动态 ──
  await step('动态', async () => {
    await click('.step[data-go="news"]');
    await waitFor(() => document.querySelector('#stage h1')?.textContent === '半年动态', '进入动态');
    check((await count('.ev')) === IND.news.length, '动态列出全部 ' + IND.news.length + ' 条');
    const dates = await evaluate(() => [...document.querySelectorAll('.ev .dt')].map((e) => e.textContent.trim()));
    const sorted = dates.slice().sort().reverse();
    check(JSON.stringify(dates) === JSON.stringify(sorted), '动态按时间倒序', dates.join(','));
    const snap = new Date(IND.meta.snapshot);
    const fresh = IND.news.filter((n) => {
      let latest = new Date(n.date);
      if (/^\d{4}-\d{2}$/.test(n.date)) {
        const [year, month] = n.date.split('-').map(Number);
        latest = new Date(Date.UTC(year, month, 0));
      }
      return (snap - latest) / 864e5 <= 90;
    }).length;
    check((await count('.ev.new')) === fresh, '距快照 90 天内的 ' + fresh + ' 条标红点', String(await count('.ev.new')));
  });

  // ── 自检 ──
  await step('自检', async () => {
    await click('.foot [data-go="quiz"]');
    await waitFor(() => document.querySelector('#stage h1')?.textContent === '自检', '进入自检');
    const qs = IND.quiz, n = qs.length;
    check((await count('.q')) === n && (await count('.opt')) === n * 4, n + ' 道题，每题四个选项');
    check(await evaluate(() => document.querySelector('#submit').disabled), '没答完时「交卷」不可点');
    // 第 1 题故意答错，其余答对
    const wrongOf = (q) => (q.answer + 1) % 4;
    await click('.opt[data-q="0"][data-o="' + wrongOf(qs[0]) + '"]');
    check((await text('#submit small')) === '已答 1 / ' + n, '答一题后显示进度', await text('#submit small'));
    for (let i = 1; i < n; i++) await click('.opt[data-q="' + i + '"][data-o="' + qs[i].answer + '"]');
    check(!(await evaluate(() => document.querySelector('#submit').disabled)), '全部答完后「交卷」可点');
    check((await count('.opt.sel')) === n, '每题选中的选项高亮');
    await click('#submit');
    await waitFor(() => !!document.querySelector('.score'), '出分');
    check((await text('.score')).replace(/\s+/g, '') === (n - 1) + '/' + n + '对', '判分：错 1 题 → ' + (n - 1) + ' / ' + n + ' 对', await text('.score'));
    check((await text('.q .qn')) === '第 1 题 · 答错', '第 1 题标「答错」', await text('.q .qn'));
    check(await evaluate((w) => document.querySelector('.opt[data-q="0"][data-o="' + w + '"]').classList.contains('wrong'), wrongOf(qs[0])), '第 1 题选错的选项标红');
    check(await evaluate((a) => document.querySelector('.opt[data-q="0"][data-o="' + a + '"]').classList.contains('right'), qs[0].answer), '第 1 题正确选项标绿');
    check((await count('.qn')) === n && (await evaluate(() => [...document.querySelectorAll('.qn')].slice(1).every((e) => e.textContent.includes('答对')))), '其余题标「答对」');
    check((await count('.expl.on')) === n, '交卷后每题都展开「为什么选」解析');
    const pct = (n - 1) / n;
    const expect = pct >= 0.75 ? '基本过关' : pct >= 0.5 ? '有了框架' : '别急着往下走';
    check((await text('.goal')).includes(expect), '分数解读与得分匹配：「' + expect + '」', await text('.goal'));
    check(await evaluate(() => [...document.querySelectorAll('.opt')].every((b) => b.disabled)), '交卷后选项锁定');

    await click('#again');
    await waitFor(() => document.querySelector('#stage h1')?.textContent === '自检', '重做');
    check((await count('.opt.sel')) === 0 && (await count('.score')) === 0, '「重做一遍」清空作答和分数');
    for (let i = 0; i < n; i++) await click('.opt[data-q="' + i + '"][data-o="' + qs[i].answer + '"]');
    await click('#submit');
    await waitFor(() => !!document.querySelector('.score'), '再次出分');
    check((await text('.score')).replace(/\s+/g, '') === n + '/' + n + '对', '全答对 → ' + n + ' / ' + n + ' 对', await text('.score'));
    check((await text('.goal')).includes('全对'), '全对时给出「全对」解读');
    await click('#restart');
    check((await h1()) === '几小时摸清一个陌生行业', '「换个行业」从结果页回到首页');
  });

  // ── 深链 ──
  await step('深链', async () => {
    await open('#/map');
    check((await h1()) === '行业地图', '深链 #/map 直接进地图');
    const t = IND.terms.find((x) => x.l3);
    await open('#/terms/' + t.id);
    check((await h1()) === '关键词', '深链 #/terms/<id> 直接进关键词');
    check(await evaluate((id) => document.querySelector('.term[data-t="' + id + '"]')?.classList.contains('open'), t.id), '深链摊开「' + t.name + '」');
    check((await text('.term[data-t="' + t.id + '"] .bd')).includes('边界与数字'), '深链用 3 年档展示');
    await open('#/quiz');
    check((await count('.score')) === 1, '深链 #/quiz 直接显示自检结果');
  });

  // ── 切换行业（仓库目前只内置一个行业；用 CDP 把 data.js 临时换成「原行业 + 一个复制出来的第二行业」，只在浏览器里生效，不改文件）──
  await step('切换行业', async () => {
    const SECOND = IND.meta.name + '（第二行业）';
    const dataSrc = fs.readFileSync(path.join(ROOT, 'data.js'), 'utf8');
    const injected = dataSrc + '\n;(function(){var c=JSON.parse(JSON.stringify(window.INDUSTRIES[0]));c.meta.name=' +
      JSON.stringify(SECOND) + ';c.meta.version="v-test-2";window.INDUSTRIES.push(c);})();\n';
    await send('Fetch.enable', { patterns: [{ urlPattern: '*data.js*', requestStage: 'Response' }] });
    const onPaused = async (P) => {
      if (!/data\.js(\?|$)/.test(P.request.url)) { await send('Fetch.continueRequest', { requestId: P.requestId }); return; }
      await send('Fetch.fulfillRequest', { requestId: P.requestId, responseCode: 200,
        responseHeaders: [{ name: 'content-type', value: 'text/javascript; charset=utf-8' }],
        body: Buffer.from(injected).toString('base64') });
    };
    pausedHandler = onPaused;
    try {
      await open();
      check((await count('#dl option')) === 2, '两个行业时下拉候选有 2 个', String(await count('#dl option')));
      check((await evaluate(() => document.querySelector('#q').value)) === '', '多个行业时输入框不自动填');
      check((await text('.hintline')).includes(SECOND), '首页提示列出两个内置行业', await text('.hintline'));
      await typeInto('#q', SECOND);
      await click('#go');
      await waitFor(() => document.querySelector('#stage h1')?.textContent === '先摸个底', '进入第二行业摸底');
      check((await text('#meta')).includes(SECOND) && (await text('#meta')).includes('v-test-2'), '选第二个行业后进入的是第二个行业', await text('#meta'));
      await answerProbes(() => 0);
      await click('#ok');
      await waitFor(() => document.querySelector('#stage h1')?.textContent === '行业地图', '第二行业地图');
      await click('.step[data-go="terms"]');
      await click('#sq');
      await typeInto('#sq', 'zzzz不存在的词zzzz');
      await click('.step[data-go="map"]');
      await click('.foot [data-go="back"]');
      await click('#back');
      check((await h1()) === '几小时摸清一个陌生行业', '从第二个行业「换个行业」回到首页');
      await typeInto('#q', IND.meta.name);
      await click('#go');
      await waitFor(() => document.querySelector('#stage h1')?.textContent === '先摸个底', '进入第一行业');
      check((await text('#meta')).startsWith(IND.meta.name + ' ·') && !(await text('#meta')).includes('第二行业'), '换回第一个行业后顶栏显示第一个行业', await text('#meta'));
      check((await count('.probe input:checked')) === 0, '换行业后摸底勾选被清空，不串到另一个行业');
      await answerProbes((tier) => (tier === 0 ? 2 : 0));
      await click('#ok');
      await click('.step[data-go="terms"]');
      check((await evaluate(() => document.querySelector('#sq').value)) === '' && (await count('.term')) === IND.terms.length,
        '换行业后关键词搜索条件被清空', (await evaluate(() => document.querySelector('#sq').value)) + ' / ' + (await count('.term')));
    } finally {
      pausedHandler = null;
      await send('Fetch.disable');
    }
  });

  // ── 健康检查 ──
  await sleep(300);
  check(pageErrors.length === 0, '0 个 pageerror（未捕获异常）', pageErrors.join(' | '));
  check(consoleErrors.length === 0, '0 个 console error', consoleErrors.join(' | '));
  const notFound = badResponses.filter((s) => s.startsWith('404'));
  check(notFound.length === 0 && badResponses.length === 0, '0 个 404 / 4xx / 5xx 响应', badResponses.join(' | '));
  check(serverHits.every((h) => h.status !== 404), '本地静态服务没有返回过 404', serverHits.filter((h) => h.status === 404).map((h) => h.url).join(' | '));
  check(netFailures.length === 0, '0 个网络加载失败', netFailures.join(' | '));
}

function sendRoot(method, params = {}) {
  const id = ++msgId;
  ws.send(JSON.stringify({ id, method, params }));
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error('CDP 超时 ' + method)); } }, 20000);
  });
}

let exitCode = 0;
try {
  await main();
} catch (e) {
  failed++; failures.push('运行中断：' + e.message);
  console.log('  FAIL 运行中断 — ' + e.message);
} finally {
  console.log('\nE2E：' + passed + ' 通过，' + failed + ' 失败');
  if (failures.length) { console.log('失败项：\n- ' + failures.join('\n- ')); exitCode = 1; }
  try { ws?.close(); } catch {}
  chrome.kill();
  server.close();
  await sleep(300);
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
  process.exit(exitCode);
}
