import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../core/store.js';
import { Auth } from '../app/auth.js';
import { createHandler } from '../app/http.js';
import { disconnect } from '../channels/adapter.js';
import { METHOD_SCOPES, SLACK_SCOPES, SlackConnector, readSlackConfig, slackManifest, slackSecrets, slackSignature, validateSlackConfig, verifySlackRequest } from '../channels/slack.js';
import { main as cli } from '../cli.js';

// Everything here is synthetic: a made-up workspace, made-up people, and a fake Slack Web API. Nothing touches a network.
const now = 1_795_000_000_000;
const seconds = String(Math.floor(now / 1000));
const secret = 'synthetic-slack-signing-secret-0123456789';
const token = 'xoxb-fake-test-1';
const TEAM = 'T0SYNTH1', APP = 'A0SYNTH1', CHANNEL = 'C0SUPPORT', QUIET = 'C0QUIET', BOT = 'U0SSSBOT', DM = 'D0OPALDM';
const config = validateSlackConfig({ enabled: true, appId: APP, workspaces: [TEAM], signingSecretEnv: 'SSS_SLACK_SIGNING_SECRET', botTokenEnv: 'SSS_SLACK_BOT_TOKEN',
  channels: { [CHANNEL]: { audience: ['Support'] } }, directMessages: { audience: [] } });

// The Slack directory the fake users.info answers from. Mapped means an operator linked the Slack ID to a person here.
const directory = {
  U0OPAL: { id: 'U0OPAL', team_id: TEAM },
  U0REED: { id: 'U0REED', team_id: TEAM },
  U0GUEST: { id: 'U0GUEST', team_id: TEAM, is_restricted: true },
  U0SINGLE: { id: 'U0SINGLE', team_id: TEAM, is_ultra_restricted: true },
  U0FAR: { id: 'U0FAR', team_id: 'T0ELSEWHERE' },
  U0STRANGE: { id: 'U0STRANGE', team_id: TEAM, is_stranger: true },
  U0ROBOT: { id: 'U0ROBOT', team_id: TEAM, is_bot: true },
  U0NOMAP: { id: 'U0NOMAP', team_id: TEAM },
};
const mapped = { U0OPAL: 'opal', U0REED: 'reed', U0GUEST: 'guest', U0SINGLE: 'single', U0FAR: 'far', U0STRANGE: 'strange', U0ROBOT: 'robot' };

class Response { constructor() { this.headers = {}; this.status = 200; this.text = ''; } setHeader(k, v) { this.headers[k.toLowerCase()] = v; } writeHead(s, h = {}) { this.status = s; Object.assign(this.headers, h); } end(v = '') { this.text += v; } }
const request = async (handler, path, headers, raw) => {
  const req = Readable.from([raw]); req.method = 'POST'; req.url = path; req.headers = headers; req.socket = { remoteAddress: '127.0.0.1' };
  const res = new Response(); await handler(req, res); return { status: res.status, body: res.text ? JSON.parse(res.text) : null };
};

function fakeSlack({ failUsersInfo = 0 } = {}) {
  const calls = []; const resolved = [];
  let failures = failUsersInfo;
  const fetch = async (url, options) => {
    const form = Object.fromEntries(new URLSearchParams(options.body));
    calls.push({ url: url.toString(), host: url.hostname, protocol: url.protocol, method: url.pathname.replace('/api/', ''), address: options.address, headers: options.headers, form });
    const method = url.pathname.replace('/api/', '');
    if (method === 'users.info' && failures > 0) { failures -= 1; return { ok: false, status: 500, body: null }; }
    const answer = method === 'users.info'
      ? (directory[form.user] ? { ok: true, user: directory[form.user] } : { ok: false, error: 'user_not_found' })
      : { ok: true, ts: '1795000000.999999', channel: form.channel };
    return { ok: true, status: 200, body: new globalThis.Response(JSON.stringify(answer)).body };
  };
  const resolver = async host => { resolved.push(host); return [{ address: '52.20.30.40' }]; };
  return { calls, resolved, fetch, resolver, of: method => calls.filter(call => call.method === method) };
}

