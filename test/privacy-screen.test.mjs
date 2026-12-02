import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { detect, redactFormats, luhn, ibanValid, abaChecksum, parseVerdict, privacyConfig, PrivacyScreen, PrivacyHold, guardProvider, messagesText } from '../provider/privacy.js';
import { stubFetch, evaluate, loadSet } from '../scripts/eval-privacy.mjs';
import { measure, percentile } from '../scripts/privacy-latency.mjs';
import { Gateway, ChatGateway, createGatewayServer, providerGateway } from '../gateway/http.js';
import { EffortGateway } from '../gateway/effort.js';
import { providerFor, saveProviders } from '../provider/config.js';
import { fixtureProvider, fixtureChatProvider } from '../gateway/fixture.js';
import { fixture } from './helpers/gateway-fixture.mjs';
import { Store } from '../core/store.js';
import { Ledger, fixturePolicy } from '../gateway/ledger.js';
import { EffortWorker } from '../app/effort.js';

const cats = text => [...new Set(detect(text).map(s => s.category))].sort();
const CONFIG = { enabled: true, url: 'http://local.invalid/v1', model: 'qwen3.5-4b', timeoutMs: 1000, allowConfirm: true };
const verdict = (value) => async () => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: typeof value === 'string' ? value : JSON.stringify(value) } }] }) });
const makeScreen = (fetchImpl, config = CONFIG, logs = []) => new PrivacyScreen(config, { fetchImpl, log: entry => logs.push(entry) });
const CLEAN = JSON.stringify({ private: false, findings: [] });

test('format detectors: each category fires on a real shape', () => {
  assert.deepEqual(cats('card 4111 1111 1111 1111'), ['card_number']);
  assert.deepEqual(cats('ssn 219-09-9999'), ['ssn']);
  assert.deepEqual(cats('the social security number is 078051120'), ['ssn']);
  assert.deepEqual(cats('call 407-867-5309'), ['phone']);
  assert.deepEqual(cats('call +44 20 7946 0958'), ['phone']);
  assert.deepEqual(cats('mail a.person@harborview.com'), ['email']);
  assert.deepEqual(cats('at 1427 Magnolia Ridge Drive'), ['street_address']);
  assert.deepEqual(cats('PO Box 4471'), ['street_address']);
  assert.deepEqual(cats('key AKIAIOSFODNN7EXAMPLE'), ['api_key']);
  assert.deepEqual(cats('the password is Tr0ub4dor&3'), ['api_key']);
  assert.deepEqual(cats('IBAN GB82 WEST 1234 5698 7654 32'), ['bank_account']);
  assert.deepEqual(cats('routing number 021000021'), ['bank_account']);
  assert.deepEqual(cats('account number 483920117'), ['bank_account']);
  assert.deepEqual(cats('DOB 03/14/1987'), ['date_of_birth']);
});

test('format detectors: look-alikes and reserved fiction pass', () => {
  assert.deepEqual(cats('card 4111 1111 1111 1112'), [], 'a failed Luhn check is not a card');
  assert.deepEqual(cats('numbers 000-12-3456 and 666-12-3456 and 900-12-3456'), []);
  assert.deepEqual(cats('call 555-0142 or (407) 555-0143'), [], 'the 555-01xx fiction block passes');
  assert.deepEqual(cats('write demo@example.com and a@b.test and c@x.invalid'), [], 'reserved domains pass');
  assert.deepEqual(cats('IBAN GB82 WEST 1234 5698 7654 33'), [], 'a failed mod 97 check is not an IBAN');
  assert.deepEqual(cats('routing number 021000022'), [], 'a failed ABA checksum is not a routing number');
  assert.deepEqual(cats('the deadline is 2027-03-01'), [], 'a date without a birth word is not a birthday');
  assert.deepEqual(cats('commit 4f9c2d7a1b3e5f60718293a4b5c6d7e8f9a0b1c2'), [], 'a hex hash is not a key');
  assert.deepEqual(cats('the password is required'), [], 'a word after "password is" is not a secret');
  assert.ok(luhn('4111111111111111') && !luhn('4111111111111112'));
  assert.ok(ibanValid('GB82WEST12345698765432') && abaChecksum('021000021'));
});

