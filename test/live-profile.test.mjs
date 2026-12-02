import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, chmodSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../core/store.js';
import { Worker } from '../worker/runner.js';
import { killed } from '../worker/control.js';
import { Ledger, priceRate, rateWithSystemText } from '../gateway/ledger.js';
import { providerGateway } from '../gateway/http.js';
import { EffortGateway } from '../gateway/effort.js';
import { QuestGateway } from '../gateway/quest.js';
import { AnalysisGateway } from '../gateway/analysis.js';
import { spawnSync } from 'node:child_process';
import { SYSTEM_PROMPT, builderOutputTokens, build as runBuilder } from '../worker/builder/index.js';
import { ContainerAdapter } from '../worker/container.js';
import { builtInBuilderRegistry } from '../worker/adapter-contract.js';
import { EFFORT_SYSTEM } from '../effort/prompt.js';
import { SPEC_INSTRUCTIONS } from '../effort/spec.js';
import { runReset } from '../deploy/hosted-demo/reset.js';
import { inspectLedger, ledgerGuard } from '../worker/ledger-guard.js';
import { readProviders } from '../provider/config.js';
import {
  HARD_DAY_MICROS, LIVE_BUILDER_OUTPUT_TOKENS, LIVE_TOKENS_PER_RUN, DEFAULT_MODEL, DEFAULT_PRICE, PROVIDER_NAME, KEY_ENV, livePolicy, liveProvider, liveProblems, usdToMicros, apply, verify,
} from '../deploy/hosted-demo/live-profile.js';

const here = new URL('../', import.meta.url).pathname;
const read = path => readFileSync(join(here, path), 'utf8');
const NOON = Date.parse('2026-11-30T12:00:00.000Z');
const RATE = priceRate({ model: DEFAULT_MODEL, ...DEFAULT_PRICE, framingTokens: 0 });
const noDocker = { kill() {}, remove() {}, inspect: () => null };

// One database with a builder run for each named visitor. Each visitor posted their own item; the same leader approved both.
function setup(people, policy) {
  const dir = mkdtempSync(join(tmpdir(), 'sss-live-'));
  const file = join(dir, 'sss.db');
  const store = new Store(file);
  store.registerPerson('leader', { leader: true });
  const runs = {};
  let seq = 0;
  for (const who of people) {
    store.registerPerson(who);
    const item = `item-${who}`;
    const append = event => store.append(item, { ...event, at: new Date(NOON).toISOString() }, { idem: `${item}:${seq++}` });
    append({ type: 'posted', actor: who, rules: 2, original: 'Synthetic live-profile problem.' });
    append({ type: 'specced', actor: who, see_hash: store.read(item).context.seeHash, must: ['Show a note'], how_we_know: ['It shows'], out_of_scope: [] });
    const spec_hash = store.read(item).context.specHash;
    const packet_hash = store.putArtifact(item, JSON.stringify({ specHash: spec_hash }));
    append({ type: 'sent', actor: who, spec_hash, packet_hash });
    append({ type: 'approved', actor: 'leader', spec_hash, packet_hash, reason: 'Live profile test.', cap_usd: 5, quorum: 1, window_minutes: 4320, max_iterations: 1 });
  }
  new Worker(store, { start() {}, status: () => ({ state: 'running' }), stop: () => ({ state: 'stopped' }) }, { clock: () => NOON }).reconcile();
  const ledger = new Ledger(store, { clock: () => NOON, rate: RATE });
  ledger.configure(livePolicy());
  ledger.setPolicy(policy);
  for (const who of people) runs[who] = store.db.prepare('SELECT * FROM runs WHERE item=?').get(`item-${who}`);
  // The stand-in reports the full reserved bound, so what a call costs is what it reserved and the dollars are real.
  const provider = { async complete({ system, messages, maxOutputTokens }) { return { text: '<!doctype html><title>x</title>', usage: { inputTokens: Buffer.byteLength(system) + Buffer.byteLength(messages.map(m => m.content).join('')), outputTokens: maxOutputTokens } }; } };
  const builder = providerGateway(ledger, provider, { system: SYSTEM_PROMPT });
  const effortLedger = new Ledger(store, { clock: () => NOON, rate: rateWithSystemText(RATE, EFFORT_SYSTEM, SPEC_INSTRUCTIONS) });
  const effort = new EffortGateway(effortLedger, async input => ({ output: 'ok', usage: { input_tokens: Buffer.byteLength(input.input), output_tokens: input.max_output_tokens } }), { clock: () => NOON });
  let n = 0;
  const build = (who, bytes = 24_000) => builder.call(ledger.mint(runs[who].id), `b-${n++}`, { model: DEFAULT_MODEL, input: 'x'.repeat(bytes), max_output_tokens: 1024 });
  const ask = (who, bytes = 20_000) => effort.call(who, `e-${n++}`, { model: DEFAULT_MODEL, input: 'x'.repeat(bytes), max_output_tokens: 256 }, `item-${who}`, `job-${n}`);
  return { dir, file, store, ledger, build, ask };
}