function fixture(t, options = {}) {
  const store = new Store(); t.after(() => store.close());
  for (const person of Object.values(mapped)) store.registerPerson(person);
  store.registerPerson('nomap');
  store.groupCreate('Support', 'synthetic support group');
  for (const person of Object.values(mapped)) store.groupAdd('Support', person);
  store.db.prepare('INSERT INTO channel_teams(channel,tenant_id,team_id,enabled,revoked) VALUES(?,?,?,1,0)').run('slack', TEAM, TEAM);
  for (const [external, person] of Object.entries(mapped)) store.db.prepare('INSERT INTO channel_identities(channel,tenant_id,external_user_id,person,enabled) VALUES(?,?,?,?,1)').run('slack', TEAM, external, person);
  const slack = fakeSlack(options); const logs = [];
  const connector = new SlackConnector(store, { config: options.config || config, signingSecret: secret, botToken: token, origin: 'https://sss.example.com', clock: () => now,
    connector: slack.fetch, resolver: slack.resolver, log: line => logs.push(JSON.parse(line)) });
  const handler = createHandler({ store, auth: new Auth(store), slack: connector, secure: false, origin: 'http://127.0.0.1' });
  const post = async (kind, raw, headers = {}) => {
    const answer = await request(handler, `/api/integrations/slack/${kind}`, { 'content-type': kind === 'events' ? 'application/json' : 'application/x-www-form-urlencoded',
      'x-slack-request-timestamp': seconds, 'x-slack-signature': slackSignature(secret, seconds, Buffer.from(raw)), ...headers }, Buffer.from(raw));
    await connector.idle();
    return answer;
  };
  const rows = () => store.db.prepare("SELECT * FROM external_events WHERE channel='slack' ORDER BY id").all();
  return { store, connector, slack, logs, handler, post, rows };
}

let serial = 0;
const eventRaw = (event = {}, extra = {}) => JSON.stringify({ token: 'unused', team_id: TEAM, api_app_id: APP, type: 'event_callback', event_id: `Ev0SYNTH${++serial}`, event_time: Number(seconds),
  authorizations: [{ team_id: TEAM, user_id: BOT, is_bot: true }],
  event: { type: 'app_mention', user: 'U0OPAL', text: `<@${BOT}> The handoff queue duplicates tickets.`, ts: `1795000000.${String(100 + serial).padStart(6, '0')}`, channel: CHANNEL, ...event }, ...extra });
const interaction = payload => new URLSearchParams({ payload: JSON.stringify({ team: { id: TEAM }, api_app_id: APP, trigger_id: `1795.${++serial}.abcdef`, ...payload }) }).toString();
const confirmRaw = (candidateId, user = 'U0OPAL') => interaction({ type: 'block_actions', user: { id: user }, channel: { id: CHANNEL },
  actions: [{ action_id: 'sss_confirm', value: String(candidateId), type: 'button' }], response_url: 'https://hooks.slack.com/actions/fake' });
const commandRaw = (fields = {}) => new URLSearchParams({ team_id: TEAM, api_app_id: APP, channel_id: CHANNEL, user_id: 'U0OPAL', command: '/see', text: 'Refund forms lose the order number.',
  trigger_id: `1795.${++serial}.abcdef`, response_url: 'https://hooks.slack.com/commands/fake', ...fields }).toString();
const candidateFrom = call => Number(JSON.parse(call.form.blocks).find(block => block.type === 'actions').elements[0].value);
const assertOnlySlackCom = calls => {
  for (const call of calls) {
    assert.equal(call.protocol, 'https:'); assert.equal(call.host, 'slack.com'); assert.match(call.url, /^https:\/\/slack\.com\/api\/[a-zA-Z.]+$/);
    assert.equal(call.headers.authorization, `Bearer ${token}`); assert.ok(Object.hasOwn(METHOD_SCOPES, call.method));
  }
};

test('url_verification is answered only when the request is signed', async t => {
  const { post } = fixture(t);
  const raw = JSON.stringify({ token: 'unused', challenge: 'synthetic-challenge-123', type: 'url_verification' });
  assert.deepEqual(await post('events', raw), { status: 200, body: { challenge: 'synthetic-challenge-123' } });
  const forged = await post('events', raw, { 'x-slack-signature': `v0=${'0'.repeat(64)}` });
  assert.equal(forged.status, 401); assert.equal(forged.body.challenge, undefined);
});

