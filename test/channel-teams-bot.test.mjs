import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { generateKeyPairSync, sign } from 'node:crypto';
import { Store } from '../core/store.js';
import { createHandler } from '../app/http.js';
import { BOT_ISSUER, BOT_OPENID_URL, TeamsBot, loadTeamsConfig, plainText, teamsManifest, validateTeamsConfig, writeTeamsAppFolder } from '../channels/teams-bot.js';

// An in-process fake of everything Microsoft runs: Bot Framework OpenID metadata and keys, the Microsoft identity token
// endpoint, and the Bot Connector. Every call goes through an injected fetch and resolver, so no socket is opened.
const APP = '0f0f0f0f-1111-4222-8333-444444444444', TENANT = 'a1a1a1a1-5555-4666-8777-888888888888', OTHER_TENANT = 'b2b2b2b2-9999-4aaa-8bbb-cccccccccccc';
const TEAM = '19:synthetic-team@thread.tacv2', CHANNEL = '19:synthetic-channel@thread.tacv2';
const SERVICE = 'https://smba.example.test/amer/';
const KEYS_URL = 'https://login.botframework.com/v1/.well-known/keys';
const TOKEN_URL = `https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/token`;
const SECRET = 'synthetic-teams-client-secret-value';
const NOW = Date.parse('2026-11-20T15:00:00Z'), sec = Math.floor(NOW / 1000);
const PEOPLE = {
  '29:op': { aad: 'c0c0c0c0-0000-4000-8000-000000000001', role: 'user', person: 'op' },
  '29:peer': { aad: 'c0c0c0c0-0000-4000-8000-000000000002', role: 'user', person: 'peer' },
  '29:guest': { aad: 'c0c0c0c0-0000-4000-8000-000000000003', role: 'guest', person: 'visitor' },
  '29:stranger': { aad: 'c0c0c0c0-0000-4000-8000-000000000004', role: 'user', person: null },
};
const microsoftKey = generateKeyPairSync('rsa', { modulusLength: 2048 }), rotatedKey = generateKeyPairSync('rsa', { modulusLength: 2048 });
const rogueKey = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = (pair, kid, endorsements = ['msteams', 'skype']) => ({ ...pair.publicKey.export({ format: 'jwk' }), kid, use: 'sig', endorsements });
const b64 = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const jwt = (claims, { kid = 'bf-1', key = microsoftKey.privateKey, header = {} } = {}) => {
  const head = b64({ alg: 'RS256', typ: 'JWT', kid, ...header }), body = b64(claims);
  return `${head}.${body}.${sign('RSA-SHA256', Buffer.from(`${head}.${body}`), key).toString('base64url')}`;
};
const claims = (extra = {}) => ({ iss: BOT_ISSUER, aud: APP, serviceurl: SERVICE, nbf: sec - 60, exp: sec + 3600, ...extra });
const resolver = async () => [{ address: '93.184.216.34' }];

function microsoft() {
  const state = { keys: [jwk(microsoftKey, 'bf-1')], calls: [], tokens: 0, roles: {}, replyStatus: 201 };
  const respond = (value, status = 200) => ({ ok: status >= 200 && status < 300, status, body: new Response(JSON.stringify(value)).body });
  state.fetch = async (url, request = {}) => {
    const key = url.toString(); state.calls.push({ url: key, method: request.method || 'GET', headers: request.headers || {}, body: request.body, address: request.address });
    if (key === BOT_OPENID_URL) return respond({ issuer: BOT_ISSUER, authorization_endpoint: 'https://invalid.botframework.com', jwks_uri: KEYS_URL, id_token_signing_alg_values_supported: ['RS256'] });
    if (key === KEYS_URL) return respond({ keys: state.keys });
    if (key === TOKEN_URL && request.method === 'POST') return respond({ token_type: 'Bearer', expires_in: 3600, access_token: `connector-token-${++state.tokens}` });
    const member = /^https:\/\/smba\.example\.test\/amer\/v3\/conversations\/([^/]+)\/members\/([^/]+)$/.exec(key);
    if (member && request.method === 'GET') {
      const who = PEOPLE[decodeURIComponent(member[2])];
      if (!who || decodeURIComponent(member[1]) !== TEAM) return respond({}, 404);
      return respond({ id: decodeURIComponent(member[2]), aadObjectId: who.aad, tenantId: TENANT, userRole: state.roles[member[2]] || who.role });
    }
    if (/^https:\/\/smba\.example\.test\/amer\/v3\/conversations\/[^/]+\/activities\/[^/]+$/.test(key) && request.method === 'POST') return respond({ id: 'reply-1' }, state.replyStatus);
    return respond({}, 404);
  };
  state.connectorCalls = () => state.calls.filter(call => call.url.startsWith('https://smba.'));
  state.keyCalls = () => state.calls.filter(call => call.url === KEYS_URL).length;
  return state;
}

