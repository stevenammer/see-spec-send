import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { Store } from '../core/store.js';
import { Auth } from '../app/auth.js';
import { createHandler } from '../app/http.js';
import { itemPage } from '../app/pages.js';
import { fixture } from './helpers/gateway-fixture.mjs';

const password = 'correct-horse-9-battery';
const hash = 'a'.repeat(64);

function trying(helpers = []) {
  return {
    id: 'item1',
    state: 'TRYING',
    context: { steward: 'nick', approver: 'lead', helpers, quorum: 2, artifact: hash,
      ineligibleHelpers: ['nick', 'lead'] },
  };
}
const events = [
  { type: 'checked', problem: 'A problem', actor: 'nick' },
  { type: 'tried', actor: 'f'.repeat(64), delivered_by: 'nick', artifact_hash: hash },
];

test('the history names the person who delivered the try, never a token hash', () => {
  const page = itemPage(trying(), events, 'steven', false);
  assert.match(page, /nick delivered a try/);
  assert.doesNotMatch(page, new RegExp('f'.repeat(64)));
});

test('the SEE title masks every deterministic privacy format, including email', () => {
  const page = itemPage({ ...trying(), state: 'SEEN' }, [{ type: 'posted', actor: 'nick', original: 'Email a.person@harborview.com or call 407-867-5309.' }], 'nick', false);
  assert.match(page, /<title>Email \[email redacted\] or call \[phone redacted\]\.<\/title>/);
  assert.match(page, /<h1 class="item-title">Email \[email redacted\] or call \[phone redacted\]\.<\/h1>/);
  assert.doesNotMatch(page, /a\.person@harborview\.com|407-867-5309/);
});

test('everyone can see the try, but only people who may vote get the button', () => {
  const asSteward = itemPage(trying(), events, 'nick', false);
  const asApprover = itemPage(trying(), events, 'lead', true);
  const asMember = itemPage(trying(), events, 'steven', false);
  for (const page of [asSteward, asApprover, asMember])
    assert.match(page, /<iframe[^>]+sandbox="allow-scripts"/);
  assert.doesNotMatch(asSteward, /data-event="helped"/);
  assert.doesNotMatch(asApprover, /data-event="helped"/);
  assert.match(asMember, /data-event="helped"/);
});

test('a confirmed try remains playable after quorum without voting or steering controls', () => {
  const item = { ...trying(['steven', 'cleo']), state: 'HELPS' };
  for (const [tryEvents, sandbox, bundle] of [
    [events, 'sandbox="allow-scripts"', null],
    [[events[0], { ...events[1], model_output: true }], 'sandbox=""', null],
    [[events[0], { ...events[1], model_output: true }], 'sandbox="allow-scripts allow-same-origin"', 'https://bundle.example/try'],
  ]) {
    const page = itemPage({ ...item, bundleFrameUrl: bundle }, tryEvents, 'nick', false);
    assert.ok(page.includes(`<iframe title="Playable try" ${sandbox}`));
    assert.ok(page.includes(bundle || `/api/items/item1/artifact/${hash}`));
    assert.match(page, /People who do this work said it helps/);
    assert.doesNotMatch(page, /data-event="helped"|data-steer="true"/);
  }
  const superseded = itemPage({ ...item, context: { ...item.context, superseded: true } }, events, 'nick', false);
  assert.doesNotMatch(superseded, /<iframe title="Playable try"/);
});

test('the sandbox never allows same-origin access', () => {
  assert.doesNotMatch(itemPage(trying(), events, 'steven', false), /allow-same-origin/);
});

function setup() {
  const store = new Store();
  const auth = new Auth(store);
  return { store, auth, handler: createHandler({ legacyPosts: true, store, auth }) };
}

async function call(handler, method, path, input, headers = {}) {
  const req = Readable.from(input === undefined ? [] : [JSON.stringify(input)]);
  req.method = method;
  req.url = path;
  req.headers = {
    ...(input === undefined ? {} : { 'content-type': 'application/json' }),
    ...headers,
  };
  req.socket = { remoteAddress: '127.0.0.1' };
  const res = {
    headers: {},
    status: 200,
    text: '',
    setHeader(key, value) {
      this.headers[key.toLowerCase()] = value;
    },
    writeHead(status, headers = {}) {
      this.status = status;
      Object.assign(this.headers, headers);
    },
    end(value = '') {
      this.text += value;
    },
  };
  await handler(req, res);
  return {
    ...res,
    body: res.headers['content-type']?.includes('json') && res.text ? JSON.parse(res.text) : {},
  };
}

