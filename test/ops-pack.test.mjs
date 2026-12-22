import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Store } from '../core/store.js';
import { appendAudit, auditRows, formatAudit } from '../core/audit.js';

test('audit exports sealed metadata as JSONL and CEF without details leaking into CEF', () => {
  const store = new Store(join(mkdtempSync(join(tmpdir(), 'sss-audit-')), 'db.sqlite'));
  appendAudit(store.db, { at: '2026-01-01T00:00:00.000Z', command: 'erase', outcome: 'ok', detail: '{"--item":"x"}' });
  const rows = auditRows(store.db); assert.match(formatAudit(rows), /"what":"erase"/); assert.match(formatAudit(rows, 'cef'), /^CEF:0\|/); assert.doesNotMatch(formatAudit(rows, 'cef'), /--item/); store.close();
});

test('generated route table is current and container is hardened by inspection', () => {
  assert.match(readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8'), /USER node/);
  assert.match(readFileSync(new URL('../.dockerignore', import.meta.url), 'utf8'), /^eval$/m);
  assert.match(readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8'), /apk upgrade --no-cache/);
  assert.match(readFileSync(new URL('../app/http.js', import.meta.url), 'utf8'), /flag: 'a'/);
  assert.match(readFileSync(new URL('../docs/ROUTE_TABLE.md', import.meta.url), 'utf8'), /Body cap/);
});

test('dependency audit distinguishes a clear report, findings, and an unavailable result', { skip: process.platform === 'win32' }, () => {
  const directory = mkdtempSync(join(tmpdir(), 'sss-dependency-audit-'));
  try {
    writeFileSync(join(directory, 'npm'), '#!/bin/sh\nprintf "%s" "$TEST_AUDIT_JSON"\nexit "$TEST_AUDIT_STATUS"\n', { mode: 0o700 });
    const run = (report, status) => spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/audit-deps.mjs', import.meta.url))], {
      encoding: 'utf8',
      env: { ...process.env, PATH: directory, TEST_AUDIT_JSON: JSON.stringify(report), TEST_AUDIT_STATUS: String(status) },
    });
    const clear = { metadata: { vulnerabilities: { total: 0 } } };
    const findings = { metadata: { vulnerabilities: { total: 3 } } };

    const clearResult = run(clear, 0);
    assert.equal(clearResult.status, 0);
    for (const project of ['ci', 'worker/claudecode', 'worker/codex', 'worker/opencode']) {
      assert.ok(clearResult.stdout.includes(`${project}: dependency audit found no known`), clearResult.stdout);
    }
    assert.equal(run(findings, 1).status, 1);
    for (const result of [run({ error: { code: 'E503' } }, 1), run({}, 0), run(clear, 1)]) {
      assert.equal(result.status, 2);
      assert.match(result.stderr, /inconclusive/i);
      assert.equal(result.stdout, '');
    }
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});