test('the live policy is $15 a day, a lifetime cap, a per-person cap, per-run limits, and nothing above the ceiling', () => {
  const policy = livePolicy();
  assert.equal(policy.day_micros, 15_000_000);
  assert.equal(HARD_DAY_MICROS, 15_000_000);
  assert.equal(policy.person_day_micros, 2_000_000);
  assert.equal(policy.global_micros, 100_000_000);
  assert.ok(policy.max_calls_per_run > 0 && policy.max_tokens_per_run > 0);
  assert.ok(policy.timeout_ms < 30_000, 'a model call must time out before the 30 second build deadline');
  assert.equal(livePolicy({ lifetimeMicros: 40_000_000 }).global_micros, 40_000_000);
  assert.throws(() => livePolicy({ dayMicros: 15_000_001 }), /hard ceiling/);
  assert.throws(() => livePolicy({ lifetimeMicros: 1_000_000 }), /lifetime cap/);
  assert.throws(() => livePolicy({ personDayMicros: 16_000_000 }), /person cap/);
  assert.throws(() => livePolicy({ personDayMicros: 0 }), /person cap/);
  assert.equal(usdToMicros('15'), 15_000_000); assert.equal(usdToMicros('0.25'), 250_000); assert.equal(usdToMicros('1.5'), 1_500_000);
  for (const bad of ['-1', '1e3', '1.1234567', '', 'abc', '15.']) assert.throws(() => usdToMicros(bad), /invalid dollar amount/);
});

test('the gateway store accepts the live policy and the provider validates; the key is only a variable name', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sss-live-cfg-'));
  const file = join(dir, 'sss.db');
  const env = { SSS_DB: file };
  new Store(file).close();
  const lines = [];
  apply(['--day-usd', '15', '--person-usd', '2', '--lifetime-usd', '60'], env, line => lines.push(line));
  const stored = readProviders(env);
  assert.deepEqual(stored.defaults, { default: PROVIDER_NAME });
  const entry = stored.providers[0];
  assert.deepEqual(entry, liveProvider());
  assert.equal(entry.apiKeyEnv, KEY_ENV);
  assert.equal(entry.model, DEFAULT_MODEL);
  const text = readFileSync(join(dir, 'sss.providers.json'), 'utf8');
  assert.doesNotMatch(text, /AIza|apiKey"|private_key/);
  assert.equal(verify(env, () => {}), 0);
  assert.match(lines.join('\n'), /day \$15, lifetime \$60, per person per day \$2/);
  // Raising the day cap past the ceiling is refused at apply time.
  assert.throws(() => apply(['--day-usd', '20'], env, () => {}), /hard ceiling/);
  // The model id is configuration.
  apply(['--model', 'gemini-2.5-flash-lite', '--price-in', '100000', '--price-out', '400000'], env, () => {});
  assert.equal(readProviders(env).providers[0].model, 'gemini-2.5-flash-lite');
  assert.deepEqual(readProviders(env).providers[0].price, { inputMicrosPerMillion: 100_000, outputMicrosPerMillion: 400_000 });
});

