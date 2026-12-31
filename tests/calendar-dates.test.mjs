import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function validate(snapshot, dates) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ifl-dates-'));
  try {
    fs.mkdirSync(path.join(dir, 'tests'));
    for (const f of ['tests/data.test.mjs', 'VERSION', 'README.md', 'index.html', 'CHANGELOG.md']) {
      fs.copyFileSync(path.join(ROOT, f), path.join(dir, f));
    }
    const ctx = { window: {} };
    vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'data.js'), 'utf8'), ctx);
    const industry = ctx.window.INDUSTRIES[0];
    industry.meta.snapshot = snapshot;
    const original = industry.news[0];
    industry.news = dates.map((date) => ({ ...original, date }));
    fs.writeFileSync(path.join(dir, 'data.js'), 'window.INDUSTRIES = ' + JSON.stringify([industry]) + ';');
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const r = spawnSync(process.execPath, ['--test', '--test-reporter=tap', 'tests/data.test.mjs'], {
      cwd: dir, env, encoding: 'utf8', timeout: 20000,
    });
    if (r.error) throw r.error;
    return { status: r.status, output: r.stdout + r.stderr };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('数据校验接受闰日、月末和只写到月份的日期', () => {
  const r = validate('2024-03-31', ['2024-02-29', '2024-02', '2024-01-31', '2024-03-31']);
  assert.equal(r.status, 0, r.output);
  const century = validate('2000-02-29', ['2000-02-29']);
  assert.equal(century.status, 0, century.output);
});

test('数据校验拒绝不存在的动态日期', () => {
  for (const date of ['2026-02-31', '2026-13-01', '2025-02-29', '2026-04-31', '2026-00-10', '2026-01-00', '2026-13', '1900-02-29']) {
    const r = validate('2026-12-31', [date]);
    assert.notEqual(r.status, 0, '应拒绝动态日期 ' + date);
    assert.match(r.output, /不存在的日期/);
  }
});

test('数据校验拒绝不存在的快照日期', () => {
  for (const snapshot of ['2026-02-31', '2026-13-01', '2025-02-29', '2026-04-31']) {
    const r = validate(snapshot, []);
    assert.notEqual(r.status, 0, '应拒绝快照日期 ' + snapshot);
    assert.match(r.output, /不存在的日期/);
  }
});
