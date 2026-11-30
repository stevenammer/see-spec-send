import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../core/store.js';
import { feedPage, itemPage, newItemPage, passwordPage, redeemPage, signInPage } from '../app/pages.js';
import { specPage } from '../app/pages-spec.js';
import { adminRefusedPage } from '../app/pages-admin.js';
import { renderEffortStatus } from '../app/pages-effort.js';
import { intelligencePage } from '../app/pages-intelligence.js';
import { readFileSync } from 'node:fs';

// Findings from walking the app cold as a first-time user (Nov 17, 2026), pinned so they are not quietly undone.
const at = n => `2026-11-17T00:00:${String(n).padStart(2, '0')}.000Z`;
const append = (store, event, n) => store.append('i', { ...event, at: at(n) }, { idem: `ui-${n}` });
function world(stage) {
  const store = new Store();
  for (const id of ['nick', 'steven']) store.registerPerson(id); store.registerPerson('jose', { leader: true });
  append(store, { type: 'posted', actor: 'nick', original: 'We copy every refund into a spreadsheet by hand.', rules: 2 }, 1);
  const see = store.read('i').context.seeHash;
  if (stage !== 'see') append(store, { type: 'specced', actor: 'nick', see_hash: see, must: ['Show each refund once'], how_we_know: ['Nobody opens the spreadsheet'], out_of_scope: [] }, 2);
  const spec = store.read('i').context.specHash;
  if (stage === 'sent' || stage === 'approved') { const packet = store.putArtifact('i', JSON.stringify({ specHash: spec })); append(store, { type: 'sent', actor: 'nick', spec_hash: spec, packet_hash: packet }, 3);
    if (stage === 'approved') append(store, { type: 'approved', actor: 'jose', spec_hash: spec, packet_hash: packet, reason: 'A leader recorded a real reason.', cap_usd: 1, quorum: 1 }, 4); }
  const item = { id: 'i', ...store.read('i'), effort: [], effortAllowance: { day: '2026-11-17', enabled: true, mention_requests_person: 10, mention_requests_item: 30, on_demand_person: 10, on_demand_item: 30, automatic_person: 50, automatic_item: 2, person_micros: 100000, day_micros: 100000, global_micros: 1000000 } };
  return { store, item, events: store.events('i') };
}
const text = html => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

test('the item heading and browser title use the latest SEE while preserving its history', () => {
  const { store } = world('see');
  append(store, { type: 'revised', actor: 'nick', base_hash: store.read('i').context.seeHash, text: 'First revision' }, 2);
  append(store, { type: 'revised', actor: 'nick', base_hash: store.read('i').context.seeHash, text: 'Current & clearer problem' }, 3);
  const page = itemPage({ id: 'i', ...store.read('i') }, store.events('i'), 'nick', false);
  assert.match(page, /<title>Current &amp; clearer problem<\/title>/);
  assert.match(page, /<h1 class="item-title">Current &amp; clearer problem<\/h1>/);
  assert.match(page, /SEE v1: We copy every refund into a spreadsheet by hand\./);
  assert.match(page, /SEE v2: First revision/);
  assert.match(page, /SEE v3: Current &amp; clearer problem/);
});

test('a stranger on the sign-in page is told what this is, and sees no links that lead nowhere', () => {
  const page = signInPage();
  assert.match(text(page), /way for a team to fix the problems everyone already knows about/);
  assert.match(text(page), /Nothing counts as done until the people who do the work say it helped/);
  assert.doesNotMatch(page, /href="\/search"|href="\/intelligence"|href="\/mentoring"/);
  assert.match(page, /href="\/redeem"/);
  const redeem = redeemPage();
  assert.match(text(redeem), /An invite comes from someone who runs this workspace/); assert.match(redeem, /href="\/signin"/); assert.match(redeem, /minlength="12"/);
  assert.doesNotMatch(redeem, /href="\/search"/);
  assert.match(text(passwordPage()), /The password you were given was temporary/);
});