test('verify fails closed when the policy or provider breaks a rule', () => {
  const good = { policy: livePolicy(), providers: { providers: [liveProvider()], defaults: { default: PROVIDER_NAME } } };
  assert.deepEqual(liveProblems(good), []);
  const messages = bad => liveProblems({ ...good, ...bad }).join(' | ');
  assert.match(messages({ policy: { ...good.policy, day_micros: 20_000_000 } }), /above \$15/);
  assert.match(messages({ policy: { ...good.policy, person_day_micros: undefined } }), /per-person/);
  assert.match(messages({ policy: { ...good.policy, enabled: false } }), /disabled/);
  assert.match(messages({ policy: { ...good.policy, max_calls_per_run: undefined } }), /per-run/);
  assert.match(messages({ policy: { ...good.policy, output_tokens: 2048, max_tokens_per_run: 40_000 } }), /output_tokens differs.*max_tokens_per_run differs/);
  assert.match(messages({ providers: { providers: [{ ...liveProvider(), apiKeyEnv: undefined, serviceAccountFile: '/x.json' }], defaults: { default: PROVIDER_NAME } } }), /express mode/);
  assert.match(messages({ providers: { providers: [{ ...liveProvider(), apiKeyEnv: 'SOME_OTHER_KEY' }], defaults: { default: PROVIDER_NAME } } }), /express mode/);
  assert.match(messages({ providers: { providers: [liveProvider()], defaults: {} } }), /default provider/);
  assert.match(messages({ providers: { providers: [], defaults: {} } }), /not enabled/);
});

test('a builder run is stopped at the per-person cap, a different visitor is not, and Effort spend counts toward the same cap', async () => {
  const { store, ledger, build, ask } = setup(['v1', 'v2'], livePolicy({ personDayMicros: 15_000 }));
  try {
    // One 10 KB build reserves about 5.8k micro-dollars at the Flash-Lite rate, so two fit under 15k and a third doesn't.
    assert.equal((await build('v1', 10_000)).status, 200);
    assert.equal((await build('v1', 10_000)).status, 200);
    const spentByV1 = ledger.personDayMicros('v1', '2026-11-30');
    assert.ok(spentByV1 > 0 && spentByV1 < 15_000, `v1 spent ${spentByV1}`);
    await assert.rejects(build('v1', 10_000), /person daily cap exceeded/);
    // The cap is per person: v2 is untouched, and the day total is shared.
    assert.equal((await build('v2', 10_000)).status, 200);
    assert.equal(ledger.personDayMicros('v2', '2026-11-30') > 0, true);
    // Effort is a different lane but the same person. v1 has little left, so a large ask is refused; v2's ask is fine.
    await assert.rejects(ask('v1', 20_000), error => /person daily cap exceeded/.test(error.message));
    const other = await ask('v2', 2_000);
    assert.ok(other && other.status !== 429, 'a second visitor can still use Effort');
  } finally { store.close(); }
});

test('the $15.00 day cap and the person cap survive a mid-day reset, with the receipts carried across', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sss-live-reset-'));
  const db = join(dir, 'sss.db');
  runReset({ db, init: true });
  const first = new Store(db);
  const policy = livePolicy({ lifetimeMicros: 40_000_000 });
  new Ledger(first).setPolicy(policy);
  const effortLedger = new Ledger(first, { clock: () => NOON, rate: rateWithSystemText(RATE, EFFORT_SYSTEM, SPEC_INSTRUCTIONS) });
  const effort = new EffortGateway(effortLedger, async () => ({ output: 'ok', usage: { input_tokens: 10, output_tokens: 10 } }), { clock: () => NOON });
  await effort.call('visitor', 'carry-1', { model: DEFAULT_MODEL, input: 'x'.repeat(2000), max_output_tokens: 256 }, 'item-a', 'job-a');
  const before = new Ledger(first).personDayMicros('visitor', '2026-11-30');
  assert.ok(before > 0);
  first.close();
  const result = runReset({ db, force: true, now: () => new Date('2026-11-30T13:00:00Z') });
  assert.equal(result.done, true);
  const after = new Store(db);
  try {
    const ledger = new Ledger(after);
    assert.deepEqual(ledger.policy(), policy, 'the policy, including the $15 day cap and the per-person cap, is carried through the reset');
    assert.equal(ledger.personDayMicros('visitor', '2026-11-30'), before, 'the person\'s day total is carried');
    assert.equal(ledger.allMeteredReceipts().length, 1);
  } finally { after.close(); }
});

