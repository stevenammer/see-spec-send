import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { readFileSync } from 'node:fs';
import { Store } from '../core/store.js';
import { Auth } from '../app/auth.js';
import { createHandler } from '../app/http.js';
import { PrivacyScreen } from '../provider/privacy.js';

const password = 'correct-horse-9-battery';
const config = { enabled: true, formatsOnly: true, allowConfirm: true };

async function call(handler, method, path, input, headers = {}) {
  const req = Readable.from(input === undefined ? [] : [JSON.stringify(input)]);
  req.method = method; req.url = path; req.socket = { remoteAddress: '127.0.0.1' };
  req.headers = { ...(input === undefined ? {} : { 'content-type': 'application/json' }), ...headers };
  const res = { headers: {}, status: 200, text: '', setHeader(key, value) { this.headers[key.toLowerCase()] = value; },
    writeHead(status, headers = {}) { this.status = status; Object.assign(this.headers, headers); }, end(value = '') { this.text += value; } };
  await handler(req, res);
  return { ...res, body: res.headers['content-type']?.includes('json') && res.text ? JSON.parse(res.text) : {} };
}

async function setup() {
  const store = new Store(); const auth = new Auth(store);
  const logs = []; const screen = new PrivacyScreen(config, { log: entry => logs.push(entry) });
  const handler = createHandler({ store, auth, privacyScreen: screen, secure: false, origin: 'http://sss.example.test' });
  await auth.createUser('ana', password, false);
  const login = await call(handler, 'POST', '/api/login', { id: 'ana', password });
  const headers = { cookie: login.headers['set-cookie'].split(';')[0], origin: 'http://sss.example.test', 'x-csrf-token': login.body.csrf };
  return { store, handler, headers, logs };
}

test('API: a format hit does not persist a SEE and returns only masked facts', async t => {
  const { store, handler, headers, logs } = await setup(); t.after(() => store.close());
  const held = await call(handler, 'POST', '/api/items', { original: 'Charge 4111 1111 1111 1111 for the demo.' }, headers);
  assert.equal(held.status, 409); assert.equal(held.body.error, 'privacy_hold');
  assert.deepEqual(held.body.hold.categories, { card_number: 1 });
  assert.match(held.body.hold.spans[0].preview, /\*/);
  assert.doesNotMatch(JSON.stringify(held.body), /4111 1111/);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM events').get().n, 0);
  assert.doesNotMatch(JSON.stringify(logs), /4111 1111/);
});

test('API: every event field is held before it is saved, and an author can confirm fictional contact text', async t => {
  const { store, handler, headers } = await setup(); t.after(() => store.close());
  const made = await call(handler, 'POST', '/api/items', { original: 'The demo intake takes too long.' }, headers);
  assert.equal(made.status, 201); const events = `/api/items/${made.body.id}/events`;
  const postHeaders = { ...headers, 'x-post-id': made.body.state.context.activePost.id, 'x-post-version': made.body.state.context.activePost.version };
  const bodyCount = () => store.db.prepare('SELECT count(*) AS n FROM bodies').get().n;
  const before = bodyCount();
  const spec = await call(handler, 'POST', events, { type: 'specced', must: ['Call 407-867-5309'], how_we_know: ['A test passes'], out_of_scope: [] }, headers);
  assert.equal(spec.status, 409); assert.deepEqual(spec.body.hold.categories, { phone: 1 }); assert.equal(bodyCount(), before);
  const comment = await call(handler, 'POST', events, { type: 'commented', kind: 'comment', comment: 'Email a.person@harborview.com for the fictional walkthrough.', anchor_kind: 'see', anchor_hash: made.body.state.context.seeHash }, headers);
  assert.equal(comment.status, 409); assert.deepEqual(comment.body.hold.categories, { email: 1 }); assert.equal(bodyCount(), before);
  const confirmed = await call(handler, 'POST', '/api/privacy/confirm', { hold_id: comment.body.hold.hold_id }, headers);
  assert.equal(confirmed.status, 204);
  const saved = await call(handler, 'POST', events, { type: 'commented', kind: 'comment', comment: 'Email a.person@harborview.com for the fictional walkthrough.', anchor_kind: 'see', anchor_hash: made.body.state.context.seeHash }, postHeaders);
  assert.equal(saved.status, 201, JSON.stringify(saved.body)); assert.equal(bodyCount(), before + 1);
});