function fixture(t) {
  const store = new Store(); t.after(() => store.close());
  for (const person of ['op', 'peer', 'visitor', 'outsider']) store.registerPerson(person);
  store.groupCreate('Support', 'synthetic support group'); store.groupAdd('Support', 'op'); store.groupAdd('Support', 'peer');
  store.db.prepare('INSERT INTO channel_teams VALUES(?,?,?,?,?)').run('teams', TENANT, TEAM, 1, 0);
  for (const who of Object.values(PEOPLE)) if (who.person) store.db.prepare('INSERT INTO channel_identities VALUES(?,?,?,?,?)').run('teams', TENANT, who.aad, who.person, 1);
  return store;
}
const config = (extra = {}) => validateTeamsConfig({ appId: APP, tenantId: TENANT, appSecretEnv: 'TEST_TEAMS_SECRET', serviceUrlHosts: ['smba.example.test'], ...extra }, { env: { TEST_TEAMS_SECRET: SECRET } });
async function setup(t, { fake = microsoft(), cfg = config() } = {}) {
  const store = fixture(t), clock = { now: NOW };
  const bot = await TeamsBot.create(cfg, { store, env: { TEST_TEAMS_SECRET: SECRET }, fetch: fake.fetch, resolver, clock: () => clock.now, origin: 'https://sss.example.test' });
  return { store, bot, fake, clock };
}

let serial = 0;
const activity = (extra = {}, from = '29:op') => ({
  id: `activity-${++serial}`, channelId: 'msteams', serviceUrl: SERVICE, timestamp: new Date(NOW).toISOString(),
  from: { id: from, aadObjectId: PEOPLE[from].aad, name: 'Synthetic Person' }, recipient: { id: `28:${APP}`, name: 'See Spec Send' },
  conversation: { id: CHANNEL, conversationType: 'channel', tenantId: TENANT, isGroup: true },
  channelData: { tenant: { id: TENANT }, team: { id: TEAM }, channel: { id: CHANNEL } }, ...extra,
});
const seeIt = (from = '29:op', message = { id: '1763650000001', createdDateTime: '2026-11-20T14:00:00Z', body: { contentType: 'html', content: '<p>Synthetic handoff note &amp; duplicate tickets.</p>' } }) =>
  activity({ type: 'invoke', name: 'composeExtension/submitAction', value: { commandId: 'seeIt', commandContext: 'message', data: { audience: 'Support' }, messagePayload: message } }, from);
const confirm = (candidateId, from = '29:op') => activity({ type: 'invoke', name: 'composeExtension/submitAction', value: { commandId: 'seeIt', commandContext: 'message', data: { sssAction: 'confirmSee', candidateId } } }, from);
const mention = (text, root = '1763650000001', from = '29:peer') => activity({ type: 'message', text: `<at>See Spec Send</at> ${text}`,
  conversation: { id: `${CHANNEL};messageid=${root}`, conversationType: 'channel', tenantId: TENANT, isGroup: true },
  entities: [{ type: 'mention', text: '<at>See Spec Send</at>', mentioned: { id: `28:${APP}`, name: 'See Spec Send' } }] }, from);
const send = (bot, body, { token, authorization } = {}) => bot.receive({ authorization: authorization ?? `Bearer ${token ?? jwt(claims({ serviceurl: body.serviceUrl }))}`, raw: Buffer.from(JSON.stringify(body)) });
const rows = store => store.db.prepare('SELECT COUNT(*) AS n FROM external_events').get().n;
const candidateOf = answer => answer.body.task.value.card.content.actions[0].data.candidateId;

async function captured(ctx) {
  const preview = await send(ctx.bot, seeIt()); assert.equal(preview.status, 200, preview.reason);
  const done = await send(ctx.bot, confirm(candidateOf(preview))); assert.equal(done.status, 200, done.reason);
  const item = ctx.store.db.prepare("SELECT item FROM external_events WHERE kind='capture_candidate'").get().item;
  return { preview, done, item };
}