test('format detectors: spans point at the match, outermost wins', () => {
  const text = 'ssn 219-09-9999 ok';
  const [span] = detect(text);
  assert.equal(text.slice(span.start, span.end), '219-09-9999');
  assert.equal(detect('card 4111 1111 1111 1111').length, 1, 'a card is not also reported as a phone or date');
});

test('format title redaction uses the same detector categories without asking a model', () => {
  const title = redactFormats('Email a.person@harborview.com, call 407-867-5309, DOB 03/14/1987');
  assert.equal(title, 'Email [email redacted], call [phone redacted], DOB [date_of_birth redacted]');
  assert.equal(redactFormats('demo@example.com stays visible'), 'demo@example.com stays visible');
});

test('model verdicts: only a strict, grounded verdict counts', () => {
  const text = 'The Hendricks account owes forty thousand.';
  const ok = parseVerdict(JSON.stringify({ private: true, findings: [{ category: 'customer_account', span: 'Hendricks account owes forty thousand' }] }), text);
  assert.equal(ok.ok, true); assert.equal(text.slice(ok.findings[0].start, ok.findings[0].end), 'Hendricks account owes forty thousand');
  assert.deepEqual(parseVerdict(CLEAN, text), { ok: true, findings: [] });
  assert.equal(parseVerdict(`Sure! ${CLEAN}`, text).ok, true, 'text around the JSON object is tolerated');
  for (const bad of ['not json', '', '{}', '{"private":"yes","findings":[]}', '{"private":true,"findings":[]}',
    '{"private":false,"findings":[{"category":"customer_account","span":"Hendricks"}]}',
    '{"private":true,"findings":[{"category":"made_up","span":"Hendricks"}]}',
    '{"private":true,"findings":[{"category":"customer_account","span":"Nobody Said This"}]}',
    '{"private":true,"findings":[{"category":"customer_account","span":""}]}',
    '{"private":true,"findings":"all of it"}']) assert.equal(parseVerdict(bad, text).ok, false, bad);
  assert.equal(parseVerdict(undefined, text).ok, false);
});

test('configuration: off by default, on for the live profile, explicit off wins, bad values refuse', () => {
  assert.equal(privacyConfig({}).enabled, false);
  assert.equal(privacyConfig({ SSS_PRIVACY_SCREEN: 'off', SSS_MODE: 'live' }).enabled, false);
  assert.throws(() => privacyConfig({ SSS_MODE: 'live' }), /SSS_PRIVACY_MODEL_URL is not set/, 'live without a model URL refuses rather than running unscreened');
  assert.throws(() => privacyConfig({ SSS_DEMO_LIVE: '1' }), /SSS_PRIVACY_MODEL_URL/);
  const live = privacyConfig({ SSS_MODE: 'live', SSS_PRIVACY_MODEL_URL: 'http://PRIVACY_MODEL_HOST:18089/v1/' });
  assert.deepEqual([live.enabled, live.url, live.timeoutMs, live.slotId, live.allowConfirm], [true, 'http://PRIVACY_MODEL_HOST:18089/v1', 20_000, 0, true]);
  const elsewhere = privacyConfig({ SSS_PRIVACY_SCREEN: 'on', SSS_PRIVACY_MODEL_URL: 'http://x.invalid/v1' });
  assert.equal(elsewhere.allowConfirm, false, 'confirming made-up text is off outside the live demo unless asked');
  assert.equal(privacyConfig({ SSS_PRIVACY_SCREEN: 'on', SSS_PRIVACY_MODEL_URL: 'http://x.invalid/v1', SSS_PRIVACY_CONFIRM_FICTIONAL: 'on' }).allowConfirm, true);
  assert.equal(privacyConfig({ SSS_PRIVACY_SCREEN: 'on', SSS_PRIVACY_MODEL_URL: 'http://x.invalid/v1', SSS_PRIVACY_TIMEOUT_MS: '5000' }).timeoutMs, 5000);
  for (const env of [{ SSS_PRIVACY_SCREEN: 'maybe' }, { SSS_PRIVACY_SCREEN: 'on', SSS_PRIVACY_MODEL_URL: 'ftp://x/v1' },
    { SSS_PRIVACY_SCREEN: 'on', SSS_PRIVACY_MODEL_URL: 'http://u:p@x/v1' }, { SSS_PRIVACY_SCREEN: 'on', SSS_PRIVACY_MODEL_URL: 'nope' },
    { SSS_PRIVACY_SCREEN: 'on', SSS_PRIVACY_MODEL_URL: 'http://x/v1', SSS_PRIVACY_TIMEOUT_MS: '10' },
    { SSS_PRIVACY_SCREEN: 'on', SSS_PRIVACY_MODEL_URL: 'http://x/v1', SSS_PRIVACY_TIMEOUT_MS: 'soon' },
    { SSS_PRIVACY_SCREEN: 'on', SSS_PRIVACY_MODEL_URL: 'http://x/v1', SSS_PRIVACY_SLOT_ID: '-1' }]) assert.throws(() => privacyConfig(env), undefined, JSON.stringify(env));
});

