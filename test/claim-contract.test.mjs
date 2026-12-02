import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { AUTHORITY, EVIDENTIAL, LIFECYCLE, TRANSITIONS, ClaimError, canonicalJson, projectClaims, summarizeView, transition,
  validateClaim, validateClaimSet, viewDigest } from '../knowledge/claim-contract.js';

// Synthetic only. The expected results in the fixture were written from the contract rules (by spec) and are to be
// blind-checked by a second Claude pass. They are AI checks, not human scoring.
const fixture = JSON.parse(readFileSync(new URL('./fixtures/claim-contract/cases.json', import.meta.url), 'utf8'));
const project = entry => projectClaims(structuredClone(entry.events), entry.opts);
const shape = (view, claim) => {
  const out = { text: claim.text, kind: claim.kind, authority: claim.authority, lifecycle: claim.lifecycle, evidentialStatus: claim.evidentialStatus,
    redaction: claim.redaction, sources: claim.sources.map(source => source.availability), stale: claim.stale };
  if (claim.forkedFrom) out.forked = true;
  if ('rationale' in claim) { out.rationale = claim.rationale; if (claim.rationaleStatus !== 'recorded') out.rationaleStatus = claim.rationaleStatus; }
  if (claim.kind === 'decision' || claim.approvalReceipt) out.approved = claim.approvalReceipt !== null;
  return out;
};
const textOf = (view, id) => view.claims.find(claim => claim.id === id)?.text;

for (const entry of fixture.cases) {
  test(`known answer: ${entry.name}`, () => {
    const view = project(entry);
    const expected = entry.expect;
    assert.deepEqual(view.claims.map(claim => shape(view, claim)), expected.claims);
    assert.deepEqual(view.links.map(link => ({ type: link.type, from: textOf(view, link.from), to: textOf(view, link.to) })), expected.links);
    assert.deepEqual(view.diagnostics, expected.diagnostics);
    // Whatever the projection yields must itself satisfy the contract.
    assert.deepEqual(validateClaimSet(view.claims, view.links), { ok: true, errors: [] });
  });
}

test('there are at least twelve known-answer cases covering every named source condition', () => {
  assert.ok(fixture.cases.length >= 12);
  const names = fixture.cases.map(entry => entry.name.split(':')[0]);
  for (const need of ['supported', 'reported', 'unknown', 'contradicted', 'restricted', 'erased', 'forked', 'stale']) assert.ok(names.includes(need), need);
});

test('T28: same events give the same view, in any input order, run after run', () => {
  for (const entry of fixture.cases) {
    const first = viewDigest(project(entry));
    assert.equal(viewDigest(project(entry)), first, entry.name);
    const reversed = projectClaims([...structuredClone(entry.events)].reverse(), entry.opts);
    assert.equal(viewDigest(reversed), first, `${entry.name} (reversed input)`);
  }
});

test('T28: projection never changes its input and reads no clock', () => {
  const entry = fixture.cases[3];
  const events = structuredClone(entry.events);
  const before = canonicalJson(events);
  projectClaims(events, entry.opts);
  assert.equal(canonicalJson(events), before);
  const later = projectClaims(structuredClone(entry.events), { ...entry.opts, asOf: '2026-12-01T00:00:00Z' });
  assert.equal(viewDigest(later), viewDigest(project(entry)));
  assert.throws(() => projectClaims(events, { item: 'x' }), ClaimError);
});

test('T06: agent text can never become a human-approved claim', () => {
  const claim = project(fixture.cases.find(entry => entry.name.startsWith('agent text: an agent claim'))).claims[0];
  assert.equal(claim.authority, 'ai_proposed');
  assert.throws(() => transition(claim, 'authority', 'human_confirmed', {}), ClaimError);
  assert.throws(() => transition(claim, 'authority', 'human_confirmed', { approval: { kind: 'agent', by: 'bot', event: 'h9' } }), ClaimError);
  assert.throws(() => transition(claim, 'authority', 'human_confirmed', { approval: { kind: 'person', by: '', event: 'h9' } }), ClaimError);
  assert.throws(() => transition(claim, 'authority', 'system_verified', { verification: { kind: 'service', by: 'x' } }), ClaimError);
  // A forged label inside the record changes nothing: validation refuses it.
  assert.equal(validateClaim({ ...claim, authority: 'human_confirmed' }).ok, false);
  assert.equal(validateClaim({ ...claim, lifecycle: 'active' }).ok, false);
  assert.equal(validateClaim({ ...claim, authority: 'human_confirmed', approvalReceipt: { kind: 'agent', by: 'bot', event: 'h1' } }).ok, false);
  // A real person's receipt does promote it, and the receipt travels with the claim.
  const promoted = transition(claim, 'authority', 'human_confirmed', { approval: { kind: 'person', by: 'ana', event: 'h5' } });
  assert.equal(promoted.authority, 'human_confirmed');
  assert.deepEqual(promoted.approvalReceipt, { by: 'ana', kind: 'person', event: 'h5' });
  assert.equal(claim.authority, 'ai_proposed', 'the original is untouched');
  assert.equal(validateClaim(promoted).ok, true);
});