test('a validly signed "See it" previews first, then confirmation files a canonical See with the text frozen', async t => {
  const ctx = await setup(t); const { preview, done, item } = await captured(ctx);
  assert.equal(preview.body.task.type, 'continue');
  assert.equal(preview.body.task.value.card.content.body[1].text, 'Synthetic handoff note & duplicate tickets.', 'HTML is reduced to plain text');
  assert.equal(done.body.task.type, 'message'); assert.match(done.body.task.value, new RegExp(`https://sss\\.example\\.test/items/${item}`));
  const [posted] = ctx.store.events(item);
  assert.equal(posted.type, 'posted'); assert.equal(posted.actor, 'op'); assert.equal(posted.original, 'Synthetic handoff note & duplicate tickets.'); assert.deepEqual(posted.audience, ['Support']);
  const receipts = ctx.store.db.prepare('SELECT kind,status,source_message_id,source_version FROM external_events ORDER BY id').all();
  assert.deepEqual(receipts.map(row => [row.kind, row.status]), [['capture_candidate', 'captured'], ['capture_confirm', 'captured']]);
  assert.equal(receipts[0].source_message_id, '1763650000001'); assert.equal(receipts[0].source_version, '2026-11-20T14:00:00Z');
  // The same confirmation delivered twice (Microsoft retries) lands on the same item once.
  const again = confirm(candidateOf(preview)); again.id = ctx.store.db.prepare("SELECT external_event_id FROM external_events WHERE kind='capture_confirm'").get().external_event_id;
  assert.equal((await send(ctx.bot, again)).status, 200); assert.equal(ctx.store.events(item).length, 1);
});

test('a thread reply that mentions the bot becomes a contribution, and the reply goes only to the validated service URL', async t => {
  const ctx = await setup(t); const { item } = await captured(ctx);
  const before = ctx.fake.calls.length;
  const answer = await send(ctx.bot, mention('Synthetic follow-up from the floor.'));
  assert.equal(answer.status, 200, answer.reason); assert.equal(answer.replyError, undefined);
  const comment = ctx.store.events(item).find(event => event.type === 'commented');
  assert.equal(comment.actor, 'peer'); assert.equal(comment.comment, 'Synthetic follow-up from the floor.');
  const replies = ctx.fake.calls.slice(before).filter(call => call.url.includes('/activities/'));
  assert.equal(replies.length, 1);
  assert.ok(replies[0].url.startsWith(`${SERVICE}v3/conversations/${encodeURIComponent(`${CHANNEL};messageid=1763650000001`)}/activities/`));
  assert.match(replies[0].headers.authorization, /^Bearer connector-token-\d$/);
  assert.equal(JSON.parse(replies[0].body).textFormat, 'plain');
  // Every call the connector made went to Microsoft's fixed hosts or to the validated service host, through the pinned resolver.
  for (const call of ctx.fake.calls) assert.match(new URL(call.url).hostname, /^(login\.botframework\.com|login\.microsoftonline\.com|smba\.example\.test)$/);
  for (const call of ctx.fake.calls) assert.equal(call.address, '93.184.216.34');
  // The client secret goes only to the identity token endpoint.
  for (const call of ctx.fake.calls.filter(c => c.url !== TOKEN_URL)) assert.ok(!JSON.stringify(call).includes(SECRET));
  assert.match(ctx.fake.calls.find(c => c.url === TOKEN_URL).body, /grant_type=client_credentials.*scope=https%3A%2F%2Fapi\.botframework\.com%2F\.default/);
});

test('replies refuse an activity that was never validated, and a validated activity cannot be redirected afterwards', async t => {
  const ctx = await setup(t);
  const forged = mention('Synthetic'); await assert.rejects(ctx.bot.reply(forged, 'hello'), /not validated/);
  await assert.rejects(ctx.bot.reply({ ...forged }, 'hello'), /not validated/);
  const real = mention('Synthetic', 'no-such-root');
  await ctx.bot.authenticate(`Bearer ${jwt(claims())}`, real);
  real.serviceUrl = 'https://smba.example.test/attacker/';
  await ctx.bot.reply(real, 'still the original');
  const last = ctx.fake.connectorCalls().at(-1);
  assert.ok(last.url.startsWith(`${SERVICE}v3/`), 'the reply used the service URL that was validated, not the mutated one');
  assert.equal(ctx.fake.connectorCalls().some(call => call.url.includes('/attacker/')), false);
});

