// The open demo's configuration: limits live in the sealed gateway policy, the profile tool writes and checks them, the server
// refuses to start without them, and the deploy files carry the switch. No network; the server refusal runs the real CLI.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Store } from '../core/store.js';
import { Ledger, OPEN_DOOR_KEYS } from '../gateway/ledger.js';
import { HARD_DAY_MICROS, DEFAULT_OPEN, PROVIDER_NAME, livePolicy, liveProvider, liveProblems, openLimits, apply, verify } from '../deploy/hosted-demo/live-profile.js';

const here = new URL('../', import.meta.url).pathname;
const read = path => readFileSync(join(here, path), 'utf8');
const good = open => ({ policy: livePolicy({ open }), providers: { providers: [liveProvider()], defaults: { default: PROVIDER_NAME } } });

test('the proposed open-door numbers: $0.50 a visitor, $1.50 a network, 15 builds an hour, and the $15 day cap stays the ceiling', () => {
  const policy = livePolicy({ open: {} });
  assert.equal(policy.visitor_day_micros, 500_000);
  assert.equal(policy.network_day_micros, 1_500_000);
  assert.equal(policy.open_builds_per_hour, 15);
  assert.equal(policy.visitor_builds_per_day, 3);
  assert.equal(policy.network_builds_per_day, 6);
  assert.equal(policy.open_visitors_per_day, 300);
  assert.equal(policy.open_visitors_per_network_day, 6);
  assert.equal(policy.day_micros, HARD_DAY_MICROS);
  assert.deepEqual(OPEN_DOOR_KEYS.slice().sort(), Object.keys(policy).filter(key => OPEN_DOOR_KEYS.includes(key)).sort());
  assert.deepEqual(livePolicy(), livePolicy({ open: null }), 'without the open switch the policy has none of these keys');
  assert.equal(OPEN_DOOR_KEYS.some(key => key in livePolicy()), false);
  assert.throws(() => livePolicy({ dayMicros: 15_000_001, open: {} }), /hard ceiling/);
});

test('the open-door limits are checked against each other and against the day cap', () => {
  assert.throws(() => openLimits({ visitorDayMicros: 2_000_000, networkDayMicros: 1_500_000 }), /visitor share must be no more than the network share/);
  assert.throws(() => openLimits({ networkDayMicros: 16_000_000, visitorDayMicros: 500_000 }), /network share must be no more than the day cap/);
  assert.throws(() => openLimits({ visitorBuildsPerDay: 7 }), /visitor builds must be no more than network builds/);
  for (const key of Object.keys(DEFAULT_OPEN)) { assert.throws(() => openLimits({ [key]: 0 }), /positive whole number/, key); assert.throws(() => openLimits({ [key]: 1.5 }), /positive whole number/, key); }
  assert.throws(() => livePolicy({ dayMicros: 1_000_000, personDayMicros: 500_000, open: { networkDayMicros: 1_500_000 } }), /network share must be no more than the day cap/);
});

test('the gateway store accepts the open-door keys and keeps them sealed in the policy', () => {
  const store = new Store();
  try {
    const ledger = new Ledger(store);
    ledger.configure(livePolicy({ open: {} }));
    assert.deepEqual(ledger.policy(), livePolicy({ open: {} }));
    assert.throws(() => ledger.setPolicy({ ...livePolicy({ open: {} }), visitor_day_micros: -1 }), /invalid per-run limit/);
    assert.throws(() => ledger.setPolicy({ ...livePolicy({ open: {} }), made_up_limit: 1 }), /invalid gateway policy keys/);
  } finally { store.close(); }
});

test('verify demands the open-door limits when the open demo is on, and rejects a partial or inconsistent set always', () => {
  assert.deepEqual(liveProblems(good(undefined)), [], 'a closed profile is valid while the open demo is off');
  assert.deepEqual(liveProblems({ ...good({}), open: true }), []);
  assert.match(liveProblems({ ...good(undefined), open: true }).join('|'), /open demo limit visitor_day_micros is not set/);
  const partial = good({}); delete partial.policy.network_day_micros;
  assert.match(liveProblems(partial).join('|'), /open demo limit network_day_micros is not set/, 'a partial set is wrong even when the open demo is off');
  const upside = good({}); upside.policy.visitor_day_micros = upside.policy.network_day_micros + 1;
  assert.match(liveProblems(upside).join('|'), /visitor share is above the network share/);
  const wide = good({}); wide.policy.network_day_micros = wide.policy.day_micros + 1;
  assert.match(liveProblems(wide).join('|'), /network share is above the day cap/);
  const builds = good({}); builds.policy.visitor_builds_per_day = builds.policy.network_builds_per_day + 1;
  assert.match(liveProblems(builds).join('|'), /visitor builds are above the network builds/);
});