test('the v0 signature is checked over the raw body, the timestamp and the window, in constant time', async t => {
  const { post, rows, slack, handler } = fixture(t);
  const raw = eventRaw();
  const stale = String(Number(seconds) - 301); const future = String(Number(seconds) + 301); const edge = String(Number(seconds) - 300);
  const cases = {
    wrongSecret: { 'x-slack-signature': slackSignature('another-synthetic-secret-000000', seconds, Buffer.from(raw)) },
    stale: { 'x-slack-request-timestamp': stale, 'x-slack-signature': slackSignature(secret, stale, Buffer.from(raw)) },
    future: { 'x-slack-request-timestamp': future, 'x-slack-signature': slackSignature(secret, future, Buffer.from(raw)) },
    timestampSwapped: { 'x-slack-request-timestamp': String(Number(seconds) - 1) },
    noPrefix: { 'x-slack-signature': slackSignature(secret, seconds, Buffer.from(raw)).slice(3) },
    upperHex: { 'x-slack-signature': slackSignature(secret, seconds, Buffer.from(raw)).toUpperCase() },
    missingSignature: { 'x-slack-signature': undefined },
    missingTimestamp: { 'x-slack-request-timestamp': undefined },
  };
  for (const [name, headers] of Object.entries(cases)) {
    const clean = Object.fromEntries(Object.entries(headers).filter(([, value]) => value !== undefined));
    const merged = { 'content-type': 'application/json', 'x-slack-request-timestamp': seconds, 'x-slack-signature': slackSignature(secret, seconds, Buffer.from(raw)), ...clean };
    for (const [key, value] of Object.entries(headers)) if (value === undefined) delete merged[key];
    const answer = await request(handler, '/api/integrations/slack/events', merged, Buffer.from(raw));
    assert.equal(answer.status, 401, name);
  }
  // A body changed by one byte after signing is refused, though its signature was valid for the original.
  const changed = raw.replace('duplicates', 'duplicated');
  const tampered = await request(handler, '/api/integrations/slack/events', { 'content-type': 'application/json', 'x-slack-request-timestamp': seconds,
    'x-slack-signature': slackSignature(secret, seconds, Buffer.from(raw)) }, Buffer.from(changed));
  assert.equal(tampered.status, 401);
  // Re-serialized JSON with the same meaning is different bytes, so it is refused too: the raw body is what counts.
  const reserialized = JSON.stringify(JSON.parse(raw), null, 1);
  assert.equal((await request(handler, '/api/integrations/slack/events', { 'content-type': 'application/json', 'x-slack-request-timestamp': seconds,
    'x-slack-signature': slackSignature(secret, seconds, Buffer.from(raw)) }, Buffer.from(reserialized))).status, 401);
  assert.equal(rows().length, 0); assert.equal(slack.calls.length, 0);
  // The window is inclusive at five minutes, and the unmodified request is accepted.
  assert.equal(verifySlackRequest({ 'x-slack-request-timestamp': edge, 'x-slack-signature': slackSignature(secret, edge, Buffer.from(raw)) }, Buffer.from(raw), { signingSecret: secret, now }), true);
  const accepted = await post('events', raw);
  assert.equal(accepted.status, 200); assert.equal(accepted.body.outcome, 'previewed');
});