test('the connector token is fetched once and cached until shortly before it expires', async t => {
  const ctx = await setup(t); await captured(ctx);
  await send(ctx.bot, mention('First.')); await send(ctx.bot, mention('Second.'));
  assert.equal(ctx.fake.tokens, 1, 'membership lookups and two replies shared one token');
  ctx.clock.now = NOW + 54 * 60_000; await send(ctx.bot, mention('Third.', '1763650000001', '29:op'));
  assert.equal(ctx.fake.tokens, 1, 'still inside the cached life');
  ctx.clock.now = NOW + 56 * 60_000;
  // Inbound tokens are short-lived too: mint one valid for the new time.
  const later = mention('Fourth.'); await send(ctx.bot, later, { token: jwt(claims({ exp: sec + 7200 })) });
  assert.equal(ctx.fake.tokens, 2, 'refreshed inside the five-minute margin before expiry');
});

test('each broken token check is refused before anything is recorded', async t => {
  const ctx = await setup(t); const base = rows(ctx.store);
  const cases = {
    'no header': [seeIt(), { authorization: '' }, 401],
    'basic scheme': [seeIt(), { authorization: 'Basic abc' }, 401],
    'wrong audience': [seeIt(), { token: jwt(claims({ aud: '99999999-1111-4222-8333-444444444444' })) }, 401],
    'wrong issuer': [seeIt(), { token: jwt(claims({ iss: 'https://sts.windows.net/synthetic/' })) }, 401],
    expired: [seeIt(), { token: jwt(claims({ exp: sec - 301 })) }, 401],
    'not yet valid': [seeIt(), { token: jwt(claims({ nbf: sec + 301 })) }, 401],
    'no expiry': [seeIt(), { token: jwt(claims({ exp: undefined })) }, 401],
    'unknown kid': [seeIt(), { token: jwt(claims(), { kid: 'rogue', key: rogueKey.privateKey }) }, 401],
    'known kid, wrong key': [seeIt(), { token: jwt(claims(), { key: rogueKey.privateKey }) }, 401],
    'algorithm none': [seeIt(), { token: `${b64({ alg: 'none', kid: 'bf-1' })}.${b64(claims())}.` }, 401],
    'algorithm HS256': [seeIt(), { token: jwt(claims(), { header: { alg: 'HS256' } }) }, 401],
    'embedded key header': [seeIt(), { token: jwt(claims(), { header: { jku: 'https://evil.example.test/keys' } }) }, 401],
    'no service URL claim': [seeIt(), { token: jwt(claims({ serviceurl: undefined })) }, 401],
    'conflicting service URL claims': [seeIt(), { token: jwt(claims({ serviceUrl: 'https://smba.example.test/emea/' })) }, 401],
  };
  // A token whose payload was edited after signing (here: the audience swapped in) no longer verifies.
  const good = jwt(claims({ aud: '99999999-1111-4222-8333-444444444444' })).split('.');
  cases['tampered token payload'] = [seeIt(), { token: `${good[0]}.${b64(claims())}.${good[2]}` }, 401];
  // The activity body is not signed by Bot Framework; what binds it is the serviceUrl claim. Changing it is refused.
  const moved = seeIt(); moved.serviceUrl = 'https://smba.example.test/emea/';
  cases['tampered body service URL'] = [moved, { token: jwt(claims()) }, 401];
  for (const [name, [body, auth, status]] of Object.entries(cases)) {
    const answer = await send(ctx.bot, body, auth);
    assert.equal(answer.status, status, name); assert.deepEqual(answer.body, { error: 'request refused' }, name);
  }
  // Inside the five-minute skew is still accepted, so the expiry check is a real comparison, not a blanket refusal.
  assert.equal((await send(ctx.bot, seeIt(), { token: jwt(claims({ exp: sec - 200 })) })).status, 200);
  assert.equal(rows(ctx.store), base + 1, 'only the one valid request left a receipt');
  assert.equal(ctx.fake.connectorCalls().length <= 1, true, 'refused requests never reached the Bot Connector');
});