test('T06: a person approval event is the only way an agent claim is promoted', () => {
  const approved = project(fixture.cases.find(entry => entry.name.includes('a person\'s approval event'))).claims[0];
  assert.equal(approved.authority, 'human_confirmed');
  assert.deepEqual(approved.approvalReceipt, { by: 'ana', kind: 'person', event: 'h2' });
  const unknownActor = projectClaims([
    { seq: 1, body_hash: 'h1', type: 'posted', actor: 'mystery', at: '2026-11-30T00:00:00Z', evidence: [{ kind: 'reported', url: 'https://example.test/m', claim: 'Someone said so.', reported_by: 'mystery' }] },
    { seq: 2, body_hash: 'h2', type: 'claim_approved', actor: 'mystery', at: '2026-11-30T00:00:00Z', approves: 'h1' },
  ], { item: 'demo', asOf: '2026-12-01T00:00:00Z' });
  assert.equal(unknownActor.claims[0].authority, 'ai_proposed', 'an actor of unknown kind is never treated as a person');
});

test('T06: a fork never inherits approval', () => {
  const view = project(fixture.cases.find(entry => entry.name.startsWith('forked')));
  assert.equal(view.claims[0].approvalReceipt, null);
  assert.equal(view.claims[0].forkedFrom.item, 'demo');
  assert.equal(validateClaim({ ...view.claims[0], authority: 'human_confirmed', approvalReceipt: { by: 'lead', kind: 'person', event: 'h5' } }).ok, false);
  const stillBlocked = projectClaims([...structuredClone(fixture.cases.find(entry => entry.name.startsWith('forked')).events),
    { seq: 6, body_hash: 'h6', type: 'claim_approved', actor: 'lead', at: '2026-11-28T00:00:00Z', approves: 'h5' }], { item: 'fork-1', asOf: '2026-12-01T00:00:00Z', actors: { lead: 'person' } });
  assert.equal(stillBlocked.claims[0].authority, 'observed');
  assert.ok(stillBlocked.diagnostics.some(entry => entry.code === 'approval_without_target'));
});

test('T08: contradictions stay separate and nothing resolves them', () => {
  const view = project(fixture.cases.find(entry => entry.name.startsWith('conflict:')));
  const [target, ...rest] = view.claims;
  assert.equal(rest.length, 2);
  assert.equal(target.text, 'Volume is flat.', 'the original claim keeps its own text');
  assert.equal(target.evidentialStatus, 'contested');
  assert.equal(target.lifecycle, 'active', 'no auto-resolution: neither side is withdrawn or superseded');
  assert.ok(rest.every(claim => claim.kind === 'contradiction' && claim.lifecycle === 'active'));
  assert.equal(view.links.length, 2);
  assert.ok(view.links.every(link => link.type === 'contradicts' && link.to === target.id));
  assert.ok(!view.claims.some(claim => claim.evidentialStatus === 'refuted'), 'two opposing claims never refute by count');
});