test('an app mention previews, the person confirms, and the reply goes to slack.com in the right place', async t => {
  const { post, slack, store, rows } = fixture(t);
  const first = await post('events', eventRaw());
  assert.equal(first.body.outcome, 'previewed');
  assert.deepEqual(slack.calls.map(call => call.method), ['users.info', 'chat.postEphemeral']);
  const preview = slack.of('chat.postEphemeral')[0];
  assert.equal(preview.form.channel, CHANNEL); assert.equal(preview.form.user, 'U0OPAL'); assert.equal(preview.form.thread_ts, undefined);
  assert.match(preview.form.blocks, /The handoff queue duplicates tickets\./);
  assert.equal(rows()[0].status, 'previewed'); assert.equal(rows()[0].payload, 'The handoff queue duplicates tickets.');
  const confirmed = await post('interactivity', confirmRaw(candidateFrom(preview)));
  assert.equal(confirmed.body.outcome, 'captured');
  const item = confirmed.body.item;
  assert.equal(store.events(item)[0].type, 'posted'); assert.equal(store.events(item)[0].actor, 'opal');
  assert.equal(store.events(item)[0].original, 'The handoff queue duplicates tickets.'); assert.deepEqual(store.events(item)[0].audience, ['Support']);
  const reply = slack.of('chat.postMessage');
  assert.equal(reply.length, 1); assert.equal(reply[0].form.channel, CHANNEL); assert.equal(reply[0].form.thread_ts, undefined);
  assert.match(reply[0].form.text, new RegExp(`^<@U0OPAL> filed this as a See: https://sss\\.example\\.com/items/${item.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&')}$`));
  // A second click (a new trigger) files nothing new and posts nothing new.
  assert.equal((await post('interactivity', confirmRaw(candidateFrom(preview)))).body.outcome, 'duplicate');
  assert.equal(store.events(item).length, 1); assert.equal(slack.of('chat.postMessage').length, 1);
  // Someone else cannot confirm another person's preview.
  const other = await post('events', eventRaw({ text: `<@${BOT}> Second synthetic problem.` }));
  assert.equal(other.body.outcome, 'previewed');
  const stolen = await post('interactivity', confirmRaw(candidateFrom(slack.of('chat.postEphemeral')[1]), 'U0REED'));
  assert.equal(stolen.body.outcome, 'refused'); assert.equal(store.listItems().length, 1);
  assertOnlySlackCom(slack.calls); assert.deepEqual([...new Set(slack.resolved)], ['slack.com']);
});