test('clean text passes and the model is asked with thinking off and a short answer', async () => {
  let seen;
  const screen = makeScreen(async (url, init) => { seen = { url, body: JSON.parse(init.body) }; return verdict(CLEAN)(); });
  const result = await screen.inspect('How do I write a polite reminder email?');
  assert.equal(result.pass, true);
  assert.equal(seen.url, 'http://local.invalid/v1/chat/completions');
  assert.deepEqual(seen.body.chat_template_kwargs, { enable_thinking: false });
  assert.deepEqual([seen.body.cache_prompt, seen.body.id_slot], [true, 0]);
  assert.ok(seen.body.max_tokens <= 128 && seen.body.temperature === 0 && seen.body.stream === false);
  assert.equal(seen.body.messages[0].content.startsWith('Privacy classifier.'), true);
  assert.match(seen.body.messages[1].content, /polite reminder email/);
});

test('privacy latency measurement reports p50 and p95 per synthetic check without a real model', async () => {
  const screen = new PrivacyScreen(CONFIG, { fetchImpl: stubFetch(), log: () => {} });
  const result = await measure(screen, loadSet().slice(0, 2), 2, (() => { let now = 0; return () => (now += 5); })());
  assert.equal(result.total_checks, 4);
  assert.deepEqual(result.checks.map(check => [check.id, check.p50_ms, check.p95_ms]), result.checks.map(check => [check.id, 5, 5]));
  assert.equal(percentile([1, 2, 3, 4, 5], 0.95), 5);
});

test('a format hit holds without asking the model at all', async () => {
  let calls = 0;
  const screen = makeScreen(async () => { calls++; return verdict(CLEAN)(); });
  const result = await screen.inspect('refund card 4111 1111 1111 1111 please', { person: 'ana' });
  assert.equal(result.pass, false); assert.equal(calls, 0);
  assert.deepEqual(result.categories, { card_number: 1 });
  assert.equal(result.spans[0].layer, 'format');
  assert.equal(result.confirmable, false, 'a card number can never be waved through as made up');
  assert.deepEqual(result.options, ['edit']);
  assert.doesNotMatch(JSON.stringify(result), /4111 1111/, 'only a masked preview comes back');
});

test('the model layer holds judgment calls and names the spans', async () => {
  const text = 'The Hendricks account is far behind and might leave us.';
  const screen = makeScreen(verdict({ private: true, findings: [{ category: 'customer_account', span: 'Hendricks account is far behind' }] }));
  const result = await screen.inspect(text, { person: 'ana' });
  assert.equal(result.pass, false); assert.deepEqual(result.categories, { customer_account: 1 });
  assert.equal(result.spans[0].layer, 'model'); assert.equal(text.slice(result.spans[0].start, result.spans[0].end), 'Hendricks account is far behind');
  assert.equal(result.confirmable, true); assert.deepEqual(result.options, ['edit', 'confirm_fictional']);
});

test('fail closed: unreachable, slow, bad HTTP, malformed or off-contract model answers all hold', async () => {
  const cases = {
    unreachable: async () => { throw new TypeError('fetch failed'); },
    http: async () => ({ ok: false, status: 503, json: async () => ({}) }),
    prose: verdict('I think it is fine.'),
    badShape: verdict({ private: true, findings: [] }),
    invented: verdict({ private: true, findings: [{ category: 'customer_account', span: 'not in the text' }] }),
    noChoices: async () => ({ ok: true, status: 200, json: async () => ({}) }),
    badBody: async () => ({ ok: true, status: 200, json: async () => { throw Error('bad json'); } }),
  };
  for (const [name, fetchImpl] of Object.entries(cases)) {
    const result = await makeScreen(fetchImpl).inspect('Nothing special here.', { person: 'ana' });
    assert.equal(result.pass, false, name); assert.equal(result.unavailable, true, name);
    await assert.rejects(makeScreen(fetchImpl).guard('Nothing special here.'), error => error instanceof PrivacyHold && /privacy screen unavailable/.test(error.message) && /nothing was sent/.test(error.message), name);
  }
});