test('endorsement, channel, service URL host, tenant, guest and unmapped-user checks each refuse', async t => {
  const fake = microsoft(); fake.keys.push(jwk(rotatedKey, 'skype-only', ['skype']));
  const ctx = await setup(t, { fake }); const base = rows(ctx.store);
  const notTeams = seeIt(); notTeams.channelId = 'slack';
  const otherTenant = seeIt(); otherTenant.channelData.tenant.id = OTHER_TENANT;
  const otherConversationTenant = seeIt(); otherConversationTenant.conversation.tenantId = OTHER_TENANT;
  const evilHost = seeIt(); evilHost.serviceUrl = 'https://evil.example.test/amer/';
  const plainHttp = seeIt(); plainHttp.serviceUrl = 'http://smba.example.test/amer/';
  const personal = seeIt(); personal.conversation.conversationType = 'personal';
  const noTeam = seeIt(); delete noTeam.channelData.team;
  const noAad = seeIt(); delete noAad.from.aadObjectId;
  const cases = {
    'key not endorsed for msteams': [seeIt(), jwt(claims(), { kid: 'skype-only', key: rotatedKey.privateKey }), 403],
    'channel is not msteams': [notTeams, null, 403],
    // Even a genuinely signed token naming another host cannot point replies there.
    'service URL host not allowlisted': [evilHost, jwt(claims({ serviceurl: evilHost.serviceUrl })), 403],
    'service URL not HTTPS': [plainHttp, jwt(claims({ serviceurl: plainHttp.serviceUrl })), 403],
    'wrong tenant': [otherTenant, null, 403],
    'wrong conversation tenant': [otherConversationTenant, null, 403],
    'personal chat': [personal, null, 403],
    'no team': [noTeam, null, 403],
    'no Entra identity': [noAad, null, 403],
    'guest, even though mapped': [seeIt('29:guest'), null, 403, 'not a member of this tenant'],
    'unmapped member': [seeIt('29:stranger'), null, 403, 'channel action refused'],
  };
  for (const [name, [body, token, status, reason]] of Object.entries(cases)) {
    const answer = await send(ctx.bot, body, token ? { token } : {});
    assert.equal(answer.status, status, `${name}: ${answer.reason}`);
    if (reason) assert.equal(answer.reason, reason, name);
  }
  assert.equal(rows(ctx.store), base, 'nothing was recorded for any refusal');
  assert.equal(ctx.fake.connectorCalls().some(call => call.url.includes('evil.example.test')), false);
  // The host check runs at the door, before any outbound call could even be attempted (the egress layer would refuse it too).
  const beforeCalls = ctx.fake.calls.length;
  for (const body of [evilHost, plainHttp]) {
    const fresh = { ...body, id: `activity-${++serial}` };
    assert.equal((await send(ctx.bot, fresh, { token: jwt(claims({ serviceurl: fresh.serviceUrl })) })).reason, 'service URL refused');
  }
  assert.equal(ctx.fake.calls.length, beforeCalls, 'no outbound call was attempted for a refused service URL');
  // A member whose role changes to guest is refused once the cached membership expires.
  assert.equal((await send(ctx.bot, seeIt('29:peer'))).status, 200);
  ctx.fake.roles[encodeURIComponent('29:peer')] = 'guest'; ctx.clock.now = NOW + 11 * 60_000;
  assert.equal((await send(ctx.bot, seeIt('29:peer'), { token: jwt(claims({ exp: sec + 7200 })) })).status, 403);
});

test('a rotated key is picked up with one bounded refetch, and a flood of unknown key IDs does not hammer Microsoft', async t => {
  const ctx = await setup(t); const start = ctx.fake.keyCalls();
  ctx.fake.keys = [jwk(rotatedKey, 'bf-2')];
  assert.equal((await send(ctx.bot, seeIt(), { token: jwt(claims(), { kid: 'bf-2', key: rotatedKey.privateKey }) })).status, 200);
  assert.equal(ctx.fake.keyCalls(), start + 1);
  for (let i = 0; i < 5; i++) await send(ctx.bot, seeIt(), { token: jwt(claims(), { kid: `flood-${i}`, key: rogueKey.privateKey }) });
  assert.equal(ctx.fake.keyCalls(), start + 1, 'unknown key IDs inside a minute never trigger another fetch');
  ctx.clock.now = NOW + 24 * 60 * 60_000;
  await send(ctx.bot, seeIt(), { token: jwt(claims({ exp: sec + 25 * 3600 }), { kid: 'bf-2', key: rotatedKey.privateKey }) });
  assert.equal(ctx.fake.keyCalls(), start + 2, 'the key set is refreshed at least once a day');
});