test('the ledger guard stays quiet on a healthy ledger and latches the kill switch on an anomaly', async () => {
  const { store, ledger, build, file } = setup(['v1'], livePolicy({ personDayMicros: 2_000_000 }));
  try {
    await build('v1');
    assert.deepEqual(inspectLedger(store, { now: NOON }), []);
    assert.equal((await ledgerGuard(store, { now: NOON, docker: noDocker })).stopped, false);
    assert.equal(killed(store), false);

    // A tampered receipt fails the ledger's own seal check, so its totals can't be trusted.
    store.db.prepare('UPDATE gateway_receipts SET charged_micros=charged_micros+1').run();
    assert.deepEqual(inspectLedger(store, { now: NOON }), ['ledger failed verification']);
    const result = await ledgerGuard(store, { now: NOON, docker: noDocker });
    assert.equal(result.stopped, true);
    assert.equal(killed(store), true);
    assert.equal(existsSync(`${file}.kill`), true);
    assert.ok(store.db.prepare("SELECT 1 FROM worker_history WHERE action LIKE 'ledger.guard.stop:%'").get());
    // It does not stop twice for the same latch.
    assert.equal((await ledgerGuard(store, { now: NOON, docker: noDocker })).alreadyStopped, true);
    assert.ok(ledger);
  } finally { store.close(); }
});

test('the ledger guard latches when a cap is somehow already exceeded', async () => {
  const { store, ask } = setup(['v1'], livePolicy({ personDayMicros: 2_000_000 }));
  try {
    await ask('v1', 2_000);
    assert.deepEqual(inspectLedger(store, { now: NOON }), []);
    // A policy tightened below what the day already holds is an overrun the guard must report, not hide.
    new Ledger(store).setPolicy(livePolicy({ dayMicros: 10, lifetimeMicros: 10, personDayMicros: 5 }));
    assert.deepEqual(inspectLedger(store, { now: NOON }).sort(), ['day cap exceeded', 'lifetime cap exceeded', 'person daily cap exceeded']);
    assert.equal((await ledgerGuard(store, { now: NOON, docker: noDocker })).stopped, true);
  } finally { store.close(); }
});

