// Two-minute offline tour. Starts the real server on a local port with a private
// throwaway database, plays one problem through See, Spec and Send with invented
// people, and uses the fixture builder (no model, no network, no keys) to make the try.
// It prints a short transcript, then leaves the server up so you can click around.
//   npm run quickstart            play the story, then keep the server running
//   npm run quickstart -- --no-serve   play the story and exit
//   npm run quickstart -- --scenario date-change   the call center room: reps fix the AI greeter's missing
//                                                  date-change answer (matches scene 5 of the call center demo)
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

// Every person and line here is made up. The refund story is the default tour. The date-change room is the
// call center demo's scene 5 played for real: a rep flags the gap, writes the spec, a lead who didn't write it
// approves a capped try, and only reps who neither wrote nor approved it can say it helps.
export const SCENARIOS = {
  refund: {
    leader: 'jordan', author: 'casey', commenter: 'sam', helpers: ['sam', 'taylor'], checkApprover: false,
    see: 'We copy every refund into a spreadsheet by hand.',
    comment: 'It gets worse when two of us edit the sheet at the same time.',
    commentLine: 'SEE   sam adds what he knows, with his name on it',
    must: ['Show each refund once'], howWeKnow: ['Nobody opens the spreadsheet'],
    approveReason: 'Small enough to try, and the spec is clear.',
  },
  'date-change': {
    leader: 'lee', author: 'dana', commenter: 'eli', helpers: ['eli', 'rosa'], checkApprover: true,
    see: 'The AI greeter has no approved answer for date changes, so it hands off every one of those calls.',
    comment: 'Callers ask this all day. The answer we give is free changes up to 14 days before arrival, but it is not written down anywhere.',
    commentLine: 'SEE   eli adds what the floor already says, with a name on it',
    must: ['Give the greeter one approved date-change answer: free up to 14 days before arrival'],
    howWeKnow: ['Date-change handoffs drop by the next shift', 'Reps on the floor say the answer matches what they tell callers'],
    approveReason: 'One approved answer, capped, and the floor checks it.',
  },
};
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function run({ serve = false, log = () => {}, scenario = 'refund' } = {}) {
  const sc = SCENARIOS[scenario];
  if (!sc) throw Error(`Unknown scenario "${scenario}". Try: ${Object.keys(SCENARIOS).join(', ')}.`);
  const people = [sc.leader, sc.author, ...new Set([sc.commenter, ...sc.helpers])];
  const dir = mkdtempSync(join(tmpdir(), 'sss-quickstart-'));
  const store = new Store(join(dir, 'quickstart.db'));
  const auth = new Auth(store);
  for (const id of people) await auth.createUser(id, password, id === sc.leader);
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
    for (const id of people) {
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

    const { leader, author: writer, commenter, helpers: [h1, h2] } = sc;
    await send(writer, '/api/items', { original: sc.see });
    say('see', `SEE   ${writer} posts: "${sc.see}"`);
    const see = store.read(item).context.seeHash;
    await send(commenter, events, { type: 'commented', kind: 'concern', comment: sc.comment, anchor_kind: 'see', anchor_hash: see });
    say('comment', sc.commentLine);
    await send(writer, events, { type: 'specced', see_hash: see, must: sc.must, how_we_know: sc.howWeKnow, out_of_scope: [] });
    const specHash = store.read(item).context.specHash;
    say('spec', `SPEC  ${writer} writes the spec: "${sc.must[0]}"`);
    await send(writer, '/api/items/ITEM/send', { spec_hash: specHash });
    say('send', `SEND  ${writer} sends it to a leader for a decision`);
    await fetch(`${base}/api/stepup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: sessions[leader].cookie, origin: base, 'x-csrf-token': sessions[leader].csrf },
      body: JSON.stringify({ password }),
    });
    await send(leader, events, { type: 'approved', spec_hash: specHash, packet_hash: store.read(item).context.sent.packetHash, reason: sc.approveReason, cap_usd: 5, quorum: 2 });
    say('approve', `SEND  ${leader} (a leader who did not write it) approves: cap $5, 2 helpers needed`);

    let state;
    for (let i = 0; i < 100; i += 1) {
      state = store.read(item);
      if (state.context.artifact) break;
      await sleep(100);
    }
    if (!state.context.artifact) throw Error('The fixture builder did not deliver a try.');
    say('try', 'SEND  the fixture builder delivers a small try (no model wrote it)');
    const help = { type: 'helped', artifact_hash: state.context.artifact };
    const author = await send(writer, events, help, 'author');
    if (author.status !== 409) throw Error(`Expected the author vote to be refused with 409, got ${author.status}.`);
    say('self-vote-refused', `HELPS ${writer} says "it helps" on their own spec: REFUSED (${author.status})`);
    if (sc.checkApprover) {
      const approver = await send(leader, events, help, 'approver');
      if (approver.status !== 409) throw Error(`Expected the approver vote to be refused with 409, got ${approver.status}.`);
      say('approver-vote-refused', `HELPS ${leader} says "it helps" on a try they approved: REFUSED (${approver.status})`);
    }
    const first = await send(h1, events, help, 'first');
    if (first.status !== 201 || first.state.context.helpers?.length !== 1) throw Error('Expected one counted helper after the first vote.');
    say('helper-1', `HELPS ${h1} says it helps: counted (${first.state.context.helpers?.length ?? 0} of 2)`);
    const second = await send(h2, events, help, 'second');
    if (second.status !== 201 || second.state.state !== 'HELPS') throw Error('Expected the second helper to move the item to HELPS.');
    say('helper-2', `HELPS ${h2} says it helps: counted. Item is ${second.state.state}`);
    codes.final = second.state.state;
    const result = { steps, codes, base, password, users: [...people.slice(1), leader], leader, scenario, close };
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
  const at = process.argv.indexOf('--scenario');
  const scenario = at > -1 ? process.argv[at + 1] : 'refund';
  const result = await run({ serve: keepServing, log: line => console.log(line), scenario });
  const who = SCENARIOS[scenario].checkApprover ? 'the author\'s and the approver\'s own votes were refused' : 'the author\'s own vote was refused';
  console.log(`\nThe rule held: ${who}, two other people's votes counted.\nDone in ${((Date.now() - started) / 1000).toFixed(1)}s.`);
  if (keepServing) {
    console.log(`\nClick around: ${result.base}\nSign in as ${result.users.join(', ')} (${result.leader} is the leader). Password: ${result.password}\nThis is a throwaway database. Press Ctrl-C to stop and delete it.`);
    const stop = async () => { await result.close(); process.exit(0); };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  }
}