test('fail closed: a model that never answers is cut off at the configured timeout', async () => {
  const hang = (_url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)));
  const started = Date.now();
  const result = await makeScreen(hang, { ...CONFIG, timeoutMs: 600 }).inspect('Nothing special here.');
  assert.equal(result.pass, false); assert.equal(result.reason, 'timeout');
  assert.ok(Date.now() - started < 3000);
});

test('text too long to screen holds, and an unavailable verdict is not cached', async () => {
  const screen = new PrivacyScreen(CONFIG, { fetchImpl: verdict(CLEAN), log() {}, maxChars: 100 });
  assert.equal((await screen.inspect('x'.repeat(101))).reason, 'text too long to screen');
  let up = false, calls = 0;
  const flaky = makeScreen(async () => { calls++; if (!up) throw Error('down'); return verdict(CLEAN)(); });
  assert.equal((await flaky.inspect('same words')).pass, false);
  up = true;
  assert.equal((await flaky.inspect('same words')).pass, true, 'a recovered model is used on the next try');
  assert.equal((await flaky.inspect('same words')).pass, true); assert.equal(calls, 2, 'a valid verdict is cached');
});

test('long text is screened in pieces and spans keep whole-text positions', async () => {
  const filler = 'We talk about the schedule and the weekly checklist.\n'.repeat(120);
  const secret = 'Priya at the Hollis account owes ninety thousand.';
  const text = `${filler}${secret}\n${filler}`;
  let requests = 0;
  const screen = new PrivacyScreen(CONFIG, { log() {}, fetchImpl: async (_u, init) => {
    requests++; const body = JSON.parse(init.body).messages[1].content;
    return verdict(body.includes('Hollis account owes') ? { private: true, findings: [{ category: 'customer_account', span: 'Hollis account owes ninety thousand' }] } : CLEAN)();
  } });
  const result = await screen.inspect(text);
  assert.ok(requests > 1); assert.equal(result.pass, false);
  assert.equal(text.slice(result.spans[0].start, result.spans[0].end), 'Hollis account owes ninety thousand');
});

test('logs carry categories and counts, never the text', async () => {
  const logs = [];
  const screen = makeScreen(verdict(CLEAN), CONFIG, logs);
  await screen.inspect('Dana Whitfield, DOB 1978-11-30, mail dana@harborview.com about 2210 Lakeshore Blvd');
  await screen.inspect('A perfectly ordinary secret-free sentence about lunch.');
  assert.deepEqual(logs[0].categories, { date_of_birth: 1, email: 1, street_address: 1 }); assert.equal(logs[0].decision, 'hold');
  assert.equal(logs[1].decision, 'pass');
  const dump = JSON.stringify(logs);
  for (const word of ['Whitfield', 'harborview', 'Lakeshore', '1978', 'lunch']) assert.doesNotMatch(dump, new RegExp(word), word);
});