test('delivering outside the Send stage stores nothing', async () => {
  const { store, auth, handler } = setup();
  await auth.createUser('nick', password, false);
  const login = await call(handler, 'POST', '/api/login', { id: 'nick', password });
  const headers = {
    cookie: login.headers['set-cookie'].split(';')[0],
    origin: 'https://localhost',
    'x-csrf-token': login.body.csrf,
  };
  const made = await call(
    handler,
    'POST',
    '/api/items',
    {
      problem: 'A problem',
      have: true,
      have_note: 'looked',
      verdict: 'build_needed',
    },
    headers,
  );
  const bodies = () => store.db.prepare('SELECT count(*) AS n FROM bodies').get().n;
  const before = bodies();
  const refused = await call(
    handler,
    'POST',
    `/api/items/${made.body.id}/artifact`,
    { html: '<h1>early</h1>' },
    headers,
  );
  assert.equal(refused.status, 409);
  assert.equal(bodies(), before, 'no artifact bytes may be stored before the Send stage');
});

// Shared setup: an item that a leader has approved, so it is waiting for a try.
async function itemInSend() {
  const { store, auth, handler } = setup();
  await auth.createUser('nick', password, false);
  await auth.createUser('lead', password, true);
  await auth.createUser('steven', password, false);
  await auth.createUser('cleo', password, false);
  const sign = async id => {
    const login = await call(handler, 'POST', '/api/login', { id, password });
    return {
      cookie: login.headers['set-cookie'].split(';')[0],
      origin: 'https://localhost',
      'x-csrf-token': login.body.csrf,
    };
  };
  const nick = await sign('nick');
  const lead = await sign('lead');
  const made = await call(
    handler,
    'POST',
    '/api/items',
    {
      problem: 'A problem',
      have: true,
      have_note: 'looked',
      verdict: 'build_needed',
    },
    nick,
  );
  const id = made.body.id;
  const events = `/api/items/${id}/events`;
  await call(
    handler,
    'POST',
    events,
    { type: 'specced', must: ['x'], how_we_know: ['y'], out_of_scope: [] },
    nick,
  );
  await call(handler, 'POST', '/api/stepup', { password }, lead);
  const approved = await call(
    handler,
    'POST',
    events,
    { type: 'approved', cap_usd: 1, quorum: 2 },
    lead,
  );
  assert.equal(approved.status, 201);
  return { store, handler, id, nick, lead, sign };
}

test('a try of exactly 256 KB is accepted and one byte more is refused', async () => {
  const { handler, id, nick } = await itemInSend();
  const path = `/api/items/${id}/artifact`;
  const tooBig = await call(handler, 'POST', path, { html: 'x'.repeat(256 * 1024 + 1) }, nick);
  assert.equal(tooBig.status, 409, 'one byte over the limit must be refused in the Send stage');
  const multibyte = await call(handler, 'POST', path, { html: '€'.repeat(100_000) }, nick);
  assert.equal(multibyte.status, 409, 'the limit counts bytes, not characters');
  const fits = await call(handler, 'POST', path, { html: 'x'.repeat(256 * 1024) }, nick);
  assert.equal(fits.status, 201, 'exactly 256 KB must be accepted');
});

test('the list never exposes who said it helps, only how many', async () => {
  const { store, handler, id, nick, sign } = await itemInSend();
  await call(handler, 'POST', `/api/items/${id}/artifact`, { html: '<h1>try</h1>' }, nick);
  const artifact = store.read(id).context.artifact;
  for (const person of ['steven', 'cleo']) {
    const headers = await sign(person);
    await call(
      handler,
      'POST',
      `/api/items/${id}/events`,
      { type: 'helped', artifact_hash: artifact },
      headers,
    );
  }
  const [entry] = store.listItems();
  assert.equal(entry.helpers, 2);
  for (const value of Object.values(entry))
    assert.notEqual(typeof value, 'object', 'only plain values');
  assert.doesNotMatch(JSON.stringify(entry), /steven|cleo/, 'no helper identity in the list');
  const page = await call(handler, 'GET', '/', undefined, await sign('nick'));
  assert.doesNotMatch(page.text, /steven|cleo/, 'the feed page shows no helper identity');
});