test('form: the posted SEE remains in its box after a privacy hold and names only masked matches', async t => {
  const { store, handler, headers } = await setup(); t.after(() => store.close());
  const held = await call(handler, 'POST', '/api/items', { original: 'Use 4111 1111 1111 1111 in this made-up title.' }, headers);
  assert.equal(held.status, 409);
  assert.equal(held.body.hold.confirmable, false);
  assert.deepEqual(held.body.hold.spans.map(span => span.category), ['card_number']);
  assert.doesNotMatch(JSON.stringify(held.body.hold), /4111 1111/);
  const client = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  assert.match(client, /if \(body\?\.error === 'privacy_hold' && body\.hold\) throw new PrivacyHoldError/);
  assert.match(client, /showPrivacyHold\(form, error\.hold\); return;/);
  assert.match(client, /I confirm this is made up/);
});

test('post-save model finding quarantines an accepted item, masks it for others, blocks cloud use, and author confirmation clears it', async t => {
  const store = new Store(); const auth = new Auth(store);
  const screen = new PrivacyScreen({ enabled: true, url: 'http://privacy.local', model: 'test', timeoutMs: 500, allowConfirm: true, timeoutPolicy: 'block' }, {
    fetchImpl: async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: '{"private":true,"findings":[{"category":"company_confidential","span":"Project Cypress"}]}' } }] }) }),
  });
  const handler = createHandler({ store, auth, privacyScreen: screen, secure: false, origin: 'http://sss.example.test' });
  t.after(() => store.close());
  const sign = async (id, leader = false) => {
    await auth.createUser(id, password, leader);
    const login = await call(handler, 'POST', '/api/login', { id, password });
    return { cookie: login.headers['set-cookie'].split(';')[0], origin: 'http://sss.example.test', 'x-csrf-token': login.body.csrf };
  };
  const ana = await sign('ana'); const bob = await sign('bob'); const admin = await sign('admin', true);
  const secret = 'Project Cypress changes our inventory screen next week.';
  const made = await call(handler, 'POST', '/api/items', { original: secret }, ana);
  assert.equal(made.status, 201, made.text);
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  const held = store.privacyQuarantine(made.body.id);
  assert.equal(held.state, 'held'); assert.equal(held.author, 'ana');
  const audit = store.db.prepare('SELECT category,at FROM privacy_quarantine_audit WHERE item=?').get(made.body.id);
  assert.equal(audit.category, 'company_confidential'); assert.equal(Object.keys(audit).length, 2);
  assert.doesNotMatch(JSON.stringify(audit), /Cypress|inventory/);
  const other = await call(handler, 'GET', `/api/items/${made.body.id}`, undefined, bob);
  assert.equal(other.status, 200, other.text); assert.match(JSON.stringify(other.body), /held for a privacy check/); assert.doesNotMatch(JSON.stringify(other.body), /Cypress|inventory/);
  const author = await call(handler, 'GET', `/api/items/${made.body.id}`, undefined, ana);
  const leader = await call(handler, 'GET', `/api/items/${made.body.id}`, undefined, admin);
  assert.match(JSON.stringify(author.body), /Project Cypress/); assert.match(JSON.stringify(leader.body), /Project Cypress/);
  await assert.rejects(screen.guard(`Prompt includes: ${secret}`), /held for a privacy check/);
  const confirmed = await call(handler, 'POST', '/api/privacy/confirm', { hold_id: held.hold_id }, ana);
  assert.equal(confirmed.status, 204); assert.equal(store.privacyQuarantine(made.body.id), null);
});

test('formats mode: the post-save check passes at once (no model layer), never marks work unavailable or retries', async () => {
  const { PrivacyScreen, privacyConfig } = await import('../provider/privacy.js');
  let fetched = 0;
  const screen = new PrivacyScreen(privacyConfig({ SSS_PRIVACY_SCREEN: 'formats', SSS_DEMO_LIVE: '1' }), { fetchImpl: async () => { fetched++; throw Error('no model'); }, log: () => {} });
  const seen = [];
  await screen.checkSaved({ item: 'i1', author: 'you', text: 'The printer jams every morning.', at: 't',
    onPending: () => seen.push('pending'), onFlag: () => seen.push('flag'), onPass: () => seen.push('pass'), onUnavailable: () => seen.push('unavailable') });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(seen.filter(s => s !== 'pending'), ['pass']);
  assert.equal(fetched, 0);
});