test('made-up confirmation: only the author, never a leader, never a hard category, only where enabled', async () => {
  const text = 'Our door code is the dog name plus the lease date, Priya Example said.';
  const screen = makeScreen(verdict({ private: true, findings: [{ category: 'company_confidential', span: 'door code' }] }));
  const held = await screen.inspect(text, { person: 'ana' });
  assert.equal(held.pass, false);
  assert.throws(() => screen.confirm('lena-the-leader', held.hold_id), /only the person who wrote this text/);
  assert.equal((await screen.inspect(text, { person: 'ana' })).pass, false, 'a refused override leaves the hold in place');
  const again = await screen.inspect(text, { person: 'ana' });
  assert.equal(screen.confirm('ana', again.hold_id), true);
  assert.equal((await screen.inspect(text, { person: 'ana' })).pass, true);
  assert.equal((await screen.inspect(text, { person: 'ben' })).pass, false, 'another author needs their own confirmation');
  const anonymous = await screen.inspect(text);
  assert.equal(anonymous.pass, false); assert.equal(anonymous.confirmable, false);
  const benHold = await screen.inspect(text, { person: 'ben' }); screen.confirm('ben', benHold.hold_id);
  assert.equal((await screen.inspect(text, { person: 'ana' })).pass, true, 'confirmations for separate authors coexist');
  assert.equal((await screen.inspect(text, { person: 'ben' })).pass, true);
  assert.equal((await screen.inspect(`${text} Edited.`, { person: 'ana' })).pass, false, 'confirming covers exactly that text');
  assert.throws(() => screen.confirm('ana', again.hold_id), /unknown or expired/, 'a hold is confirmed once');
  const hard = await screen.inspect('card 4111 1111 1111 1111', { person: 'ana' });
  assert.throws(() => screen.confirm('ana', hard.hold_id), /cannot be confirmed/);
  const nobody = await screen.inspect(text.replace('Priya', 'Pat'));
  assert.throws(() => screen.confirm('ana', nobody.hold_id), /only the person who wrote this text/, 'an anonymous hold has no author who could confirm it');
  const off = makeScreen(verdict({ private: true, findings: [{ category: 'company_confidential', span: 'door code' }] }), { ...CONFIG, allowConfirm: false });
  const offHold = await off.inspect(text, { person: 'ana' });
  assert.equal(offHold.confirmable, false);
  assert.throws(() => off.confirm('ana', offHold.hold_id), /not enabled/);
  const down = makeScreen(async () => { throw Error('down'); });
  assert.equal((await down.inspect(text, { person: 'ana' })).hold_id, undefined, 'an unavailable screen offers no confirmation');
});

test('a wrapped provider never sees held text, on complete or chat, and passes clean text', async () => {
  const seen = [];
  const inner = { async complete(request) { seen.push(request); return { text: 'ok', usage: { inputTokens: 1, outputTokens: 1 } }; },
    async chat(request) { seen.push(request); return { ok: true }; }, name: 'inner' };
  const guarded = guardProvider(inner, makeScreen(verdict(CLEAN)));
  assert.equal(guarded.name, 'inner');
  await guarded.complete({ system: 'sys card 4111 1111 1111 1111 is operator text', messages: [{ role: 'user', content: 'a clean question' }] });
  await guarded.chat({ messages: [{ role: 'user', content: [{ type: 'text', text: 'also clean' }] }] });
  assert.equal(seen.length, 2, 'the operator system prompt is not screened');
  await assert.rejects(guarded.complete({ messages: [{ role: 'user', content: 'ssn 219-09-9999' }] }), PrivacyHold);
  await assert.rejects(guarded.chat({ messages: [{ role: 'user', content: 'ok' }, { role: 'tool', content: 'mail a.person@harborview.com' }] }), PrivacyHold);
  assert.equal(seen.length, 2, 'held calls never reached the provider');
  assert.equal(guardProvider(inner, null), inner, 'no screen means the provider is returned untouched');
  assert.equal(messagesText([{ content: 'a' }, { content: [{ text: 'b' }, 'c'] }, { content: null }]), 'a\n\nbc');
});

test('providerFor wraps only when the screen is on', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'sss-privacy-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { SSS_PROVIDERS_FILE: join(dir, 'p.json'), HOME: dir };
  saveProviders({ providers: [{ name: 'p', kind: 'openai', enabled: true, model: 'm', url: 'https://api.invalid/v1', hosts: ['api.invalid'], price: { inputMicrosPerMillion: 1, outputMicrosPerMillion: 1 } }], defaults: {} }, env);
  assert.equal(providerFor('p', env).privacy, undefined, 'off by default: existing behavior unchanged');
  assert.ok(providerFor('p', { ...env, SSS_PRIVACY_SCREEN: 'on', SSS_PRIVACY_MODEL_URL: 'http://m.invalid/v1' }).privacy instanceof PrivacyScreen);
  assert.ok(providerFor('p', { ...env, SSS_MODE: 'live', SSS_PRIVACY_MODEL_URL: 'http://m.invalid/v1' }).privacy, 'on by default for the live profile');
  assert.throws(() => providerFor('p', { ...env, SSS_MODE: 'live' }), /SSS_PRIVACY_MODEL_URL/, 'the live profile refuses to run without a screen');
});