test('a source in a thread gets threaded replies, and later mentions in that thread become contributions', async t => {
  const { post, slack, store } = fixture(t);
  const root = '1795000000.000001';
  await post('events', eventRaw({ thread_ts: root, ts: '1795000000.000050' }));
  const preview = slack.of('chat.postEphemeral')[0]; assert.equal(preview.form.thread_ts, root);
  const { body } = await post('interactivity', confirmRaw(candidateFrom(preview)));
  assert.equal(slack.of('chat.postMessage')[0].form.thread_ts, root);
  const reply = await post('events', eventRaw({ user: 'U0REED', thread_ts: root, ts: '1795000000.000060', text: `<@${BOT}> Same here on the late shift.` }));
  assert.equal(reply.body.outcome, 'routed');
  const comment = store.events(body.item).find(event => event.type === 'commented');
  assert.equal(comment.actor, 'reed'); assert.equal(comment.comment, 'Same here on the late shift.');
  const answer = slack.of('chat.postMessage')[1]; assert.equal(answer.form.thread_ts, root); assert.match(answer.form.text, /^Added to the discussion: https:\/\/sss\.example\.com\/items\//);
  assertOnlySlackCom(slack.calls);
});

test('Slack retries and replays of one event_id are handled once; a failed lookup is retried', async t => {
  const { post, slack, rows } = fixture(t);
  const raw = eventRaw();
  assert.equal((await post('events', raw)).body.outcome, 'previewed');
  const calls = slack.calls.length; const count = rows().length;
  const retry = await post('events', raw, { 'x-slack-retry-num': '1', 'x-slack-retry-reason': 'http_timeout' });
  assert.deepEqual(retry.body, { ok: true, outcome: 'duplicate', retry: true });
  const replay = await post('events', raw);
  assert.deepEqual(replay.body, { ok: true, outcome: 'duplicate', retry: false });
  assert.equal(slack.calls.length, calls); assert.equal(rows().length, count);

  const flaky = fixture(t, { failUsersInfo: 1 });
  const once = eventRaw();
  const failed = await flaky.post('events', once);
  assert.equal(failed.status, 503); assert.equal(flaky.rows().length, 0);
  const second = await flaky.post('events', once, { 'x-slack-retry-num': '1', 'x-slack-retry-reason': 'http_error' });
  assert.equal(second.body.outcome, 'previewed'); assert.equal(flaky.rows().length, 1);
});

test('bots, unmapped people, guests and people from other organizations are refused', async t => {
  const expectations = [
    [{ bot_id: 'B0SYNTH', user: 'U0OPAL' }, 'bot', 0],
    [{ subtype: 'bot_message', user: 'U0OPAL' }, 'bot', 0],
    [{ user: BOT }, 'bot', 0],
    [{ user: 'U0ROBOT' }, 'bot', 1],
    [{ user: 'U0NOMAP' }, 'unmapped', 0],
    [{ user: 'U0OPAL', user_team: 'T0ELSEWHERE' }, 'external', 0],
    [{ user: 'U0FAR' }, 'external', 1],
    [{ user: 'U0STRANGE' }, 'external', 1],
    [{ user: 'U0GUEST' }, 'guest', 1],
    [{ user: 'U0SINGLE' }, 'guest', 1],
    [{ channel: QUIET }, 'channel', 0],
  ];
  for (const [event, reason, lookups] of expectations) {
    const { post, slack, rows } = fixture(t);
    const answer = await post('events', eventRaw(event));
    assert.equal(answer.status, 200, reason);
    assert.deepEqual(answer.body, { ok: true, outcome: 'refused', reason }, JSON.stringify(event));
    assert.equal(rows().length, 0, reason);
    // A refusal never posts anything, and an unmapped or plainly external user causes no Slack call at all.
    assert.equal(slack.calls.length, lookups, reason); assert.ok(slack.calls.every(call => call.method === 'users.info'));
  }
});

test('only the configured workspace and app are served, and disconnecting stops use', async t => {
  const { post, store, rows } = fixture(t);
  assert.equal((await post('events', eventRaw({}, { team_id: 'T0ELSEWHERE' }))).body.reason, 'workspace');
  assert.equal((await post('events', eventRaw({}, { api_app_id: 'A0OTHER1' }))).body.reason, 'app');
  assert.equal((await post('events', eventRaw({}, { is_enterprise_install: true }))).body.reason, 'enterprise_install');
  assert.equal((await post('events', eventRaw({ type: 'message', channel_type: 'channel' }))).body.outcome, 'ignored');
  assert.equal((await post('events', eventRaw({ subtype: 'message_changed' }))).body.outcome, 'ignored');
  assert.equal(rows().length, 0);
  disconnect(store, { channel: 'slack', tenantId: TEAM, teamId: TEAM });
  assert.equal((await post('events', eventRaw())).body.reason, 'unmapped');
});

test('a direct message to the app previews like a mention when direct messages are on', async t => {
  const { post, slack } = fixture(t);
  const answer = await post('events', eventRaw({ type: 'message', channel_type: 'im', channel: DM, text: 'Badge readers reject new hires on day one.' }));
  assert.equal(answer.body.outcome, 'previewed'); assert.equal(slack.of('chat.postEphemeral')[0].form.channel, DM);
  const off = fixture(t, { config: { ...config, directMessages: null } });
  assert.equal((await off.post('events', eventRaw({ type: 'message', channel_type: 'im', channel: DM, text: 'x' }))).body.reason, 'channel');
});

test('the /see slash command answers with an ephemeral preview and refuses plainly', async t => {
  const { post, slack, store } = fixture(t);
  const answer = await post('commands', commandRaw());
  assert.equal(answer.status, 200); assert.equal(answer.body.response_type, 'ephemeral');
  const button = answer.body.blocks.find(block => block.type === 'actions').elements[0];
  assert.equal(button.action_id, 'sss_confirm');
  assert.deepEqual(slack.calls.map(call => call.method), ['users.info']);
  const { body } = await post('interactivity', confirmRaw(button.value));
  assert.equal(store.events(body.item)[0].original, 'Refund forms lose the order number.');
  assert.equal(slack.of('chat.postMessage')[0].form.channel, CHANNEL); assert.equal(slack.of('chat.postMessage')[0].form.thread_ts, undefined);
  assert.match((await post('commands', commandRaw({ user_id: 'U0NOMAP' }))).body.text, /not linked/);
  assert.match((await post('commands', commandRaw({ user_id: 'U0GUEST' }))).body.text, /Guests and people from other organizations/);
  assert.match((await post('commands', commandRaw({ channel_id: QUIET }))).body.text, /not connected/);
  assert.match((await post('commands', commandRaw({ text: '   ' }))).body.text, /^Usage: \/see/);
  assert.match((await post('commands', commandRaw({ command: '/other' }))).body.text, /refused/);
  const repeated = commandRaw();
  await post('commands', repeated);
  assert.equal((await post('commands', repeated)).body.text, 'Already received.');
  // The slash command's response_url is on hooks.slack.com; nothing is ever sent there.
  assertOnlySlackCom(slack.calls);
});

test('the message shortcut files the chosen message, previews through chat.postEphemeral, never response_url', async t => {
  const { post, slack, store } = fixture(t);
  const raw = interaction({ type: 'message_action', callback_id: 'sss_see_it', user: { id: 'U0OPAL', team_id: TEAM }, channel: { id: CHANNEL },
    message: { type: 'message', user: 'U0REED', ts: '1795000000.000200', thread_ts: '1795000000.000100', text: 'Night shift keeps losing the escalation list.' },
    response_url: 'https://hooks.slack.com/app/fake' });
  assert.equal((await post('interactivity', raw)).body.outcome, 'previewed');
  const preview = slack.of('chat.postEphemeral')[0];
  assert.equal(preview.form.thread_ts, '1795000000.000100'); assert.equal(preview.form.user, 'U0OPAL');
  const { body } = await post('interactivity', confirmRaw(candidateFrom(preview)));
  assert.equal(store.events(body.item)[0].actor, 'opal'); assert.equal(store.events(body.item)[0].original, 'Night shift keeps losing the escalation list.');
  assert.equal(slack.of('chat.postMessage')[0].form.thread_ts, '1795000000.000100');
  assert.ok(slack.calls.every(call => new URL(call.url).hostname !== 'hooks.slack.com')); assertOnlySlackCom(slack.calls);
  const guest = interaction({ type: 'message_action', callback_id: 'sss_see_it', user: { id: 'U0FAR', team_id: 'T0ELSEWHERE' }, channel: { id: CHANNEL }, message: { ts: '1795000000.000300', text: 'x' } });
  assert.equal((await post('interactivity', guest)).body.reason, 'external');
});

test('outbound calls go only to slack.com through the pinned resolver, with a fixed method list', async t => {
  const { connector } = fixture(t);
  await assert.rejects(connector.api('conversations.history', { channel: CHANNEL }), /method not allowed/);
  await assert.rejects(connector.api('../../evil.example', {}), /method not allowed/);
  const store = new Store(); t.after(() => store.close());
  const privateDns = new SlackConnector(store, { config, signingSecret: secret, botToken: token, connector: async () => { throw Error('must not dial'); }, resolver: async () => [{ address: '10.0.0.5' }] });
  await assert.rejects(privateDns.api('chat.postMessage', { channel: CHANNEL, text: 'x' }), /private provider address refused/);
});

test('the route is off without a connector, and wrong content types and oversized bodies are refused', async t => {
  const store = new Store(); t.after(() => store.close());
  const off = createHandler({ store, auth: new Auth(store), secure: false, origin: 'http://127.0.0.1' });
  assert.equal((await request(off, '/api/integrations/slack/events', { 'content-type': 'application/json' }, Buffer.from('{}'))).status, 404);
  const { post } = fixture(t);
  assert.equal((await post('events', eventRaw(), { 'content-type': 'text/plain' })).status, 415);
  assert.equal((await post('commands', commandRaw(), { 'content-type': 'application/json' })).status, 415);
  assert.equal((await post('events', 'x'.repeat(64 * 1024 + 1))).status, 400);
});

test('config holds only variable names, is owner-only, and secrets come from the environment', t => {
  const base = { enabled: true, appId: APP, workspaces: [TEAM], signingSecretEnv: 'SSS_SLACK_SIGNING_SECRET', botTokenEnv: 'SSS_SLACK_BOT_TOKEN' };
  assert.throws(() => validateSlackConfig({ ...base, botToken: 'xoxb-fake-test-1' }), /environment/);
  assert.throws(() => validateSlackConfig({ ...base, signingSecret: 'synthetic' }), /environment/);
  assert.throws(() => validateSlackConfig({ ...base, botTokenEnv: 'xoxb-fake-test-1' }), /environment|invalid/);
  assert.throws(() => validateSlackConfig({ ...base, apiBase: 'https://evil.example' }), /unknown Slack config key/);
  assert.throws(() => validateSlackConfig({ ...base, workspaces: [] }), /workspaces/);
  assert.throws(() => validateSlackConfig({ ...base, channels: { 'not-an-id': {} } }), /channel ID/);
  assert.equal(validateSlackConfig(base).command, '/see');
  assert.throws(() => slackSecrets(validateSlackConfig(base), {}), /SSS_SLACK_SIGNING_SECRET/);
  assert.throws(() => slackSecrets(validateSlackConfig(base), { SSS_SLACK_SIGNING_SECRET: secret, SSS_SLACK_BOT_TOKEN: 'not-a-bot-token' }), /SSS_SLACK_BOT_TOKEN/);
  assert.deepEqual(slackSecrets(validateSlackConfig(base), { SSS_SLACK_SIGNING_SECRET: secret, SSS_SLACK_BOT_TOKEN: token }), { signingSecret: secret, botToken: token });
  const directory = mkdtempSync(join(tmpdir(), 'sss-slack-')); t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, 'sss.slack.json');
  assert.equal(readSlackConfig({ SSS_SLACK_FILE: file }), null);
  writeFileSync(file, JSON.stringify(base), { mode: 0o600 });
  assert.equal(readSlackConfig({ SSS_SLACK_FILE: file }).appId, APP);
  assert.equal(readSlackConfig({ SSS_DB: join(directory, 'sss.db') }).appId, APP);
  chmodSync(file, 0o660);
  assert.throws(() => readSlackConfig({ SSS_SLACK_FILE: file }), /group or world writable/);
});