// The deploy files are part of the guarantee: the web app must not be able to reach a model, and only the gateway holds the key.
test('compose.live.yaml gives the app no key, no provider flag, no fixture flag, no Docker socket and no worker', () => {
  const compose = read('deploy/hosted-demo/compose.live.yaml').replace(/^\s*#.*$/gm, '');
  assert.doesNotMatch(compose, /VERTEX_API_KEY|env_file|docker\.sock|--fixture|--enable-effort|--effort-provider|--quest-provider|--analysis-provider|--enable-quest-model/);
  assert.doesNotMatch(compose, /^\s{2}worker:/m);
  assert.match(compose, /SSS_DEMO_LIVE: "1"/);
  assert.match(compose, /\$\{SSS_DATA_DIR:-\/var\/lib\/sss-live\}:\/data/);
  assert.match(compose, /read_only: true/);
  assert.match(compose, /cap_drop: \[ALL\]/);
  assert.doesNotMatch(compose, /^\s+ports:/m, 'nothing is published to the host');
});

test('live compose fronts the bundle listener with its own second quick tunnel and tells the app its public URL', () => {
  const compose = read('deploy/hosted-demo/compose.live.yaml').replace(/^\s*#.*$/gm, '');
  assert.match(compose, /--bundle-port", "8081", "--bundle-public-url", "\$\{SSS_BUNDLE_ORIGIN:-https:\/\/bundle-tunnel-not-ready\.invalid\}"/);
  assert.match(compose, /cloudflared-bundle:[\s\S]*"--metrics", "127\.0\.0\.1:20242", "--url", "http:\/\/localhost:8081"/);
  assert.doesNotMatch(compose, /20241[\s\S]*localhost:8081[\s\S]*20242/, 'the first tunnel never points at the bundle listener');
  const script = read('deploy/hosted-demo/demo.sh');
  assert.match(script, /SSS_ORIGIN_KEY=SSS_BUNDLE_ORIGIN/);
  assert.match(script, /bundle \(try\) address: /);
});

test('only the gateway unit reads the key file; the worker and watchdog have none, and the worker is the only one with the docker group besides the watchdog', () => {
  const units = name => read(`deploy/hosted-demo/systemd/${name}`);
  const gateway = units('sss-live-gateway.service');
  assert.match(gateway, /EnvironmentFile=\/etc\/see-spec-send\/gateway\.env/);
  assert.match(gateway, /gateway serve --socket \S+ --name vertex-live --with-effort --effort-provider vertex-live/);
  assert.match(gateway, /ExecStartPre=.*live-profile\.js verify/);
  assert.doesNotMatch(gateway, /SupplementaryGroups/);
  for (const name of ['sss-live-worker.service', 'sss-live-watchdog.service', 'sss-live.target']) {
    const text = units(name);
    assert.doesNotMatch(text.replace(/^#.*$/gm, ''), /gateway\.env|EnvironmentFile|VERTEX_API_KEY/, `${name} must not see the key`);
  }
  assert.match(units('sss-live-worker.service'), /worker --builder container --gateway-socket \S+ --builder-root/);
  assert.match(units('sss-live-watchdog.service'), /watchdog --ledger-guard/);
  assert.match(units('sss-live.target'), /sss-live-gateway\.service sss-live-worker\.service sss-live-watchdog\.service/);
});

test('demo.sh knows live mode, a one-command rollback and the reset stops the host units around the swap', () => {
  const script = read('deploy/hosted-demo/demo.sh');
  assert.match(script, /SSS_MODE=live/);
  assert.match(script, /rollback-fixture\)/);
  assert.match(script, /systemctl stop sss-live\.target/);
  assert.match(script, /live_units stop\n\s+\$C stop \$RESET_SERVICES/);
  assert.match(script, /compose\.live\.yaml/);
});

test('the builder image pin is a multi-arch node:22-alpine digest and the check script covers arm64', () => {
  assert.match(read('worker/builder-image.digest').trim(), /^node:22-alpine@sha256:[a-f0-9]{64}$/);
  const script = read('deploy/hosted-demo/check-builder-arch.sh');
  assert.match(script, /linux\/arm64/);
  assert.match(script, /imagetools inspect/);
});

test('the live banner tells visitors their text goes to a real model', () => {
  const http = read('app/http.js');
  assert.match(http, /DEMO_BANNER_LIVE_TEXT = .*Gemini/);
  assert.match(http, /SSS_DEMO_LIVE === '1'/);
});

test('the per-person cap also guards the Quest and analysis lanes, and only counts the same UTC day', async () => {
  const { store, ledger, build, ask } = setup(['v1'], livePolicy({ personDayMicros: 1_000 }));
  try {
    const usage = input => ({ input_tokens: Buffer.byteLength(input.input), output_tokens: input.max_output_tokens });
    const quest = new QuestGateway(new Ledger(store, { clock: () => NOON, rate: RATE }), async input => ({ output: 'ok', usage: usage(input) }), { clock: () => NOON });
    await assert.rejects(quest.call('v1', 'q-1', { model: DEFAULT_MODEL, input: 'x'.repeat(4000), max_output_tokens: 256 }), /person daily cap exceeded/);
    const analysis = new AnalysisGateway(new Ledger(store, { clock: () => NOON, rate: RATE }), async input => ({ output: 'ok', usage: usage(input) }), { clock: () => NOON });
    await assert.rejects(analysis.ask('v1', 'a-1', { p: 'small' }), /person daily cap exceeded/);
    await assert.rejects(ask('v1', 4_000), /person daily cap exceeded/);
    await assert.rejects(build('v1', 4_000), /person daily cap exceeded/);
    assert.equal(ledger.personDayMicros('v1', '2026-11-30'), 0);
  } finally { store.close(); }
});

test('yesterday\'s spend does not count against today\'s person cap, in any lane', async () => {
  const { store, ledger } = setup(['v1'], livePolicy({ personDayMicros: 2_000_000 }));
  try {
    const yesterday = NOON - 86_400_000;
    const prev = new Ledger(store, { clock: () => yesterday, rate: RATE });
    const usage = input => ({ input_tokens: Buffer.byteLength(input.input), output_tokens: input.max_output_tokens });
    const run = store.db.prepare('SELECT * FROM runs WHERE item=?').get('item-v1');
    await providerGateway(prev, { async complete({ system, messages, maxOutputTokens }) { return { text: '<!doctype html><title>x</title>', usage: { inputTokens: Buffer.byteLength(system) + Buffer.byteLength(messages.map(m => m.content).join('')), outputTokens: maxOutputTokens } }; } }, { system: SYSTEM_PROMPT })
      .call(prev.mint(run.id), 'old-b', { model: DEFAULT_MODEL, input: 'x'.repeat(5000), max_output_tokens: 1024 });
    const effortOld = new EffortGateway(new Ledger(store, { clock: () => yesterday, rate: rateWithSystemText(RATE, EFFORT_SYSTEM, SPEC_INSTRUCTIONS) }), async input => ({ output: 'ok', usage: usage(input) }), { clock: () => yesterday });
    await effortOld.call('v1', 'old-e', { model: DEFAULT_MODEL, input: 'x'.repeat(3000), max_output_tokens: 256 }, 'item-v1', 'job-old');
    assert.ok(ledger.personDayMicros('v1', '2026-11-29') > 0);
    assert.equal(ledger.personDayMicros('v1', '2026-11-30'), 0);
  } finally { store.close(); }
});

test('watchdog --ledger-guard from the real CLI latches the kill switch on a tampered ledger, and plain watchdog does not look', async () => {
  const { store, build, file } = setup(['v1'], livePolicy());
  await build('v1', 2_000);
  store.db.prepare('UPDATE gateway_receipts SET charged_micros=charged_micros+1').run();
  store.close();
  const cli = (...args) => spawnSync(process.execPath, [join(here, 'cli.js'), ...args], { env: { ...process.env, SSS_DB: file, NODE_NO_WARNINGS: '1' }, encoding: 'utf8' });
  const plain = cli('watchdog');
  assert.equal(plain.status, 0, plain.stderr);
  assert.doesNotMatch(plain.stdout, /ledgerGuard/);
  assert.equal(existsSync(`${file}.kill`), false);
  const guarded = cli('watchdog', '--ledger-guard');
  assert.equal(guarded.status, 0, guarded.stderr);
  const out = JSON.parse(guarded.stdout.trim().split('\n').pop());
  assert.equal(out.ledgerGuard.stopped, true);
  assert.deepEqual(out.ledgerGuard.reasons, ['ledger failed verification']);
  assert.equal(existsSync(`${file}.kill`), true);
});

test('check-builder-arch.sh defaults to arm64 and fails when the manifest list has no such variant', () => {
  const bin = mkdtempSync(join(tmpdir(), 'sss-fakedocker-'));
  // The script also pulls and runs the image when the host matches the wanted platform (a real aarch64 host does). The fake
  // answers each docker subcommand, so the test behaves the same on x86_64 and aarch64 hosts.
  const fake = platforms => { writeFileSync(join(bin, 'docker'), `#!/bin/sh\ncase "$1" in\n  buildx) ${platforms.map(p => `echo "  Platform:    ${p}"`).join('; ')} ;;\n  pull) ;;\n  run) echo aarch64 ;;\nesac\n`); chmodSync(join(bin, 'docker'), 0o755); };
  // Pretend to be the aarch64 VM on every host, so the pull-and-run branch is exercised the same way everywhere.
  writeFileSync(join(bin, 'uname'), '#!/bin/sh\necho aarch64\n'); chmodSync(join(bin, 'uname'), 0o755);
  const run = () => spawnSync('sh', [join(here, 'deploy/hosted-demo/check-builder-arch.sh')], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, encoding: 'utf8' });
  fake(['linux/amd64', 'linux/arm64/v8']);
  const ok = run();
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /builder image ok for linux\/arm64/);
  fake(['linux/amd64']);
  const bad = run();
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /no linux\/arm64 variant/);
});

// ---- Builder output size (Nov 30, 2026): at 1,024 tokens the real model was cut off mid-CSS on the try and the repair. ----

test('the live policy lets a builder call ask for 8192 output tokens, and the worker unit asks for exactly that', () => {
  assert.equal(LIVE_BUILDER_OUTPUT_TOKENS, 8192);
  assert.equal(livePolicy().output_tokens, 8192);
  const unit = read('deploy/hosted-demo/systemd/sss-live-worker.service');
  assert.match(unit, new RegExp(`--builder-max-output ${LIVE_BUILDER_OUTPUT_TOKENS}\\b`));
});

test('two worst-case builder attempts (try plus repair) fit the per-run token limit, and stay far under a $0.25 run cap', async () => {
  assert.equal(livePolicy().max_tokens_per_run, LIVE_TOKENS_PER_RUN);
  const { store, ledger, file } = setup(['v1'], livePolicy());
  try {
    const run = store.db.prepare('SELECT * FROM runs WHERE item=?').get('item-v1');
    const provider = { async complete({ system, messages, maxOutputTokens }) { return { text: '<!doctype html><title>x</title>', usage: { inputTokens: Buffer.byteLength(system) + Buffer.byteLength(messages.map(m => m.content).join('')), outputTokens: maxOutputTokens } }; } };
    const gateway = providerGateway(ledger, provider, { system: SYSTEM_PROMPT });
    const call = key => gateway.call(ledger.mint(run.id), key, { model: DEFAULT_MODEL, input: 'x'.repeat(24_576), max_output_tokens: 8192 });
    await call('big-1'); await call('big-2');
    const receipts = ledger.receipts();
    const total = receipts.reduce((sum, row) => sum + row.charged_micros, 0);
    assert.ok(total < 250_000, `two worst-case calls cost ${total} micros`);
    assert.ok(total > 2 * 8192 * 2.5 - 1, 'the output hold is really counted');
    // One more output-sized call can never slip in on top: the per-run limit holds.
    await assert.rejects(call('big-3'), /run (token|call) limit exceeded/);
    // And an ask above the policy's per-call output limit is refused.
    await assert.rejects(gateway.call(ledger.mint(run.id), 'too-big', { model: DEFAULT_MODEL, input: 'x', max_output_tokens: 8193 }), /output token limit/);
  } finally { store.close(); }
});

test('builderOutputTokens accepts only whole numbers from 1 through 16384 and otherwise keeps the 1024 default', () => {
  assert.equal(builderOutputTokens(undefined), 1024);
  assert.equal(builderOutputTokens('8192'), 8192);
  assert.equal(builderOutputTokens('16384'), 16384);
  for (const bad of ['', '0', '16385', '-1', '1e3', '8192.5', 'abc', ' 8192', '99999999']) assert.equal(builderOutputTokens(bad), 1024, bad);
});

test('the container passes the output size to the builder only when the worker was told one', () => {
  const dockerArgs = extras => {
    const store = new Store(); const dir = mkdtempSync(join(tmpdir(), 'sss-ca-')); const image = join(dir, 'image');
    writeFileSync(image, 'node:22-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a\n');
    const adapter = new ContainerAdapter(store, { root: dir, gatewaySocket: join(dir, 'g.sock'), imageFile: image, ...extras });
    const args = adapter.dockerArgs({ container_name: 'n' }, { spec: 's', out: 'o' }, 't');
    store.close(); return args;
  };
  assert.equal(dockerArgs({}).some(arg => arg.startsWith('SSS_BUILDER_MAX_OUTPUT')), false);
  const args = dockerArgs({ maxOutputTokens: 8192 });
  assert.equal(args[args.indexOf('SSS_BUILDER_MAX_OUTPUT=8192') - 1], '--env');
  for (const bad of [0, 16385, 1.5, '8192']) assert.throws(() => dockerArgs({ maxOutputTokens: bad }), /whole number/);
});

test('the worker command line carries --builder-max-output through to the container adapter', () => {
  assert.match(read('cli.js'), /requestedOutput \? \{ maxOutputTokens: Number\(requestedOutput\) \} : \{\}/);
  assert.match(read('cli.js'), /--builder-max-output exceeds the stored gateway output token policy/);
});

test('the builder registry accepts the output size the worker command passes for the container builder, and nothing else new', () => {
  const store = new Store(); const dir = mkdtempSync(join(tmpdir(), 'sss-reg-'));
  try {
    const select = options => builtInBuilderRegistry(store).select('container', { capabilities: ['approved_spec', 'static_html'] }, { gatewaySocket: join(dir, 'g.sock'), root: dir, ...options });
    assert.equal(select({ maxOutputTokens: 8192 }).maxOutputTokens, 8192);
    assert.throws(() => select({ somethingElse: 1 }), /unsupported container option/);
  } finally { store.close(); }
});

test('the builder sends its configured output size to the gateway, and its prompt tells the model to stay small', async () => {
  assert.match(SYSTEM_PROMPT, /minimal CSS/);
  assert.match(SYSTEM_PROMPT, /under 8 KB/);
  assert.match(SYSTEM_PROMPT, /working content first/);
  const { createServer } = await import('node:http');
  const dir = mkdtempSync(join(tmpdir(), 'sss-bo-')); const socket = join(dir, 's.sock'); const seen = [];
  const server = createServer((req, res) => { const chunks = []; req.on('data', c => chunks.push(c)); req.on('end', () => { seen.push(JSON.parse(Buffer.concat(chunks))); res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ output: seen.length === 3 ? 'cut off mid-CSS' : '<!doctype html><title>t</title><p>ok</p>' })); }); });
  await new Promise(resolve => server.listen(socket, resolve));
  try {
    writeFileSync(join(dir, 'spec.json'), JSON.stringify({ must: ['a'], how_we_know: ['b'], out_of_scope: [] }));
    await runBuilder({ specPath: join(dir, 'spec.json'), outputPath: join(dir, 'a.html'), socket, token: 't', maxOutputTokens: 8192 });
    await runBuilder({ specPath: join(dir, 'spec.json'), outputPath: join(dir, 'b.html'), socket, token: 't' });
    assert.deepEqual(seen.map(body => body.max_output_tokens), [8192, 1024]);
    // The third request gets a truncated page, so the repair (fourth) must ask for the same configured size.
    await runBuilder({ specPath: join(dir, 'spec.json'), outputPath: join(dir, 'c.html'), socket, token: 't', maxOutputTokens: 8192 });
    assert.deepEqual(seen.slice(2).map(body => body.max_output_tokens), [8192, 8192]);
  } finally { server.close(); }
});

test('the backup unit and the live units point at the live data folder, not the fixture volume', () => {
  const unit = read('deploy/hosted-demo/systemd/sss-live-backup.service');
  assert.match(unit, /^User=ubuntu$/m);
  assert.match(unit, /\/var\/lib\/sss-live\b/);
  assert.match(unit, /SSS_BACKUP_DIR=\/var\/backups\/sss-live\b/);
  assert.doesNotMatch(unit, /sss-demo\.service|\/var\/lib\/docker/);
  assert.match(read('deploy/hosted-demo/systemd/sss-live-backup.timer'), /Unit=sss-live-backup\.service/);
});