test('edits and deletes of a captured message are recorded without rewriting the frozen text; other edits are ignored', async t => {
  const ctx = await setup(t); const { item } = await captured(ctx); const base = rows(ctx.store);
  const edit = activity({ type: 'messageUpdate', id: '1763650000001', text: '<p>Edited synthetic text.</p>', channelData: { tenant: { id: TENANT }, team: { id: TEAM }, eventType: 'editMessage' } });
  assert.equal((await send(ctx.bot, edit)).status, 200);
  const other = activity({ type: 'messageUpdate', id: '1763650009999', text: 'Unrelated', channelData: { tenant: { id: TENANT }, team: { id: TEAM }, eventType: 'editMessage' } });
  assert.equal((await send(ctx.bot, other)).status, 200);
  assert.equal(rows(ctx.store), base + 1);
  assert.equal(ctx.store.db.prepare("SELECT detail FROM external_events WHERE kind='source_change'").get().detail, '{"change":"edited"}');
  assert.equal(ctx.store.events(item)[0].original, 'Synthetic handoff note & duplicate tickets.');
});

test('the HTTP route needs no session or CSRF token, but needs the connector, JSON, and a valid token', async t => {
  const ctx = await setup(t);
  const call = async (handler, body, headers = {}) => {
    const req = Readable.from([Buffer.from(JSON.stringify(body))]); req.method = 'POST'; req.url = '/api/channels/teams/messages'; req.socket = { remoteAddress: '203.0.113.9' };
    req.headers = { 'content-type': 'application/json; charset=utf-8', ...headers };
    const res = { headers: {}, status: 200, text: '', setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, writeHead(c, h = {}) { this.status = c; Object.assign(this.headers, h); }, end(v = '') { this.text += v; } };
    await handler(req, res); return res;
  };
  const lines = [];
  const off = createHandler({ store: ctx.store, auth: {}, secure: true, origin: 'https://sss.example.test' });
  assert.equal((await call(off, seeIt(), { authorization: `Bearer ${jwt(claims())}` })).status, 404, 'no connector configured');
  const on = createHandler({ store: ctx.store, auth: { session: () => null }, secure: true, origin: 'https://sss.example.test', teams: ctx.bot, log: line => lines.push(line) });
  const ok = await call(on, seeIt(), { authorization: `Bearer ${jwt(claims())}` });
  assert.equal(ok.status, 200, ok.text); assert.equal(JSON.parse(ok.text).task.type, 'continue');
  assert.equal((await call(on, seeIt())).status, 401);
  assert.equal((await call(on, seeIt(), { authorization: `Bearer ${jwt(claims())}`, 'content-type': 'text/plain' })).status, 415);
  assert.ok(lines.some(line => JSON.parse(line).event === 'teams' && JSON.parse(line).outcome === 'refused'));
  assert.ok(!lines.join('\n').includes(SECRET));
});

test('config is protected: no inline secrets, no unknown fields, real IDs, the secret from the environment, owner-only file', () => {
  const env = { TEST_TEAMS_SECRET: SECRET }, ok = { appId: APP, tenantId: TENANT, appSecretEnv: 'TEST_TEAMS_SECRET' };
  assert.deepEqual(validateTeamsConfig(ok, { env }).serviceUrlHosts, ['smba.trafficmanager.net']);
  assert.throws(() => validateTeamsConfig({ ...ok, appSecret: 'x' }, { env }), /environment/);
  assert.throws(() => validateTeamsConfig({ ...ok, clientSecret: 'x' }, { env }), /environment/);
  assert.throws(() => validateTeamsConfig({ ...ok, extra: 1 }, { env }), /unknown field/);
  assert.throws(() => validateTeamsConfig({ ...ok, appId: 'not-a-guid' }, { env }), /appId/);
  assert.throws(() => validateTeamsConfig({ ...ok, tenantId: 'common' }, { env }), /tenantId/);
  assert.throws(() => validateTeamsConfig(ok, { env: {} }), /unavailable/);
  assert.equal(validateTeamsConfig(ok, { env: {}, requireSecret: false }).appId, APP);
  assert.throws(() => validateTeamsConfig({ ...ok, clockSkewSeconds: 3600 }, { env }), /clockSkew/);
  assert.throws(() => validateTeamsConfig({ ...ok, serviceUrlHosts: ['https://smba.example.test'] }, { env }), /serviceUrlHosts/);
  assert.throws(() => validateTeamsConfig({ ...ok, manifest: { botPassword: 'x' } }, { env }), /environment/);
  const dir = mkdtempSync(join(tmpdir(), 'sss-teams-')), file = join(dir, 'sss.teams.json');
  writeFileSync(file, JSON.stringify(ok)); chmodSync(file, 0o600);
  assert.equal(loadTeamsConfig(file, { env }).tenantId, TENANT);
  chmodSync(file, 0o666); assert.throws(() => loadTeamsConfig(file, { env }), /writable/);
});