test('T17: invalid claims, duplicate ids, dangling links and cycles fail validation', () => {
  const good = project(fixture.cases[0]).claims[0];
  assert.deepEqual(validateClaim(good), { ok: true, errors: [] });
  const broken = [
    { ...good, id: '' }, { ...good, kind: 'rumor' }, { ...good, text: '' }, { ...good, actor: { kind: 'robot' } },
    { ...good, authority: 'trusted' }, { ...good, lifecycle: 'alive' }, { ...good, evidentialStatus: 'true' },
    { ...good, sources: [] }, { ...good, sources: [{ availability: 'maybe' }] },
    { ...good, sources: [{ ...good.sources[0], freshness: 'stale' }] },
    { ...good, sources: [{ ...good.sources[0], origin: 'agent' }] },
    { ...good, redaction: 'secret' }, { ...good, redaction: 'erased' },
    
    { ...good, authority: 'system_verified' },
  ];
  for (const claim of broken) assert.equal(validateClaim(claim).ok, false, JSON.stringify(claim).slice(0, 80));
  const decision = { ...good, kind: 'decision', evidentialStatus: null, rationale: 'Because.', rationaleStatus: 'recorded' };
  assert.equal(validateClaim(decision).ok, true);
  assert.match(validateClaim({ ...decision, rationale: undefined }).errors.join(), /needs rationale/);
  assert.match(validateClaim({ ...decision, rationale: null, rationaleStatus: 'recorded' }).errors.join(), /marked unknown/);
  assert.equal(validateClaim({ ...decision, rationale: null, rationaleStatus: 'unknown' }).ok, true);
  assert.equal(validateClaim(null).ok, false);
  const other = { ...good, id: 'claim:other' };
  const link = (type, from, to) => ({ type, from, to });
  assert.equal(validateClaimSet([good, other], [link('supports', good.id, other.id)]).ok, true);
  assert.match(validateClaimSet([good, { ...other, id: good.id }]).errors.join(), /duplicate id/);
  assert.match(validateClaimSet([good], [link('supports', good.id, 'claim:missing')]).errors.join(), /dangling/);
  assert.match(validateClaimSet([good], [link('supports', 'claim:missing', good.id)]).errors.join(), /dangling/);
  assert.match(validateClaimSet([good, other], [link('likes', good.id, other.id)]).errors.join(), /link type/);
  assert.match(validateClaimSet([good], [link('supports', good.id, good.id)]).errors.join(), /self link/);
  for (const type of ['supersedes', 'derived_from']) {
    assert.match(validateClaimSet([good, other], [link(type, good.id, other.id), link(type, other.id, good.id)]).errors.join(), new RegExp(`${type} cycle`));
    assert.equal(validateClaimSet([good, other], [link(type, good.id, other.id)]).ok, true);
  }
  assert.equal(validateClaimSet([good, other], [link('supports', good.id, other.id), link('supports', other.id, good.id)]).ok, true, 'mutual support is not a cycle error');
});

test('contract: axes and permitted transitions are fixed and kept separate', () => {
  assert.deepEqual(Object.keys(TRANSITIONS).sort(), ['authority', 'evidentialStatus', 'lifecycle']);
  assert.deepEqual(Object.keys(TRANSITIONS.authority).sort(), [...AUTHORITY].sort());
  assert.deepEqual(Object.keys(TRANSITIONS.lifecycle).sort(), [...LIFECYCLE].sort());
  assert.deepEqual(Object.keys(TRANSITIONS.evidentialStatus).sort(), [...EVIDENTIAL].sort());
  const claim = project(fixture.cases[1]).claims[0]; // observed, active, unverified, reported
  const moved = transition(claim, 'lifecycle', 'withdrawn');
  assert.equal(moved.lifecycle, 'withdrawn');
  assert.equal(claim.lifecycle, 'active', 'the original is untouched');
  assert.equal(moved.authority, claim.authority);
  assert.equal(moved.evidentialStatus, claim.evidentialStatus);
  assert.throws(() => transition(moved, 'lifecycle', 'active'), /not permitted/);
  assert.throws(() => transition(claim, 'lifecycle', 'draft'), /not permitted/);
  assert.throws(() => transition(claim, 'evidentialStatus', 'refuted'), /not permitted/);
  const stale = project(fixture.cases.find(entry => entry.name.startsWith('stale: a documented'))).claims[0];
  assert.throws(() => transition(stale, 'evidentialStatus', 'supported'), /invalid claim/, 'support needs a fresh source');
  assert.throws(() => transition(claim, 'confidence', 0.9), /unknown axis/);
  assert.equal(transition(claim, 'evidentialStatus', 'contested').evidentialStatus, 'contested');
  assert.throws(() => transition(claim, 'authority', 'ai_proposed'), /not permitted/);
  assert.equal(transition(claim, 'authority', 'system_verified', { verification: { kind: 'service', by: 'checker' } }).authority, 'system_verified');
  assert.throws(() => transition(claim, 'authority', 'system_verified', { verification: { kind: 'person', by: 'ana' } }), ClaimError);
  assert.throws(() => transition({ ...claim, authority: 'human_confirmed', approvalReceipt: { by: 'ana', kind: 'person', event: 'h' } }, 'authority', 'observed'), /not permitted/);
  assert.equal(Object.keys(claim).some(key => /confidence|score/i.test(key)), false, 'no numeric confidence stands in for the axes');
});