test('gateways hold before anything is reserved or charged', async t => {
  const { store, ledger, token } = fixture(); t.after(() => store.close());
  const screen = makeScreen(verdict(CLEAN));
  let provided = 0;
  const gateway = new Gateway(ledger, async () => { provided++; return { output: 'x', usage: { input_tokens: 1, output_tokens: 1 } }; }, { screen });
  await assert.rejects(gateway.call(token, 'g:1', { model: 'fixture:text-v1', input: 'ssn 219-09-9999', max_output_tokens: 10 }), PrivacyHold);
  const chatGateway = new ChatGateway(ledger, guardProvider(fixtureChatProvider, screen));
  const chat = content => ({ model: 'fixture:text-v1', messages: [{ role: 'user', content }], max_tokens: 10, stream: false });
  await assert.rejects(chatGateway.call(token, 'c:1', chat('mail a.person@harborview.com')), PrivacyHold);
  await assert.rejects(chatGateway.stream(token, 'c:2', { ...chat('mail a.person@harborview.com'), stream: true }, () => {}), PrivacyHold);
  assert.equal(ledger.receipts().length, 0, 'a held text leaves no receipt and no charge');
  assert.equal(provided, 0);
  assert.equal((await chatGateway.call(token, 'c:3', chat('a clean question'))).status, 200);
  assert.equal(ledger.receipts().length, 1);
  const down = new ChatGateway(ledger, guardProvider(fixtureChatProvider, makeScreen(async () => { throw Error('down'); })));
  await assert.rejects(down.call(token, 'c:4', chat('a clean question')), /privacy screen unavailable/);
  assert.equal(ledger.receipts().length, 1, 'an unavailable screen holds without charging');
});

test('Effort holds before a receipt exists', async t => {
  const { store, ledger } = fixture(); t.after(() => store.close());
  let calls = 0;
  const gateway = new EffortGateway(ledger, async () => { calls++; return { output: 'x', usage: { input_tokens: 1, output_tokens: 1 } }; }, { screen: makeScreen(verdict(CLEAN)) });
  await assert.rejects(gateway.call('ana', 'e:1', { model: 'fixture:text-v1', input: 'card 4111 1111 1111 1111', max_output_tokens: 10 }, 'item', 'job'), /privacy hold/);
  assert.equal(calls, 0); assert.equal(gateway.receipts().length, 0);
});

