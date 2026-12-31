// data.js 结构校验：换行业或补内容时，引用断了、答案下标越界、日期写错会在这里直接报出来。
// 规则来自 README「数据格式」一节。运行：node --test tests/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const src = readFileSync(new URL('../data.js', import.meta.url), 'utf8');
const ctx = { window: {} };
vm.runInNewContext(src, ctx, { filename: 'data.js' });
const industries = ctx.window.INDUSTRIES;

const DATE = /^\d{4}-\d{2}(-\d{2})?$/;
function validCalendarDate(value, allowMonth = false) {
  if (typeof value !== 'string') return false;
  const m = /^(\d{4})-(\d{2})(?:-(\d{2}))?$/.exec(value);
  if (!m) return false;
  const year = Number(m[1]), month = Number(m[2]);
  if (month < 1 || month > 12) return false;
  if (m[3] === undefined) return allowMonth;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  return Number(m[3]) >= 1 && Number(m[3]) <= days;
}
const isText = (v) => typeof v === 'string' && v.trim().length > 0;

test('data.js 能执行，且 window.INDUSTRIES 是非空数组', () => {
  assert.ok(Array.isArray(industries), 'window.INDUSTRIES 应为数组');
  assert.ok(industries.length > 0, '至少要有一个行业');
});

test('行业名不重复（首页输入框按 meta.name 精确匹配）', () => {
  const names = industries.map((d) => d.meta?.name);
  assert.equal(new Set(names).size, names.length, '行业名重复：' + names.join('、'));
});

for (const d of industries ?? []) {
  const name = d.meta?.name ?? '(未命名)';

  test(`[${name}] meta 必填字段齐全，snapshot 是日期`, () => {
    for (const k of ['name', 'snapshot', 'version']) assert.ok(isText(d.meta?.[k]), `meta.${k} 缺失`);
    assert.match(d.meta.snapshot, /^\d{4}-\d{2}-\d{2}$/, 'meta.snapshot 应为 YYYY-MM-DD');
    assert.ok(validCalendarDate(d.meta.snapshot), "meta.snapshot 是不存在的日期：" + d.meta.snapshot);
  });

  test(`[${name}] layers：id 唯一，每层有名称和一句话`, () => {
    assert.ok(Array.isArray(d.layers) && d.layers.length > 0, 'layers 为空');
    const ids = d.layers.map((l) => l.id);
    assert.equal(new Set(ids).size, ids.length, 'layers id 重复');
    for (const l of d.layers) {
      assert.ok(isText(l.id) && isText(l.name) && isText(l.oneLine), `层 ${l.id} 缺 id/name/oneLine`);
    }
  });

  test(`[${name}] terms：id 唯一，layer 指向存在的层，tier 为 0/1/2，有入行档 l1`, () => {
    const lids = new Set(d.layers.map((l) => l.id));
    const ids = d.terms.map((t) => t.id);
    assert.equal(new Set(ids).size, ids.length, 'terms id 重复');
    for (const t of d.terms) {
      assert.ok(isText(t.name), `词 ${t.id} 缺 name`);
      assert.ok(lids.has(t.layer), `词 ${t.id} 的 layer「${t.layer}」不存在`);
      assert.ok([0, 1, 2].includes(t.tier), `词 ${t.id} 的 tier 应为 0/1/2，实际 ${t.tier}`);
      assert.ok(isText(t.l1), `词 ${t.id} 缺 l1`);
    }
  });

  test(`[${name}] probes：引用存在的词、不重复、覆盖三个 tier`, () => {
    const byId = new Map(d.terms.map((t) => [t.id, t]));
    assert.ok(Array.isArray(d.probes) && d.probes.length > 0, 'probes 为空');
    assert.equal(new Set(d.probes).size, d.probes.length, 'probes 有重复');
    for (const p of d.probes) assert.ok(byId.has(p), `probe「${p}」不是任何 terms[].id`);
    const tiers = new Set(d.probes.map((p) => byId.get(p)?.tier));
    for (const t of [0, 1, 2]) assert.ok(tiers.has(t), `摸底清单没有覆盖 tier ${t}，起点判断会失真`);
  });

  test(`[${name}] news：layer 指向存在的层，date 格式正确且不晚于 snapshot`, () => {
    const lids = new Set(d.layers.map((l) => l.id));
    for (const n of d.news ?? []) {
      assert.ok(lids.has(n.layer), `动态「${n.title}」的 layer「${n.layer}」不存在`);
      assert.match(String(n.date), DATE, `动态「${n.title}」的 date「${n.date}」格式不对`);
      assert.ok(validCalendarDate(n.date, true), "动态 date 是不存在的日期：" + n.date);
      const day = n.date.length === 7 ? n.date + '-01' : n.date;
      assert.ok(day <= d.meta.snapshot, `动态「${n.title}」日期 ${n.date} 晚于快照 ${d.meta.snapshot}`);
      assert.ok(isText(n.title) && isText(n.body), '动态缺 title/body');
    }
  });

  test(`[${name}] quiz：每题正好四个选项，answer 是 0–3 的整数`, () => {
    assert.ok(Array.isArray(d.quiz) && d.quiz.length > 0, 'quiz 为空');
    d.quiz.forEach((q, i) => {
      assert.ok(isText(q.q), `第 ${i + 1} 题缺题干`);
      assert.equal(q.options?.length, 4, `第 ${i + 1} 题选项不是 4 个`);
      assert.ok(Number.isInteger(q.answer) && q.answer >= 0 && q.answer <= 3, `第 ${i + 1} 题 answer 越界：${q.answer}`);
    });
  });
}

test('程序版本与 README、页面和更新记录一致', () => {
  const read = (name) => readFileSync(new URL('../' + name, import.meta.url), 'utf8');
  const version = read('VERSION').trim();
  assert.match(version, /^\d+\.\d+\.\d+$/);
  assert.ok(read('README.md').includes('程序版本：v' + version + '（'));
  assert.ok(read('index.html').includes('<meta name="app-version" content="' + version + '">'));
  const latest = read('CHANGELOG.md').match(/^## \[([^\]]+)\]/m);
  assert.equal(latest?.[1], version);
});