test('T22: restricted evidence cannot leak through an otherwise visible view or summary', () => {
  const entry = fixture.cases.find(item => item.name.startsWith('restricted: a viewer outside'));
  const outsider = project(entry);
  const dump = canonicalJson(outsider) + summarizeView(outsider).join('\n');
  for (const secret of ['Budget line 7', 'secret-budget', 'overspent', 'h1', 'finance', 'ana']) assert.ok(!dump.includes(secret), secret);
  assert.deepEqual(outsider.claims[0].sources.map(source => source.availability), ['restricted']);
  const insider = projectClaims(structuredClone(entry.events), { ...entry.opts, viewer: { groups: ['finance'] } });
  assert.match(canonicalJson(insider), /Budget line 7/);
  // A restricted contradiction changes nothing an outsider can see: no link, no status change, no extra claim.
  const hidden = project(fixture.cases.find(item => item.name.startsWith('restricted contradiction')));
  const hiddenDump = canonicalJson(hidden);
  for (const secret of ['vendor missed', 'contract date', 'legal', 'h3']) assert.ok(!hiddenDump.includes(secret), secret);
  assert.equal(hidden.claims.length, 1);
  assert.equal(hidden.claims[0].evidentialStatus, 'unverified');
  const allowed = projectClaims(structuredClone(fixture.cases.find(item => item.name.startsWith('restricted contradiction')).events),
    { ...fixture.cases.find(item => item.name.startsWith('restricted contradiction')).opts, viewer: { groups: ['legal'] } });
  assert.equal(allowed.claims[0].evidentialStatus, 'contested');
  assert.equal(allowed.links.length, 1);
  // A visible claim that cites a restricted source names the state, not the source.
  const cited = projectClaims([
    { seq: 1, body_hash: 'r1', type: 'posted', actor: 'ana', at: '2026-11-25T00:00:00Z', restricted_to: ['legal'], comment: 'x' },
    { seq: 2, body_hash: 'r2', type: 'specced', actor: 'ana', at: '2026-11-28T00:00:00Z',
      ledger: [{ id: 'ledger:cccccccccccccccccccccccc', kind: 'assumption', text: 'Rule applies.', status: 'observed', refs: ['r1'] }] },
  ], { item: 'demo', asOf: '2026-12-01T00:00:00Z', actors: { ana: 'person' }, viewer: { groups: [] } });
  assert.deepEqual(cited.claims[0].sources.map(source => [source.availability, source.event, source.url]), [['restricted', null, null]]);
  assert.equal(cited.claims[0].evidentialStatus, 'unverified');
});

test('T24: an unavailable source is marked unknown and no rationale is invented', () => {
  const unknown = project(fixture.cases.find(entry => entry.name.startsWith('unknown:')));
  assert.ok(unknown.claims.every(claim => claim.sources.length === 1 && claim.sources[0].availability === 'unknown' && claim.sources[0].event === null));
  assert.ok(unknown.claims.every(claim => claim.evidentialStatus !== 'supported'));
  const noReason = project(fixture.cases.find(entry => entry.name.startsWith('unknown rationale'))).claims[0];
  assert.equal(noReason.rationale, null);
  assert.equal(noReason.rationaleStatus, 'unknown');
  const erasedDecision = projectClaims([{ seq: 1, body_hash: 'd1', type: 'decided', actor: 'lead', at: '2026-11-30T00:00:00Z', disposition: 'defer', reason: 'Private reason.', erased: true }],
    { item: 'demo', asOf: '2026-12-01T00:00:00Z', actors: { lead: 'person' } }).claims[0];
  assert.equal(erasedDecision.rationale, '[erased]');
  assert.equal(erasedDecision.rationaleStatus, 'erased');
  assert.ok(!canonicalJson(erasedDecision).includes('Private reason'));
  assert.equal(erasedDecision.authority, 'observed', 'an erased decision keeps no approval it can no longer show');
  let dangling;
  assert.doesNotThrow(() => { dangling = projectClaims([{ seq: 2, body_hash: 'h2', type: 'specced', actor: 'ana', at: '2026-11-28T00:00:00Z',
    ledger: [{ id: 'ledger:dddddddddddddddddddddddd', kind: 'assumption', text: 'Cites a record we no longer have.', status: 'observed', refs: ['missing'] }] }],
  { item: 'demo', asOf: '2026-12-01T00:00:00Z', actors: { ana: 'person' } }); });
  assert.deepEqual(dangling.claims[0].sources.map(source => source.availability), ['unknown']);
  assert.equal(dangling.claims[0].evidentialStatus, 'unverified');
});