test('HTTP: a hold is 422 with categories and masked spans, an unavailable screen is 503, neither echoes the text', async t => {
  const { store, ledger, token } = fixture(); t.after(() => store.close());
  let up = true;
  const screen = makeScreen(async () => { if (!up) throw Error('down'); return verdict(CLEAN)(); });
  const server = createGatewayServer(new Gateway(ledger, fixtureProvider, { screen }), new ChatGateway(ledger, guardProvider(fixtureChatProvider, screen)));
  server.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${token}` };
  const send = (path, body) => fetch(base + path, { method: 'POST', headers, body: JSON.stringify(body) });
  const held = await send('/v1/generate', { model: 'fixture:text-v1', input: 'Dana, DOB 1978-11-30', max_output_tokens: 10 });
  assert.equal(held.status, 422);
  const body = await held.json();
  assert.equal(body.error, 'privacy_hold'); assert.deepEqual(body.hold.categories, { date_of_birth: 1 }); assert.equal(body.hold.status, 'held');
  assert.doesNotMatch(JSON.stringify(body), /1978-11-30/);
  const chat = { model: 'fixture:text-v1', messages: [{ role: 'user', content: 'ssn 219-09-9999' }], max_tokens: 10, stream: true };
  assert.equal((await send('/v1/chat/completions', chat)).status, 422);
  const anthropic = await send('/v1/messages', { model: 'fixture:text-v1', max_tokens: 10, messages: [{ role: 'user', content: 'ssn 219-09-9999' }] });
  assert.equal(anthropic.status, 422); assert.match((await anthropic.json()).error.message, /privacy hold/);
  up = false;
  const unavailable = await send('/v1/generate', { model: 'fixture:text-v1', input: 'a clean question', max_output_tokens: 10 });
  assert.equal(unavailable.status, 503); assert.equal((await unavailable.json()).error, 'privacy_screen_unavailable');
});

test('the evaluation set is large, labeled and consistent with the detectors, and the harness reports per-layer numbers', async () => {
  const set = loadSet();
  assert.ok(set.length >= 60); assert.equal(new Set(set.map(r => r.id)).size, set.length);
  assert.ok(set.filter(r => r.format).length >= 20 && set.filter(r => r.judgment).length >= 20 && set.filter(r => !r.format && !r.judgment).length >= 30);
  for (const row of set.filter(r => r.format)) assert.deepEqual([...new Set(detect(row.text).map(s => s.category))].sort(), [...row.categories].sort(), row.id);
  const result = await evaluate(makeScreen(stubFetch()), set);
  assert.equal(result.items, set.length); assert.deepEqual(result.unavailable, []);
  assert.equal(result.format_layer.recall, 1); assert.ok(result.format_layer.precision > 0.9);
  assert.equal(result.model_layer.recall, 1); assert.equal(result.model_layer.precision, 1);
  assert.equal(result.combined.recall, 1);
  assert.equal(result.model_on_format_items.recall, 0, 'the stub only does judgment, so the format layer carries the format items alone');
  const blind = await evaluate(makeScreen(verdict(CLEAN)), set);
  assert.equal(blind.model_layer.recall, 0); assert.equal(blind.combined.recall, blind.format_layer.recall === 1 ? ratioFormat(set) : 0);
  const down = await evaluate(makeScreen(async () => { throw Error('down'); }), set);
  assert.equal(down.unavailable.length, set.length, 'a dead model is counted as holding every item');
});
const ratioFormat = set => Math.round(set.filter(r => r.format).length / set.filter(r => r.format || r.judgment).length * 1000) / 1000;

test('docs and units state the screen', () => {
  const read = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
  const unit = read('deploy/hosted-demo/systemd/sss-live-gateway.service');
  assert.match(unit, /Environment=SSS_PRIVACY_SCREEN=(on|formats)\n/); assert.match(unit, /Environment=SSS_PRIVACY_MODEL_URL=http:\/\/PRIVACY_MODEL_HOST:18089\/v1/);
  for (const doc of ['docs/PRIVACY_DATA_MAP.md', 'docs/DEPLOY_LIVE_DEMO.md', 'docs/THREAT_MODEL.md']) assert.match(read(doc), /privacy screen/i, doc);
  for (const doc of ['docs/PRIVACY_DATA_MAP.md', 'docs/DEPLOY_LIVE_DEMO.md', 'docs/THREAT_MODEL.md']) assert.doesNotMatch(read(doc), /[\u2013\u2014]/u, `${doc} has an em or en dash`);
});

test('fail closed: a model call that ignores the abort signal still cannot hold the caller past the timeout', async () => {
  const deaf = () => new Promise(() => {});
  const started = Date.now();
  const result = await makeScreen(deaf, { ...CONFIG, timeoutMs: 600 }).inspect('Nothing special here.');
  assert.equal(result.pass, false); assert.equal(result.reason, 'timeout');
  assert.ok(Date.now() - started < 3000);
});

test('an Effort job whose text is held is blocked with the reason, makes no receipt and is not retried', async () => {
  const store = new Store(); try {
    store.registerPerson('op');
    store.append('item', { type: 'posted', actor: 'op', original: 'The refund went to card 4111 1111 1111 1111 by mistake.', rules: 2, at: new Date().toISOString() }, { idem: 'seed' });
    const ledger = new Ledger(store); ledger.configure(fixturePolicy()); let calls = 0;
    const gateway = new EffortGateway(ledger, async () => { calls++; return { output: 'x', usage: { input_tokens: 1, output_tokens: 1 } }; }, { screen: makeScreen(verdict(CLEAN)) });
    const worker = new EffortWorker(store, gateway);
    await worker.tick();
    const job = store.db.prepare('SELECT state,last_error FROM effort_jobs').get();
    assert.equal(job.state, 'blocked'); assert.match(job.last_error, /^privacy hold: .*card_number x\d/);
    assert.doesNotMatch(job.last_error, /4111/);
    assert.equal(calls, 0); assert.equal(gateway.receipts().length, 0);
  } finally { store.close(); }
});


test('provider guard uses only explicit trusted author context, never request fields', async () => {
  const text = 'A fictional door code appears in the test.';
  const screen = makeScreen(verdict({ private: true, findings: [{ category: 'company_confidential', span: 'door code' }] }));
  const held = await screen.inspect(text, { person: 'ana' }); screen.confirm('ana', held.hold_id);
  let calls = 0; const provider = guardProvider({ async complete() { calls++; return 'ok'; } }, screen);
  const request = { messages: [{ role: 'user', content: text }], person: 'ana' };
  await assert.rejects(provider.complete(request), PrivacyHold);
  await assert.rejects(provider.complete(request, { person: 'ben' }), PrivacyHold);
  assert.equal(await provider.complete(request, { person: 'ana' }), 'ok');
  assert.equal(calls, 1);
});

test('Quest drafting checks that the signed-in person owns the draft before invoking the gateway', async () => {
  const { questModelService } = await import('../provider/quest-service.js');
  const { emptyQuest } = await import('../public/vision-quest.js');
  let calls = 0;
  const service = questModelService({ async call() { calls++; } }, 'unused');
  await assert.rejects(service.draft('ben', { quest: emptyQuest('ana') }, 'fixture'), /Invalid|invalid/i);
  assert.equal(calls, 0);
});

test('a hex string with every digit used equally is still not a key', () => {
  assert.deepEqual(cats('digest 0123456789abcdef0123456789abcdef'), [], 'high entropy but lowercase hex only');
});

test('a malformed model verdict is not cached: the next try asks the model again', async () => {
  let calls = 0;
  const screen = makeScreen(async () => { calls++; return verdict(calls === 1 ? 'I think it is fine.' : CLEAN)(); });
  assert.equal((await screen.inspect('same words again')).unavailable, true);
  assert.equal((await screen.inspect('same words again')).pass, true);
  assert.equal(calls, 2);
});

test('HTTP: a provider with a screen configured holds private text with 422 and is never called', async t => {
  const { store, ledger, token } = fixture(); t.after(() => store.close());
  let called = 0;
  const provider = guardProviderOnly(async () => { called++; return { text: 'x', usage: { inputTokens: 1, outputTokens: 1 } }; }, makeScreen(verdict(CLEAN)));
  const server = createGatewayServer(providerGateway(ledger, provider), null);
  server.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const res = await fetch(`http://127.0.0.1:${server.address().port}/v1/generate`, { method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ model: 'fixture:text-v1', input: 'ssn 219-09-9999', max_output_tokens: 10 }) });
  assert.equal(res.status, 422); assert.equal((await res.json()).error, 'privacy_hold');
  assert.equal(called, 0); assert.equal(ledger.receipts().length, 0);
});
// A bare provider object (not wrapped by guardProvider) that only carries the screen, so the gateway's own check is what holds.
const guardProviderOnly = (complete, screen) => ({ complete, privacy: screen });