test('posting a problem tells you what to write, and to check what you already have first', () => {
  const page = text(newItemPage());
  assert.match(page, /A SEE is the problem as you saw it/); assert.match(page, /If you already checked whether something you have \(a setting, a tool you pay for, a free one\) solves it, say that too/); assert.match(page, /oh, it already does that/);
  assert.match(newItemPage(), /placeholder="Example: We copy every refund/);
});

test('every stage gives the person looking at it one plain next step', () => {
  const see = world('see'); const asAuthor = text(itemPage(see.item, see.events, 'nick', false)), asOther = text(itemPage(see.item, see.events, 'steven', false));
  assert.match(asAuthor, /Next: let people talk it over in the thread below\. When the problem is clear, write the spec/);
  assert.match(asOther, /Next: add what you know in the thread below\. To ask Effort \(the AI\) a question, write @effort/);
  const spec = world('spec');
  assert.match(text(itemPage(spec.item, spec.events, 'nick', false)), /Your spec is written\. Next: open it and press SEND IT!/);
  assert.match(text(itemPage(spec.item, spec.events, 'steven', false)), /A spec has been written\./);
  const sent = world('sent');
  assert.match(text(itemPage(sent.item, sent.events, 'jose', true)), /This is waiting for a leader's decision\. You can approve it with a budget/);
  assert.match(text(itemPage(sent.item, sent.events, 'steven', false)), /Waiting for a leader's decision\. A leader who didn't write the spec will approve it/);
  assert.match(itemPage(sent.item, sent.events, 'jose', true), /<section id="decision">/);
  const approved = world('approved');
  assert.match(text(itemPage(approved.item, approved.events, 'nick', false)), /Approved\. A small version is being built/);
  for (const state of ['TRYING', 'HELPS', 'SHELVED']) assert.match(text(itemPage({ ...approved.item, state }, approved.events, 'steven', false)), /Next|A try is ready|People who do the work said it helps|This was shelved/, state);
});

test('the item page leads with the problem and the conversation, and keeps the machinery out of the way', () => {
  const { item, events } = world('see'); const page = itemPage(item, events, 'nick', false);
  assert.ok(page.indexOf('class="next"') < page.indexOf('<h2>Thread</h2>'), 'the next step comes first');
  assert.ok(page.indexOf('<h2>Thread</h2>') < page.indexOf('<h2>Write the spec</h2>'), 'the conversation comes before the spec form');
  assert.match(page, /<details><summary>AI usage and limits for this item<\/summary><section><h2>Effort allowance remaining<\/h2>/, 'internal accounting is collapsed');
  assert.match(page, /<details><summary>Original post, versions and record<\/summary>/);
  assert.doesNotMatch(page, /people have said it helps/, 'no helps counter before anything is delivered');
  assert.doesNotMatch(page, /Fork a frozen stage/, 'no empty frozen-stage form on a fresh item');
  assert.match(page, /No comments yet\. Add what you know, or ask a question\./);
  assert.match(page, /id="write-spec"/);
  assert.match(page, /Advanced: data sources and audiences/);
  assert.doesNotMatch(text(page), /see_first|frozen at event/);
});

test('the helps counter appears once a try is out, and the feed says in plain words where each problem stands', () => {
  const trying = world('approved'); trying.item.state = 'TRYING';
  assert.match(text(itemPage(trying.item, trying.events, 'steven', false)), /0 of 1 people have said it helps/);
  const feed = feedPage([{ id: 'a', state: 'SEEN', problem: 'One', helpers: 0, quorum: 2 }, { id: 'b', state: 'SPECCED', problem: 'Two', helpers: 0, quorum: 2 }, { id: 'c', state: 'SUBMITTED', problem: 'Three', helpers: 0, quorum: 2 }, { id: 'd', state: 'TRYING', problem: 'Four', helpers: 1, quorum: 2 }]);
  for (const phrase of ['Open for discussion', 'Spec written, not yet sent for a decision', "Waiting for a leader's decision", '1 of 2 people have said it helps']) assert.ok(feed.includes(phrase), phrase);
  assert.match(text(feed), /A Vision Quest is a short set of guided questions/);
});

test('the spec page says what happens next, and the approval form explains its limits', () => {
  const spec = world('spec');
  assert.match(text(specPage(spec.item, spec.events, 'nick')), /Next: read it once more\. When it says what you want, press SEND IT! below/);
  assert.match(text(specPage(spec.item, spec.events, 'steven')), /This spec is not sent yet/);
  const sent = world('sent');
  const sentPage = specPage(sent.item, sent.events, 'nick');
  assert.match(text(sentPage), /Sent\. A leader who didn't write it decides/); assert.match(sentPage, /href="\/items\/i#decision"/);
  assert.match(sentPage, /<details><summary>AI usage and limits for this item<\/summary>/);
  const leaderPage = itemPage(sent.item, sent.events, 'jose', true);
  for (const hint of ['The most the AI may spend building this', 'They must be people other than the one who wrote the spec and you', 'How long this approval stays open']) assert.ok(text(leaderPage).includes(hint), hint);
});

test('a member who opens the administration page gets an explanation, not raw JSON', () => {
  const page = adminRefusedPage();
  assert.match(text(page), /This page is for leaders\. If you think you should have access, ask the person who runs this workspace/);
  assert.doesNotMatch(page, /"error"/);
});

test('on a current-style item, the frozen-stage form and the plain stage history appear only once something is frozen', () => {
  const store = new Store(); store.registerPerson('nick');
  store.append('r3', { type: 'posted', actor: 'nick', original: 'A current-style problem.', rules: 3, at: at(1) }, { idem: 'r3-1' });
  const base = { id: 'r3', ...store.read('r3'), effort: [], effortAllowance: null };
  const fresh = itemPage({ ...base, stagePosts: [{ kind: 'see', post_id: 'p1', closed_seq: null, snapshot_hash: null }] }, store.events('r3'), 'nick', false);
  assert.doesNotMatch(fresh, /Fork a frozen stage/); assert.match(text(fresh), /SEE: in progress/);
  const frozen = itemPage({ ...base, stagePosts: [{ kind: 'see', post_id: 'p1', closed_seq: 3, snapshot_hash: 'a'.repeat(64) }, { kind: 'spec', post_id: 'p2', closed_seq: null, snapshot_hash: null }] }, store.events('r3'), 'nick', false);
  assert.match(frozen, /Fork a frozen stage/); assert.match(text(frozen), /SEE\s*: locked at step 3; a closing report is being prepared/); assert.match(text(frozen), /SPEC: in progress/);
  assert.doesNotMatch(text(frozen), /a{64}/, 'the hash is not shown in the stage line');
});

test('the Investigate page explains itself in plain words, and accepts a pasted address for a problem', () => {
  const page = text(intelligencePage());
  assert.match(page, /ask a question across several problems at once/);
  assert.match(page, /Prepare evidence packet builds a bundle of the sources for you to paste into an AI you choose/);
  assert.match(page, /Paste the page address of each problem, or just the code at the end of it/);
  assert.match(page, /won't rate people, guess at motives or advise on personnel decisions/);
  assert.doesNotMatch(page, /Work item IDs|Copy IDs from the addresses/);
  const script = readFileSync(new URL('../public/intelligence.js', import.meta.url), 'utf8');
  assert.equal((script.match(/lines\(input\.items\)\.map\(itemCode\)/g) || []).length, 2, 'both the packet and the run path clean pasted addresses');
  const itemCode = new Function(`${/const itemCode = [^\n]+/.exec(script)[0]}; return itemCode;`)();
  assert.equal(itemCode('https://x.example/items/abc-DEF_1?x=1'), 'abc-DEF_1');
  assert.equal(itemCode('abc-DEF_1'), 'abc-DEF_1');
  assert.equal(itemCode('/items/a%2Fb'), 'a/b');
});

test('after a leader answers, the page says what that answer means instead of "press SEND IT!"', () => {
  const sent = world('sent'); const { item, events, store } = sent;
  const packetHash = item.context.sent.packetHash, specHash = item.context.specHash;
  const decide = (disposition, extra = {}) => ({ ...item, state: 'SPECCED', context: { ...item.context, phase: 'SPECCED', sent: null, decided: { disposition, actor: 'jose', at: '2026-11-17T00:00:05.000Z', reason: 'A leader wrote a real reason.', reasonCode: 'x', metadata: {}, packetHash, specHash, ...extra } } });
  const expect = {
    return_for_revision: [/Decided\. A leader sent this back for changes\. Read their reason below, update the spec, then press SEND IT! again/, /The steward will update the spec and send it again/],
    defer: [/put this on hold/], redirect: [/sent this to another team or person/], resolve_without_build: [/solved without building anything new/],
    decline: [/decided not to build this.*fork it to try another direction/], prohibited: [/This can't be done/],
  };
  for (const [disposition, [asSteward, asOther]] of Object.entries(expect)) {
    const page = text(itemPage(decide(disposition), events, 'nick', false));
    assert.match(page, asSteward, disposition); assert.doesNotMatch(page, /Your spec is written\. Next: open it and press SEND IT!/, disposition);
    if (asOther) assert.match(text(itemPage(decide(disposition), events, 'steven', false)), asOther);
  }
  assert.doesNotMatch(itemPage(decide('decline'), events, 'nick', false), /Recorded details/, 'an empty details block is not shown');
  assert.match(itemPage(decide('decline', { metadata: { owner: 'x' } }), events, 'nick', false), /Recorded details/);
  // A decision about an older spec does not speak for a newer one.
  const older = decide('decline', { specHash: 'f'.repeat(64) });
  assert.match(text(itemPage(older, events, 'nick', false)), /Your spec is written\. Next: open it and press SEND IT!/);
  assert.ok(store);
});

test('Effort says in plain words when it skipped a stage that closed first', () => {
  const html = text(renderEffortStatus([{ kind: 'see_first', state: 'blocked', last_error: 'post superseded, not answered' }, { kind: 'tag', state: 'failed', last_error: 'some other reason' }]));
  assert.match(html, /blocked, not retrying \(this stage was closed before Effort could answer, so it was skipped\)/);
  assert.match(html, /unavailable, retries exhausted \(some other reason\)/);
  assert.doesNotMatch(html, /post superseded/);
});

test('the try screen says what to do if it did not help, and shows who already said it helps', () => {
  const trying = world('approved'); trying.item.state = 'TRYING'; trying.item.context = trying.item.context;
  const fresh = text(itemPage(trying.item, trying.events, 'steven', false));
  assert.match(fresh, /If it doesn't help, use the "It didn't help" box/);
  assert.match(fresh, /Press this only if it really helped/);
  assert.match(itemPage(trying.item, trying.events, 'steven', false), /href="#try"/);
  assert.match(itemPage(trying.item, trying.events, 'steven', false), /<section id="try">/);
  const said = structuredClone(trying.item); said.context.helpers = ['steven'];
  const after = itemPage(said, trying.events, 'steven', false);
  assert.match(text(after), /You said this helps\. It counts once\./);
  assert.doesNotMatch(after, /data-event="helped"/);
});

test('Search says what to do when nothing matches, or when the box is empty', async () => {
  const { searchPage } = await import('../app/pages-memory.js');
  assert.match(text(searchPage('zzz', [])), /Nothing matches those words\. Try fewer or different words/);
  assert.match(searchPage('zzz', []), /href="\/items\/new"/);
  assert.match(text(searchPage('', [])), /Type a few words from the problem/);
  assert.match(text(searchPage('zzz', [], { related: true })), /No related work found/);
});

test('a plain glossary is one link away, signed out or in, and the raw packet is folded away', async () => {
  const { wordsPage } = await import('../app/pages.js');
  const words = text(wordsPage());
  for (const word of ['SEE', 'SPEC', 'SEND', 'Effort', 'Steward', 'Leader', 'Cap', 'Helps', 'Fork', 'Shelved']) assert.match(words, new RegExp(word), word);
  assert.match(signInPage(), /href="\/words"/);
  const trying = world('approved'); trying.item.state = 'TRYING'; trying.item.packet = '{"v":3}';
  const html = itemPage(trying.item, trying.events, 'steven', false);
  assert.match(html, /href="\/words"/);
  assert.match(html, /<details><summary>The exact record that was reviewed, for auditors<\/summary><pre>/);
});

test('a spec page with no spec yet still has a page heading, and date boxes show where the keyboard is', () => {
  assert.match(specPage({ id: 'i', ...world('see').store.read('i') }, world('see').events, 'nick'), /<h1>Spec<\/h1>/);
  const css = readFileSync(new URL('../public/app.css', import.meta.url), 'utf8');
  assert.match(css, /input\[type=datetime-local\]:focus-within/);
});

test('the leader\'s other-decision form shows two fields first and folds the rest away, in plain words', () => {
  const source = readFileSync(new URL('../app/pages.js', import.meta.url), 'utf8');
  assert.match(source, /<details><summary>More detail about this decision \(all optional\)<\/summary><fieldset><legend>Outcome details<\/legend>/);
  assert.match(source, /A short label for this decision/);
  assert.doesNotMatch(source, /Reason code<input|Policy class reference|Approval leash/);
});

test('the feed lists what is waiting on you, and only what is yours to do', () => {
  const items = [
    { id: 'a', state: 'SUBMITTED', problem: 'Refunds by hand', steward: 'nick', helpers: 0, quorum: 2 },
    { id: 'b', state: 'SPECCED', problem: 'Queue at noon', steward: 'steven', helpers: 0, quorum: 2 },
    { id: 'c', state: 'TRYING', problem: 'Note layout', steward: 'nick', helpers: 1, quorum: 2 },
    { id: 'd', state: 'SUBMITTED', problem: 'Their own item', steward: 'jose', helpers: 0, quorum: 2 },
  ];
  const leader = text(feedPage(items, null, { person: 'jose', leader: true }));
  assert.match(leader, /Waiting on you/);
  assert.match(leader, /Refunds by hand is waiting for your decision/);
  assert.doesNotMatch(leader, /Their own item is waiting for your decision/, 'a leader never decides their own item');
  assert.match(leader, /Note layout has a try ready/);
  assert.doesNotMatch(leader, /Queue at noon has a spec/, 'only the steward is told to send it');
  const steward = text(feedPage(items, null, { person: 'steven', leader: false }));
  assert.match(steward, /Queue at noon has a spec that is ready to send/);
  assert.doesNotMatch(steward, /waiting for your decision/, 'a member is never asked to decide');
  assert.doesNotMatch(text(feedPage(items, null, { person: 'nobody', leader: false }).replace(/<li><a[^>]*>(Refunds|Queue)[^<]*<\/a>[^<]*<\/li>/g, '')), /Refunds by hand is waiting/);
  assert.doesNotMatch(text(feedPage([], null, { person: 'steven' })), /Waiting on you/, 'nothing waiting, no box');
});

test('a try can be marked as not helping, in words and as a comment, without it being a vote', () => {
  const source = readFileSync(new URL('../app/pages.js', import.meta.url), 'utf8');
  assert.match(source, /It didn't help\. What was missing or wrong\?<small>This isn't a vote\./);
  assert.match(source, /<form data-event="commented" class="didnt-help">/);
  assert.match(source, /name="kind" value="concern"><input type="hidden" name="anchor_kind" value="artifact">/);
});

test('account fields tell the browser what they hold, so password managers can fill and save them', () => {
  const redeem = redeemPage();
  assert.match(redeem, /name="invite" required autocomplete="one-time-code"/);
  assert.match(redeem, /name="id" required autocomplete="username"/);
  assert.match(redeem, /name="password" type="password" required minlength="12" autocomplete="new-password"/);
  const source = readFileSync(new URL('../app/pages.js', import.meta.url), 'utf8');
  assert.match(source, /Re-enter your password<input name="password" type="password" required autocomplete="current-password">/);
  const passwordInputs = source.match(/<input[^>]*type="password"[^>]*>/g) || [];
  assert.ok(passwordInputs.length >= 3);
  for (const input of passwordInputs) assert.match(input, /autocomplete="(current|new)-password"/, input);
});

test('comment boxes grow with the text, and a field only looks wrong after someone has touched it', () => {
  const css = readFileSync(new URL('../public/app.css', import.meta.url), 'utf8');
  assert.match(css, /textarea \{[^}]*field-sizing: content;[^}]*max-block-size: 60vh;/);
  assert.match(css, /input:user-invalid,\s*textarea:user-invalid,\s*select:user-invalid \{/);
  assert.doesNotMatch(css, /input:invalid|textarea:invalid/, 'plain :invalid would mark untouched required fields red');
});
