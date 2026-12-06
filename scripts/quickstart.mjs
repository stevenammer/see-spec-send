// Two-minute offline tour. Starts the real server on a local port with a private
// throwaway database, plays one problem through See, Spec and Send with invented
// people, and uses the fixture builder (no model, no network, no keys) to make the try.
// It prints a short transcript, then leaves the server up so you can click around.
//   npm run quickstart            play the story, then keep the server running
//   npm run quickstart -- --no-serve   play the story and exit
import { createServer } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from '../core/store.js';
import { Auth } from '../app/auth.js';
import { createServerFor } from '../app/http.js';
import { Worker } from '../worker/runner.js';
import { FakeAdapter } from '../worker/fake.js';

const password = 'quickstart-demo-pass-9';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function run({ serve = false, log = () => {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sss-quickstart-'));
  const store = new Store(join(dir, 'quickstart.db'));
  const auth = new Auth(store);
  for (const [id, leader] of [['jordan', true], ['casey', false], ['sam', false], ['taylor', false]])
    await auth.createUser(id, password, leader);
  const probe = createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const base = `http://127.0.0.1:${port}`;
  const server = createServerFor({ store, auth, secure: false, origin: base, env: {}, log: () => {} });
  await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
  const worker = new Worker(store, new FakeAdapter(store));
  const timer = setInterval(() => { try { worker.reconcile(); } catch {} }, 100);
  const steps = [];
  const codes = {};
  const close = async () => {
    clearInterval(timer);
    await new Promise(resolve => server.close(resolve));
    store.close();
    rmSync(dir, { recursive: true, force: true });
  };
  try {
    const sessions = {};
    for (const id of ['jordan', 'casey', 'sam', 'taylor']) {
      const login = await fetch(`${base}/api/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id, password }),
      });
      sessions[id] = { cookie: login.headers.get('set-cookie').split(';')[0], csrf: (await login.json()).csrf };
    }
    let item;
    const say = (step, text) => { steps.push(step); log(`  ${String(steps.length).padStart(2)}. ${text}`); };
    const send = async (who, path, input, key) => {
      const active = item ? store.read(item).context.activePost : null;
      const response = await fetch(`${base}${path.replace('ITEM', item)}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json', cookie: sessions[who].cookie, origin: base, 'x-csrf-token': sessions[who].csrf,
          ...(active ? { 'x-post-id': active.id, 'x-post-version': active.version } : {}),
        },
        body: JSON.stringify(input),
      });
      const body = await response.json().catch(() => ({}));
      if (body.id) item = body.id;
      if (key) codes[key] = response.status;
      return { status: response.status, state: item ? store.read(item) : null };
    };
    const events = '/api/items/ITEM/events';

    await send('casey', '/api/items', { original: 'We copy every refund into a spreadsheet by hand.' });
    say('see', 'SEE   casey posts: "We copy every refund into a spreadsheet by hand."');
    const see = store.read(item).context.seeHash;
    await send('sam', events, { type: 'commented', kind: 'concern', comment: 'It gets worse when two of us edit the sheet at the same time.', anchor_kind: 'see', anchor_hash: see });
    say('comment', 'SEE   sam adds what he knows, with his name on it');
    await send('casey', events, { type: 'specced', see_hash: see, must: ['Show each refund once'], how_we_know: ['Nobody opens the spreadsheet'], out_of_scope: [] });
    const specHash = store.read(item).context.specHash;
    say('spec', 'SPEC  casey writes the spec: "Show each refund once"');
    await send('casey', '/api/items/ITEM/send', { spec_hash: specHash });
    say('send', 'SEND  casey sends it to a leader for a decision');
    await fetch(`${base}/api/stepup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: sessions.jordan.cookie, origin: base, 'x-csrf-token': sessions.jordan.csrf },
      body: JSON.stringify({ password }),
    });
    await send('jordan', events, { type: 'approved', spec_hash: specHash, packet_hash: store.read(item).context.sent.packetHash, reason: 'Small enough to try, and the spec is clear.', cap_usd: 5, quorum: 2 });
    say('approve', 'SEND  jordan (a leader who did not write it) approves: cap $5, 2 helpers needed');

    let state;
    for (let i = 0; i < 100; i += 1) {
      state = store.read(item);
      if (state.context.artifact) break;
      await sleep(100);
    }
    if (!state.context.artifact) throw Error('The fixture builder did not deliver a try.');
    say('try', 'SEND  the fixture builder delivers a small try (no model wrote it)');
    const help = { type: 'helped', artifact_hash: state.context.artifact };
    const author = await send('casey', events, help, 'author');
    if (author.status !== 409) throw Error(`Expected the author vote to be refused with 409, got ${author.status}.`);
    say('self-vote-refused', `HELPS casey says "it helps" on their own spec: REFUSED (${author.status})`);
    const first = await send('sam', events, help, 'first');
    if (first.status !== 201 || first.state.context.helpers?.length !== 1) throw Error('Expected one counted helper after the first vote.');
    say('helper-1', `HELPS sam says it helps: counted (${first.state.context.helpers?.length ?? 0} of 2)`);
    const second = await send('taylor', events, help, 'second');
    if (second.status !== 201 || second.state.state !== 'HELPS') throw Error('Expected the second helper to move the item to HELPS.');
    say('helper-2', `HELPS taylor says it helps: counted. Item is ${second.state.state}`);
    codes.final = second.state.state;
    const result = { steps, codes, base, password, users: ['casey', 'sam', 'taylor', 'jordan'], close };
    if (!serve) await close();
    return result;
  } catch (error) {
    await close();
    throw error;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const started = Date.now();
  console.log('See / Spec / Send quickstart. Offline: no network, no keys, no Docker.\n');
  const keepServing = !process.argv.includes('--no-serve');
  const result = await run({ serve: keepServing, log: line => console.log(line) });
  console.log(`\nThe rule held: the author's own vote was refused, two other people's votes counted.\nDone in ${((Date.now() - started) / 1000).toFixed(1)}s.`);
  if (keepServing) {
    console.log(`\nClick around: ${result.base}\nSign in as ${result.users.join(', ')} (jordan is the leader). Password: ${result.password}\nThis is a throwaway database. Press Ctrl-C to stop and delete it.`);
    const stop = async () => { await result.close(); process.exit(0); };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  }
}