test('formats mode runs only the deterministic floor: no model URL needed, the model is never called, formats still hold', async () => {
  const config = privacyConfig({ SSS_PRIVACY_SCREEN: 'formats', SSS_MODE: 'live' });
  assert.equal(config.enabled, true); assert.equal(config.formatsOnly, true); assert.equal(config.allowConfirm, true);
  assert.throws(() => privacyConfig({ SSS_PRIVACY_SCREEN: 'sometimes' }), /on, off or formats/);
  let fetched = 0;
  const screen = new PrivacyScreen(config, { fetchImpl: async () => { fetched++; throw Error('the model must not be called'); }, log: () => {} });
  const clean = await screen.inspect('The break room printer jams every morning before 9.');
  assert.equal(clean.pass, true);
  const held = await screen.inspect('ssn 219-09-9999');
  assert.equal(held.pass, false); assert.ok(held.categories && Object.keys(held.categories).length >= 1);
  assert.equal(fetched, 0);
  // Without "formats", the live default still demands a model URL: a slow or missing model is never silently skipped.
  assert.throws(() => privacyConfig({ SSS_MODE: 'live' }), /SSS_PRIVACY_MODEL_URL/);
});

test('the live app container screens submissions in formats mode, so it starts without a model URL', async () => {
  const { readFileSync } = await import('node:fs');
  const compose = readFileSync(new URL('../deploy/hosted-demo/compose.live.yaml', import.meta.url), 'utf8');
  assert.match(compose, /SSS_PRIVACY_SCREEN: "\$\{SSS_APP_PRIVACY_SCREEN:-formats\}"/);
  assert.equal(privacyConfig({ SSS_DEMO_LIVE: '1', SSS_PRIVACY_SCREEN: 'formats' }).formatsOnly, true);
  assert.throws(() => privacyConfig({ SSS_DEMO_LIVE: '1' }), /SSS_PRIVACY_MODEL_URL/, 'without the setting the live app would refuse to start');
});