test('startup fails loudly when Bot Framework metadata is wrong or unreachable', async t => {
  const store = fixture(t), env = { TEST_TEAMS_SECRET: SECRET };
  const broken = microsoft(); const fetch = async (url, request) => (url.toString() === KEYS_URL ? { ok: false, status: 500, body: null } : broken.fetch(url, request));
  await assert.rejects(TeamsBot.create(config(), { store, env, fetch, resolver }), /HTTP 500/);
  const wrongIssuer = microsoft(); const fetch2 = async (url, request) => (url.toString() === BOT_OPENID_URL
    ? { ok: true, status: 200, body: new Response(JSON.stringify({ issuer: 'https://evil.example.test', jwks_uri: KEYS_URL, id_token_signing_alg_values_supported: ['RS256'] })).body } : wrongIssuer.fetch(url, request));
  await assert.rejects(TeamsBot.create(config(), { store, env, fetch: fetch2, resolver }), /issuer/);
  await assert.rejects(TeamsBot.create(config(), { store, env, fetch: microsoft().fetch, resolver: async () => [{ address: '10.0.0.5' }] }), /private/);
});

test('teams manifest writes a zip-ready folder: manifest naming the bot and the See it message action, and two valid PNG icons', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sss-teams-app-')), file = join(dir, 'sss.teams.json'), out = join(dir, 'app');
  writeFileSync(file, JSON.stringify({ appId: APP, tenantId: TENANT, appSecretEnv: 'TEST_TEAMS_SECRET', manifest: { shortName: 'See Spec Send', developerName: 'Example Org IT',
    websiteUrl: 'https://sss.example.test', privacyUrl: 'https://sss.example.test/privacy', termsOfUseUrl: 'https://sss.example.test/terms' } }));
  chmodSync(file, 0o600);
  const { main } = await import('../cli.js'); const output = [];
  await main(['teams', 'manifest', '--config', file, '--out', out], { SSS_DB: join(dir, 'unused.db') }, line => output.push(line));
  assert.match(output.join('\n'), /manifest\.json, color\.png, outline\.png/);
  const manifest = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'));
  assert.equal(manifest.id, APP); assert.equal(manifest.bots[0].botId, APP); assert.deepEqual(manifest.bots[0].scopes, ['team']);
  const command = manifest.composeExtensions[0].commands[0];
  assert.equal(command.id, 'seeIt'); assert.equal(command.type, 'action'); assert.deepEqual(command.context, ['message']);
  assert.ok(!JSON.stringify(manifest).includes('TEST_TEAMS_SECRET'));
  for (const [name, size] of [['color.png', 192], ['outline.png', 32]]) {
    const png = readFileSync(join(out, name));
    assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10], name);
    assert.equal(png.readUInt32BE(16), size); assert.equal(png.readUInt32BE(20), size);
  }
  assert.throws(() => teamsManifest(config()), /manifest settings are missing/);
  assert.throws(() => writeTeamsAppFolder(validateTeamsConfig({ appId: APP, tenantId: TENANT, appSecretEnv: 'X', manifest: { shortName: 'S', developerName: 'D', websiteUrl: 'http://plain.example.test', privacyUrl: 'https://a.example.test', termsOfUseUrl: 'https://a.example.test' } }, { requireSecret: false }), out), /HTTPS/);
});

test('plain text keeps words and drops markup', () => {
  assert.equal(plainText('<div>One &lt;two&gt;<br>three&nbsp;&amp; four</div><script>x</script>'), 'One <two>\nthree & four\nx');
  assert.equal(plainText(undefined), '');
});