test('erased sources stay explicit and keep their place', () => {
  const view = project(fixture.cases.find(entry => entry.name.startsWith('erased: an erased source')));
  assert.equal(view.claims.length, 1);
  assert.equal(view.claims[0].text, '[erased]');
  assert.ok(!canonicalJson(view).includes('private note') && !canonicalJson(view).includes('example.test'));
  assert.equal(view.claims[0].sources[0].availability, 'erased');
});

test('summary always carries status and source state, and never drops a claim', () => {
  for (const entry of fixture.cases) {
    const view = project(entry);
    const lines = summarizeView(view);
    assert.equal(lines.length, view.claims.length);
    for (const [index, line] of lines.entries()) {
      assert.ok(line.includes(`/${view.claims[index].evidentialStatus ?? 'n/a'}]`), line);
      assert.ok(line.includes('(sources: '), line);
    }
  }
  const lines = summarizeView(project(fixture.cases.find(entry => entry.name.startsWith('stale: a documented'))));
  assert.match(lines[0], /stale/);
  assert.match(summarizeView(project(fixture.cases.find(entry => entry.name.startsWith('forked'))))[0], /forked/);
});

test('a claim set from the projection of every fixture validates, and stale sources never support', () => {
  for (const entry of fixture.cases) {
    const view = project(entry);
    for (const claim of view.claims) {
      assert.equal(validateClaim(claim).ok, true, `${entry.name}: ${claim.text}`);
      if (claim.evidentialStatus === 'supported') assert.ok(claim.sources.some(source => source.freshness === 'fresh' && source.availability === 'available' && source.origin !== 'agent'));
    }
  }
});

test('T17: each contract rule fails for its own reason', () => {
  const base = { ...project(fixture.cases[1]).claims[0] }; // unverified, so only the rule under test can fail
  const cases = [
    [{ sources: [] }, /at least one source/],
    [{ sources: [{ availability: 'maybe' }] }, /source.availability/],
    [{ redaction: 'secret' }, /redaction not allowed/],
    [{ redaction: 'erased', text: 'visible text' }, /placeholder/],
    [{ redaction: 'erased', text: '[erased]' }, /locators/],
    [{ actor: { kind: 'agent', id: 'bot' }, authority: 'observed' }, /agent-authored/],
    [{ authority: 'human_confirmed' }, /person approval receipt/],
    [{ authority: 'system_verified' }, /service verification/],
  ];
  for (const [change, pattern] of cases) assert.match(validateClaim({ ...base, ...change }).errors.join('|'), pattern, JSON.stringify(change));
  assert.equal(validateClaim({ ...base, redaction: 'erased', text: '[erased]', sources: [{ type: 'erased', availability: 'erased', url: null }] }).ok, true);
  const contested = transition(base, 'evidentialStatus', 'contested');
  const refuted = transition(contested, 'evidentialStatus', 'refuted');
  assert.throws(() => transition(refuted, 'evidentialStatus', 'supported'), /not permitted/);
  assert.equal(transition(refuted, 'evidentialStatus', 'contested').evidentialStatus, 'contested');
});

