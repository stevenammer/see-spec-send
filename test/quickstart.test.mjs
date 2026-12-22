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

test('the date-change room plays offline: author and approver are both refused, two other reps count', async () => {
  const { steps, codes, users, leader } = await run({ scenario: 'date-change' });
  assert.deepEqual(steps, ['see', 'comment', 'spec', 'send', 'approve', 'try', 'self-vote-refused', 'approver-vote-refused', 'helper-1', 'helper-2']);
  assert.equal(codes.author, 409, 'the spec author cannot vote on the outcome');
  assert.equal(codes.approver, 409, 'the approver cannot vote on the outcome');
  assert.equal(codes.final, 'HELPS');
  assert.equal(leader, 'lee');
  assert.ok(users.includes('dana'));
});

test('npm run quickstart -- --scenario date-change works as a command, offline', () => {
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'scripts/quickstart.mjs', '--no-serve', '--scenario', 'date-change'], {
    cwd: new URL('..', import.meta.url).pathname, encoding: 'utf8', timeout: 120000,
    env: { ...process.env, HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9' },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /dana posts: "The AI greeter has no approved answer for date changes/);
  assert.match(result.stdout, /lee says "it helps" on a try they approved: REFUSED \(409\)/);
  assert.match(result.stdout, /rosa says it helps: counted\. Item is HELPS/);
});

test('an unknown scenario fails with the list of real ones', async () => {
  await assert.rejects(run({ scenario: 'nope' }), /Try: refund, date-change/);
});