test('isolated static model frame retains the no-script sandbox', () => {
  const page = itemPage({ ...trying(), bundleFrameUrl: 'http://static.localhost:9090/', bundleStatic: true },
    [events[0], { ...events[1], model_output: true }], 'steven', false);
  assert.match(page, /<iframe title="Playable try" sandbox="" referrerpolicy="no-referrer" src="http:\/\/static\.localhost:9090\/"/);
});


test('isolated try URL is issued only to readers and legacy delivery still works', async () => {
  const f = fixture();
  const auth = new Auth(f.store);
  const priorBanner = process.env.SSS_DEMO_BANNER; process.env.SSS_DEMO_BANNER = '1';
  try {
    await auth.createUser('writer', password, false);
    await auth.createUser('outside', password, false);
    const artifact = f.store.putArtifact('item', '<!doctype html><h1>Example try</h1>');
    f.store.append('item', { type: 'tried', actor: f.run.run_actor, approval: f.run.approval, spec_hash: f.run.spec_hash, iteration: 0, artifact_hash: artifact, model_output: true, at: new Date().toISOString() }, { idem: 'model-try' });
    const bundleServer = { hostSuffix: 'localhost', bundleUrl: () => 'http://example.localhost:9090/' };
    const options = { store: f.store, auth, secure: false, origin: 'http://127.0.0.1:8080', canRead: person => person === 'writer' };
    const isolated = createHandler({ ...options, bundleServer });
    const legacy = createHandler(options);
    const sign = async id => {
      const login = await call(isolated, 'POST', '/api/login', { id, password });
      return { cookie: login.headers['set-cookie'].split(';')[0] };
    };
    const writer = await sign('writer'); const outside = await sign('outside');
    const page = await call(isolated, 'GET', '/items/item', undefined, writer);
    assert.match(page.text, /class="demo-banner"/, 'the notice survives the item page CSP widened for its isolated try');
    assert.match(page.text, /sandbox="" referrerpolicy="no-referrer" src="http:\/\/example\.localhost:9090\/"/);
    assert.match(page.headers['content-security-policy'], /frame-src http:\/\/example\.localhost:9090/);
    const denied = await call(isolated, 'GET', '/items/item', undefined, outside);
    assert.doesNotMatch(denied.text, /example\.localhost/);
    const iframe = { ...writer, 'sec-fetch-dest': 'iframe' };
    assert.equal((await call(isolated, 'GET', `/api/items/item/artifact/${artifact}`, undefined, iframe)).status, 404);
    assert.equal((await call(legacy, 'GET', `/api/items/item/artifact/${artifact}`, undefined, iframe)).status, 200);
  } finally { if (priorBanner === undefined) delete process.env.SSS_DEMO_BANNER; else process.env.SSS_DEMO_BANNER = priorBanner; f.store.close(); }
});

test('a try no model wrote gets no isolated frame and no bundle frame-src', async () => {
  const f = fixture();
  const auth = new Auth(f.store);
  try {
    await auth.createUser('writer', password, false);
    const artifact = f.store.putArtifact('item', '<!doctype html><h1>Hand try</h1>');
    f.store.append('item', { type: 'tried', actor: f.run.run_actor, approval: f.run.approval, spec_hash: f.run.spec_hash, iteration: 0, artifact_hash: artifact, at: new Date().toISOString() }, { idem: 'hand-try' });
    const handler = createHandler({ store: f.store, auth, secure: false, origin: 'http://127.0.0.1:8080', canRead: () => true, bundleServer: { hostSuffix: 'localhost', bundleUrl: () => 'http://example.localhost:9090/' } });
    const login = await call(handler, 'POST', '/api/login', { id: 'writer', password });
    const page = await call(handler, 'GET', '/items/item', undefined, { cookie: login.headers['set-cookie'].split(';')[0] });
    assert.equal(page.status, 200);
    assert.doesNotMatch(page.text, /example\.localhost/);
    assert.doesNotMatch(page.headers['content-security-policy'], /example\.localhost/);
  } finally { f.store.close(); }
});