test('projection: ledger status, missing dates, order and hidden neighbours', () => {
  const opts = { item: 'demo', asOf: '2026-12-01T00:00:00Z', actors: { ana: 'person', ben: 'person' } };
  const entry = status => ({ id: 'ledger:eeeeeeeeeeeeeeeeeeeeeeee', kind: 'assumption', text: 'Staffing is enough.', status, refs: [] });
  // A ledger status of contradicted is contested even before any contradiction event exists.
  const contradicted = projectClaims([{ seq: 1, body_hash: 'a', type: 'specced', actor: 'ana', at: '2026-11-28T00:00:00Z', ledger: [entry('contradicted')] }], opts);
  assert.equal(contradicted.claims[0].evidentialStatus, 'contested');
  // Evidence with no date cannot be fresh, so it cannot support.
  const undated = projectClaims([{ seq: 1, body_hash: 'a', type: 'posted', actor: 'ana', evidence: [{ kind: 'documented', url: 'https://example.test/u', claim: 'Undated record.' }] }], opts);
  assert.equal(undated.claims[0].evidentialStatus, 'unverified');
  assert.equal(undated.claims[0].sources[0].freshness, 'unknown');
  // The latest spec wins no matter what order the events arrive in.
  const events = [
    { seq: 1, body_hash: 'a', type: 'specced', actor: 'ana', at: '2026-11-27T00:00:00Z', ledger: [entry('unverified')] },
    { seq: 2, body_hash: 'b', type: 'specced', actor: 'ana', at: '2026-11-28T00:00:00Z', ledger: [entry('reported')] },
  ];
  for (const order of [events, [...events].reverse()]) {
    const view = projectClaims(structuredClone(order), opts);
    assert.equal(view.claims.length, 1);
    assert.equal(view.claims[0].event, 'b');
  }
  // An erased or restricted decision or ledger entry reports unknown status, not the status it had.
  const erasedSpec = projectClaims([{ seq: 1, body_hash: 'a', type: 'specced', actor: 'ana', at: '2026-11-28T00:00:00Z', erased: true, ledger: [entry('contradicted')] }], opts);
  assert.equal(erasedSpec.claims[0].evidentialStatus, 'unknown');
  const erasedDecision = projectClaims([{ seq: 1, body_hash: 'd', type: 'decided', actor: 'ana', at: '2026-11-28T00:00:00Z', erased: true, disposition: 'defer' }], opts);
  assert.equal(erasedDecision.claims[0].evidentialStatus, null);
  // A visible contradiction of a hidden claim shows no link to it.
  const hiddenTarget = [
    { seq: 1, body_hash: 'a', type: 'specced', actor: 'ana', at: '2026-11-28T00:00:00Z', restricted_to: ['legal'], ledger: [entry('unverified')] },
    { seq: 2, body_hash: 'b', type: 'commented', actor: 'ben', at: '2026-11-29T00:00:00Z', comment: 'Staffing is short.', resolves: { ledger_id: 'ledger:eeeeeeeeeeeeeeeeeeeeeeee', claim: 'contradicts' } },
  ];
  assert.equal(projectClaims(structuredClone(hiddenTarget), { ...opts, viewer: { groups: [] } }).links.length, 0);
  assert.equal(projectClaims(structuredClone(hiddenTarget), { ...opts, viewer: { groups: ['legal'] } }).links.length, 1);
});

test('a decision or rejection has no evidential status, and every other kind must have one', () => {
  const view = project(fixture.cases.find(entry => entry.name.startsWith('unknown rationale')));
  const decision = view.claims[0];
  assert.equal(decision.evidentialStatus, null);
  assert.equal(validateClaim(decision).ok, true);
  assert.match(validateClaim({ ...decision, evidentialStatus: 'supported' }).errors.join(), /evidentialStatus null/);
  assert.match(validateClaim({ ...decision, evidentialStatus: 'unverified' }).errors.join(), /evidentialStatus null/);
  const rejection = { ...decision, kind: 'rejection' };
  assert.equal(validateClaim(rejection).ok, true);
  assert.equal(validateClaim({ ...rejection, evidentialStatus: 'unknown' }).ok, false);
  const evidence = project(fixture.cases[1]).claims[0];
  for (const kind of ['evidence', 'assumption', 'question', 'contradiction']) assert.match(validateClaim({ ...evidence, kind, evidentialStatus: null }).errors.join(), /evidentialStatus not allowed/, kind);
  assert.throws(() => transition(decision, 'evidentialStatus', 'supported'), /no evidential status/);
  assert.throws(() => transition(rejection, 'evidentialStatus', 'contested'), /no evidential status/);
  assert.equal(transition(decision, 'lifecycle', 'superseded').lifecycle, 'superseded');
  for (const entry of fixture.cases) for (const claim of project(entry).claims) assert.equal(claim.evidentialStatus === null, claim.kind === 'decision', entry.name);
});