test('apply --open writes the limits (flags override the defaults), verify checks them, and apply without --open removes them', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sss-open-cfg-'));
  const env = { SSS_DB: join(dir, 'sss.db') };
  new Store(env.SSS_DB).close();
  const lines = [];
  apply(['--open', 'yes', '--visitor-usd', '0.40', '--network-usd', '1.2', '--builds-per-hour', '9', '--visitor-builds', '2', '--network-builds', '4', '--visitors-per-day', '120', '--visitors-per-network', '3'], env, line => lines.push(line));
  assert.match(lines.join('\n'), /open demo: per visitor \$0\.4, per network \$1\.2, 9 builds an hour/);
  const store = new Store(env.SSS_DB);
  const policy = new Ledger(store).policy(); store.close();
  assert.deepEqual([policy.visitor_day_micros, policy.network_day_micros, policy.open_builds_per_hour, policy.visitor_builds_per_day, policy.network_builds_per_day, policy.open_visitors_per_day, policy.open_visitors_per_network_day],
    [400_000, 1_200_000, 9, 2, 4, 120, 3]);
  assert.equal(verify({ ...env, SSS_DEMO_OPEN: '1' }, () => {}), 0);
  assert.throws(() => apply(['--open', 'yes', '--visitor-usd', '5', '--network-usd', '1'], env, () => {}), /visitor share/);
  apply([], env, () => {});
  const again = new Store(env.SSS_DB); const plain = new Ledger(again).policy(); again.close();
  assert.equal(OPEN_DOOR_KEYS.some(key => key in plain), false);
  assert.equal(verify(env, () => {}), 0, 'closed is a valid profile');
  assert.equal(verify({ ...env, SSS_DEMO_OPEN: '1' }, () => {}), 1, 'but not one the open demo may run on');
});

test('the server refuses to start the open demo without the limits in the policy, and says how to add them', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sss-open-serve-'));
  const db = join(dir, 'sss.db');
  const store = new Store(db); new Ledger(store).configure(livePolicy()); store.close();
  for (const extra of [{ args: ['--open-demo'], env: {} }, { args: [], env: { SSS_DEMO_OPEN: '1' } }]) {
    const run = spawnSync(process.execPath, ['cli.js', 'serve', '--port', '0', '--origin', 'http://127.0.0.1:1', '--insecure-cookies', ...extra.args], { cwd: here, env: { PATH: process.env.PATH, SSS_DB: db, ...extra.env }, encoding: 'utf8', timeout: 20_000 });
    assert.equal(run.status, 1, run.stdout + run.stderr);
    assert.match(run.stderr, /refused: the open demo needs these gateway policy limits: visitor_day_micros, network_day_micros/);
    assert.match(run.stderr, /live-profile\.js apply --open/);
  }
});

test('the deploy files carry the switch: off by default, in the live compose only, documented in demo.env.example', () => {
  const compose = read('deploy/hosted-demo/compose.live.yaml');
  assert.match(compose, /SSS_DEMO_OPEN: "\$\{SSS_DEMO_OPEN:-0\}"/);
  assert.doesNotMatch(read('deploy/hosted-demo/compose.yaml') + read('deploy/hosted-demo/compose.quicktunnel.yaml'), /SSS_DEMO_OPEN/, 'fixture mode never opens');
  assert.match(read('deploy/hosted-demo/demo.env.example'), /# SSS_DEMO_OPEN=1/);
  assert.doesNotMatch(compose, /VERTEX_API_KEY|env_file/, 'the open switch adds no key to the app');
  assert.match(read('Dockerfile'), /ENTRYPOINT .*--trusted-proxy/, 'the app container reads the visitor address from the proxy, so networks are counted by visitor');
});
