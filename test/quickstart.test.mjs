import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { run } from '../scripts/quickstart.mjs';

test('quickstart plays the whole story and refuses the author\'s own vote', async () => {
  const lines = [];
  const { steps, codes } = await run({ log: line => lines.push(line) });
  assert.deepEqual(steps, ['see', 'comment', 'spec', 'send', 'approve', 'try', 'self-vote-refused', 'helper-1', 'helper-2']);
  assert.equal(codes.author, 409, 'the author\'s own "it helps" must be refused');
  assert.equal(codes.first, 201);
  assert.equal(codes.second, 201);
  assert.equal(codes.final, 'HELPS');
  assert.ok(lines.some(line => line.includes('REFUSED (409)')));
});

test('npm run quickstart works as a command, offline, and ends with the refusal', () => {
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'scripts/quickstart.mjs', '--no-serve'], {
    cwd: new URL('..', import.meta.url).pathname, encoding: 'utf8', timeout: 120000,
    env: {
      ...process.env,
      HTTP_PROXY: 'http://127.0.0.1:9',
      HTTPS_PROXY: 'http://127.0.0.1:9',
      SSS_PRIVACY_SCREEN: 'on',
      SSS_PRIVACY_MODEL_URL: '',
    },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /SEE .*casey posts/);
  assert.match(result.stdout, /SPEC /);
  assert.match(result.stdout, /fixture builder delivers/);
  assert.match(result.stdout, /casey says "it helps" on their own spec: REFUSED \(409\)/);
  assert.match(result.stdout, /taylor says it helps: counted\. Item is HELPS/);
  assert.equal(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).scripts.quickstart.includes('quickstart.mjs'), true);
});

test('serve mode prints a URL that answers', async () => {
  const { base, close } = await run({ serve: true });
  try {
    assert.equal((await fetch(`${base}/signin`)).status, 200);
  } finally { await close(); }
});