test('the manifest asks for exactly the scopes the code uses', async () => {
  assert.deepEqual(SLACK_SCOPES, ['app_mentions:read', 'chat:write', 'commands', 'im:history', 'users:read']);
  // Every Web API method the connector calls is in the scope table, and every method in the table is called.
  const source = readFileSync(new URL('../channels/slack.js', import.meta.url), 'utf8');
  const used = [...new Set([...source.matchAll(/this\.api\('([a-zA-Z.]+)'/g)].map(match => match[1]))].sort();
  assert.deepEqual(used, Object.keys(METHOD_SCOPES).sort());
  const manifest = slackManifest({ url: 'https://sss.example.com/' });
  assert.deepEqual(manifest.oauth_config.scopes.bot, SLACK_SCOPES); assert.equal(manifest.oauth_config.scopes.user, undefined);
  assert.deepEqual(manifest.settings.event_subscriptions.bot_events, ['app_mention', 'message.im']);
  assert.equal(manifest.settings.event_subscriptions.request_url, 'https://sss.example.com/api/integrations/slack/events');
  assert.equal(manifest.settings.interactivity.request_url, 'https://sss.example.com/api/integrations/slack/interactivity');
  assert.equal(manifest.features.slash_commands[0].url, 'https://sss.example.com/api/integrations/slack/commands');
  assert.equal(manifest.features.shortcuts[0].callback_id, 'sss_see_it');
  assert.throws(() => slackManifest({ url: 'http://sss.example.com' }), /https/);
  const lines = []; await cli(['slack', 'manifest', '--url', 'https://sss.example.com', '--format', 'json'], { SSS_SLACK_FILE: '/nonexistent/sss.slack.json' }, line => lines.push(line));
  assert.deepEqual(JSON.parse(lines.join('\n')), manifest);
  const yaml = []; await cli(['slack', 'manifest', '--url', 'https://sss.example.com', '--command', '/spot'], { SSS_SLACK_FILE: '/nonexistent/sss.slack.json' }, line => yaml.push(line));
  assert.match(yaml.join('\n'), /^oauth_config:\n {2}scopes:\n {4}bot:\n {6}- "app_mentions:read"\n {6}- "chat:write"\n {6}- "commands"\n {6}- "im:history"\n {6}- "users:read"$/m);
  assert.match(yaml.join('\n'), /- command: "\/spot"/);
});
