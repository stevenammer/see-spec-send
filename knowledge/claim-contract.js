import { createHash } from 'node:crypto';

// Claim contract (decision memory, phase 1). Deterministic, read-only and offline: it defines what a claim record
// must carry and projects existing evidence and SPEC ledger data into a normalized view. Nothing in the running app
// imports this file; it is exercised by tests and fixtures only. No writes, no clock, no network, no model calls.
//
// Three axes stay separate and never collapse into one score:
//   authority        who stands behind the claim
//   lifecycle        where the claim is in its life
//   evidentialStatus what the sources support
// A source can be explicitly unavailable (unknown, restricted, erased). It is never silently dropped.

export const CLAIM_KINDS = Object.freeze(['evidence', 'assumption', 'question', 'decision', 'rejection', 'contradiction']);
export const AUTHORITY = Object.freeze(['observed', 'ai_proposed', 'human_confirmed', 'system_verified']);
export const LIFECYCLE = Object.freeze(['draft', 'active', 'rejected', 'superseded', 'withdrawn', 'expired']);
export const EVIDENTIAL = Object.freeze(['unverified', 'supported', 'contested', 'refuted', 'unknown']);
export const AVAILABILITY = Object.freeze(['available', 'restricted', 'erased', 'unknown']);
// A decision or rejection is an authorized choice, not a truth claim, so its evidential status is null (not applicable).
export const NO_STATUS_KINDS = Object.freeze(['decision', 'rejection']);
export const ACTOR_KINDS = Object.freeze(['person', 'agent', 'service', 'unknown']);
export const LINK_TYPES = Object.freeze(['supports', 'contradicts', 'answers', 'derived_from', 'supersedes']);

// Permitted transitions per axis. Anything not listed is refused.
export const TRANSITIONS = Object.freeze({
  authority: { observed: ['human_confirmed', 'system_verified'], ai_proposed: ['human_confirmed'], human_confirmed: [], system_verified: [] },
  lifecycle: { draft: ['active', 'withdrawn', 'rejected'], active: ['rejected', 'superseded', 'withdrawn', 'expired'], expired: ['superseded'], rejected: [], superseded: [], withdrawn: [] },
  evidentialStatus: { unverified: ['supported', 'contested', 'unknown'], unknown: ['unverified', 'supported', 'contested'], supported: ['contested'], contested: ['supported', 'refuted'], refuted: ['contested'] },
});

export class ClaimError extends Error {
  constructor(message, errors = []) { super(message); this.name = 'ClaimError'; this.errors = errors; }
}

const text = value => typeof value === 'string' && value.length > 0;
const digest = value => createHash('sha256').update(value).digest('hex');
const REDACTED = { restricted: '[restricted]', erased: '[erased]' };

const fresh = source => source.availability === 'available' && source.freshness === 'fresh' && source.origin !== 'agent';

// Returns { ok, errors }. Every rule here is a real contract rule; none is a style check.
export function validateClaim(claim) {
  const errors = [];
  const bad = message => errors.push(message);
  if (!claim || typeof claim !== 'object') return { ok: false, errors: ['claim must be an object'] };
  if (!text(claim.id)) bad('id required');
  if (!CLAIM_KINDS.includes(claim.kind)) bad('kind not allowed');
  if (!text(claim.text)) bad('text required');
  if (!claim.actor || !ACTOR_KINDS.includes(claim.actor.kind)) bad('actor.kind required');
  if (!AUTHORITY.includes(claim.authority)) bad('authority not allowed');
  if (!LIFECYCLE.includes(claim.lifecycle)) bad('lifecycle not allowed');
  if (NO_STATUS_KINDS.includes(claim.kind)) { if (claim.evidentialStatus !== null) bad('decision and rejection claims carry evidentialStatus null'); }
  else if (!EVIDENTIAL.includes(claim.evidentialStatus)) bad('evidentialStatus not allowed');
  const sources = Array.isArray(claim.sources) ? claim.sources : [];
  if (!sources.length) bad('at least one source is required; an unknown source must be stated explicitly');
  for (const source of sources) {
    if (!source || !AVAILABILITY.includes(source.availability)) bad('source.availability not allowed');
    else if (source.availability === 'available' && !text(source.type)) bad('available source needs a type');
  }
  if (claim.redaction !== undefined && claim.redaction !== null) {
    if (!REDACTED[claim.redaction]) bad('redaction not allowed');
    else if (claim.text !== REDACTED[claim.redaction]) bad('redacted claim must carry the placeholder text');
    else if (sources.some(source => source.url || source.locator)) bad('redacted claim must not carry source locators');
  }
  // Approval rules: agent words never become a human-approved claim without a person's receipt.
  const receipt = claim.approvalReceipt;
  if (claim.authority === 'human_confirmed') {
    if (!receipt || receipt.kind !== 'person' || !text(receipt.by) || !text(receipt.event)) bad('human_confirmed needs a person approval receipt');
  }
  if (claim.authority === 'system_verified' && claim.verification?.kind !== 'service') bad('system_verified needs a service verification');
  if (claim.authority === 'ai_proposed' && !['draft', 'withdrawn', 'rejected'].includes(claim.lifecycle)) bad('ai_proposed claims cannot be active');
  if (claim.actor?.kind === 'agent' && claim.authority !== 'ai_proposed' && !receipt && claim.authority !== 'system_verified') bad('agent-authored claim must be ai_proposed');
  // Evidence rules: support needs a fresh, available source that did not come from an agent.
  if (claim.evidentialStatus === 'supported' && !sources.some(fresh)) bad('supported needs an available, fresh, non-agent source');
  if (claim.kind === 'decision' && claim.rationale === undefined) bad('decision needs rationale or an explicit null');
  if (claim.kind === 'decision' && claim.rationale === null && claim.rationaleStatus !== 'unknown' && claim.rationaleStatus !== 'erased') bad('missing rationale must be marked unknown');
  if (claim.forkedFrom && (claim.approvalReceipt || claim.authority === 'human_confirmed')) bad('a fork does not inherit approval');
  return { ok: errors.length === 0, errors };
}

// Apply one permitted transition and return a new claim. The original is never changed.
export function transition(claim, axis, to, context = {}) {
  if (!TRANSITIONS[axis]) throw new ClaimError(`unknown axis: ${axis}`);
  if (axis === 'evidentialStatus' && NO_STATUS_KINDS.includes(claim.kind)) throw new ClaimError('a decision or rejection has no evidential status');
  const from = claim[axis];
  if (!TRANSITIONS[axis][from]?.includes(to)) throw new ClaimError(`${axis}: ${from} -> ${to} is not permitted`);
  const next = structuredClone(claim);
  next[axis] = to;
  if (axis === 'authority' && to === 'human_confirmed') {
    const approval = context.approval;
    if (!approval || approval.kind !== 'person' || !text(approval.by) || !text(approval.event)) throw new ClaimError('human approval needs a person receipt');
    next.approvalReceipt = { by: approval.by, kind: 'person', event: approval.event };
    if (next.lifecycle === 'draft') next.lifecycle = 'active';
  }
  if (axis === 'authority' && to === 'system_verified') {
    if (context.verification?.kind !== 'service') throw new ClaimError('system verification needs a service');
    next.verification = { kind: 'service', by: context.verification.by };
  }
  const { ok, errors } = validateClaim(next);
  if (!ok) throw new ClaimError(`transition leaves an invalid claim: ${errors.join('; ')}`, errors);
  return next;
}

// Validates a whole set: each claim, duplicate ids, dangling or self links, and cycles where order matters.
export function validateClaimSet(claims, links = []) {
  const errors = [];
  const ids = new Set();
  for (const claim of claims) {
    for (const message of validateClaim(claim).errors) errors.push(`${claim?.id ?? '?'}: ${message}`);
    if (ids.has(claim?.id)) errors.push(`duplicate id ${claim.id}`);
    ids.add(claim?.id);
  }
  for (const link of links) {
    if (!LINK_TYPES.includes(link?.type)) { errors.push(`link type not allowed: ${link?.type}`); continue; }
    if (!ids.has(link.from) || !ids.has(link.to)) errors.push(`dangling link ${link.type} ${link.from} -> ${link.to}`);
    if (link.from === link.to) errors.push(`self link ${link.from}`);
  }
  for (const type of ['supersedes', 'derived_from']) {
    const edges = new Map();
    for (const link of links.filter(entry => entry?.type === type)) edges.set(link.from, [...(edges.get(link.from) || []), link.to]);
    const state = new Map();
    const visit = id => {
      if (state.get(id) === 1) return true;
      if (state.get(id) === 2) return false;
      state.set(id, 1);
      const cyclic = (edges.get(id) || []).some(visit);
      state.set(id, 2);
      return cyclic;
    };
    if ([...edges.keys()].some(visit)) errors.push(`${type} cycle`);
  }
  return { ok: errors.length === 0, errors };
}

const DECISIONS = new Set(['approved', 'returned', 'not_built', 'decided', 'experiment_not_helpful', 'op_withdrew']);
const DAY = 86_400_000;

// Projects frozen events (the same shape closeout reads) into a normalized, read-only view.
// opts: { item, asOf (ISO, required), staleAfterDays = 90, viewer: { groups }, actors: { id: 'person'|'agent'|'service' } }
// Order of the input never matters: events are sorted by seq. The output holds no clock reading.
export function projectClaims(events, opts = {}) {
  const asOf = Date.parse(opts.asOf);
  if (!Number.isFinite(asOf)) throw new ClaimError('asOf is required');
  const staleMs = (Number.isInteger(opts.staleAfterDays) ? opts.staleAfterDays : 90) * DAY;
  const groups = new Set(opts.viewer?.groups || []);
  const item = opts.item || '';
  const sorted = [...events].sort((a, b) => a.seq - b.seq);
  const byHash = new Map(sorted.map(event => [event.body_hash, event]));
  const actorKind = id => ACTOR_KINDS.includes(opts.actors?.[id]) ? opts.actors[id] : 'unknown';
  const diagnostics = [];
  const note = (code, event) => diagnostics.push({ code, seq: event?.seq ?? null });

  const availabilityOf = event => {
    if (!event) return 'unknown';
    if (event.erased === true) return 'erased';
    if (Array.isArray(event.restricted_to) && !event.restricted_to.some(group => groups.has(group))) return 'restricted';
    return 'available';
  };
  const freshnessOf = event => {
    const at = Date.parse(event?.at);
    if (!Number.isFinite(at)) return 'unknown';
    return asOf - at > staleMs ? 'stale' : 'fresh';
  };
  const sourceFor = (event, extra = {}) => {
    const availability = availabilityOf(event);
    const open = availability === 'available';
    return { type: open ? (extra.type || 'event') : availability, event: open ? event.body_hash : null,
      url: open ? extra.url || null : null, evidenceKind: open ? extra.evidenceKind || null : null,
      origin: actorKind(event?.actor), availability, observedAt: open ? event.at ?? null : null,
      freshness: open ? freshnessOf(event) : 'unknown' };
  };
  const unknownSource = () => ({ type: 'none', event: null, url: null, evidenceKind: null, origin: 'unknown', availability: 'unknown', observedAt: null, freshness: 'unknown' });

  const claims = [];
  const make = (event, index, base) => {
    const kind = actorKind(event.actor);
    const own = availabilityOf(event);
    const forked = event.fork_of ? { item: String(event.fork_of.item ?? ''), event: String(event.fork_of.body_hash ?? '') } : null;
    const claim = {
      id: `claim:${digest(`${item}\0${base.key}`).slice(0, 24)}`,
      kind: base.kind,
      text: own === 'available' ? base.text : REDACTED[own],
      actor: own === 'restricted' ? { kind: 'unknown', id: null } : { kind, id: event.actor ?? null },
      authority: kind === 'agent' || kind === 'unknown' ? 'ai_proposed' : 'observed',
      lifecycle: kind === 'agent' || kind === 'unknown' ? 'draft' : 'active',
      evidentialStatus: base.status,
      sources: own === 'restricted' ? [sourceFor(event)] : base.sources,
      redaction: own === 'available' ? null : own,
      event: own === 'restricted' ? null : event.body_hash,
      forkedFrom: forked,
      approvalReceipt: null,
      order: event.seq * 1000 + index,
      seq: own === 'restricted' ? null : event.seq,
    };
    if (own !== 'available' && base.kind !== 'decision') claim.evidentialStatus = 'unknown';
    if (base.kind === 'decision') {
      claim.rationale = own === 'available' ? base.rationale : own === 'erased' ? REDACTED.erased : null;
      claim.rationaleStatus = own === 'available' ? (base.rationale ? 'recorded' : 'unknown') : own === 'erased' ? 'erased' : 'unknown';
      if (kind === 'person' && !forked && own === 'available') {
        claim.authority = 'human_confirmed'; claim.lifecycle = 'active';
        claim.approvalReceipt = { by: event.actor, kind: 'person', event: event.body_hash };
      } else if (kind === 'person') { claim.authority = 'observed'; claim.lifecycle = forked ? 'draft' : claim.lifecycle; }
      else note('agent_decision_not_authoritative', event);
    }
    if (forked) { claim.authority = kind === 'agent' || kind === 'unknown' ? 'ai_proposed' : 'observed'; claim.lifecycle = 'draft'; claim.approvalReceipt = null; }
    claim.stale = claim.sources.some(source => source.availability === 'available' && source.freshness === 'stale');
    claims.push(claim);
    return claim;
  };
  // Support needs a fresh available non-agent source; anything else stays unverified, never "supported by default".
  const supportOr = (sources, wanted, event) => {
    if (wanted === 'supported' && !sources.some(fresh)) { note('support_missing', event); return 'unverified'; }
    return wanted;
  };

  const ledgerLatest = new Map();
  for (const event of sorted) {
    if (event.type !== 'specced' || !Array.isArray(event.ledger)) continue;
    for (const [index, entry] of event.ledger.entries()) ledgerLatest.set(entry.id, { event, entry, index });
  }
  const ledgerClaim = new Map();
  for (const event of sorted) {
    if (event.erased !== true) for (const [index, value] of (event.evidence || []).entries()) {
      const source = sourceFor(event, { type: 'evidence', url: value.url, evidenceKind: value.kind });
      const wanted = ['observed', 'documented'].includes(value.kind) ? 'supported' : 'unverified';
      make(event, index, { key: `${event.body_hash}\0e${index}`, kind: 'evidence', text: String(value.claim ?? ''), sources: [source],
        status: availabilityOf(event) === 'available' ? supportOr([source], wanted, event) : 'unknown' });
    }
    else for (const [index] of (event.evidence || []).entries()) {
      make(event, index, { key: `${event.body_hash}\0e${index}`, kind: 'evidence', text: '', sources: [sourceFor(event)], status: 'unknown' });
    }
    if (DECISIONS.has(event.type)) {
      const source = sourceFor(event, { type: 'decision' });
      make(event, 900, { key: `${event.body_hash}\0d`, kind: 'decision', text: String(event.disposition || event.type), rationale: text(event.reason) ? event.reason : null,
        sources: [source], status: null });
    }
  }
  for (const { event, entry, index } of [...ledgerLatest.values()].sort((a, b) => a.event.seq - b.event.seq || a.index - b.index)) {
    const sources = (entry.refs || []).map(ref => sourceFor(byHash.get(ref), { type: 'ledger_ref' }));
    const wanted = { unverified: 'unverified', reported: 'unverified', observed: 'supported', answered: 'supported', open: 'unknown', contradicted: 'contested' }[entry.status] || 'unknown';
    const withSources = sources.length ? sources : [unknownSource()];
    const claim = make(event, 100 + index, { key: `${entry.id}`, kind: entry.kind, text: entry.text,
      sources: withSources, status: supportOr(withSources, wanted, event) });
    ledgerClaim.set(entry.id, claim);
  }

  const links = [];
  for (const event of sorted) {
    if (!event.resolves || availabilityOf(event) === 'restricted') continue;
    const target = ledgerClaim.get(event.resolves.ledger_id);
    if (!target) { note('dangling_resolution', event); continue; }
    if (event.resolves.claim === 'contradicts') {
      const source = sourceFor(event, { type: 'contradiction' });
      const contradiction = make(event, 500, { key: `${event.body_hash}\0c`, kind: 'contradiction', text: String(event.comment ?? event.reason ?? ''), sources: [source], status: 'unverified' });
      links.push({ type: 'contradicts', from: contradiction.id, to: target.id });
      if (target.evidentialStatus !== 'refuted') target.evidentialStatus = 'contested';
    } else {
      const other = claims.find(claim => claim.event === event.body_hash);
      if (other) links.push({ type: event.resolves.claim, from: other.id, to: target.id });
      else { note('resolution_without_claim', event); }
    }
  }
  // Only a person can approve, and only by a separate event naming the claim's event. Agent text never counts.
  for (const event of sorted) {
    if (event.type !== 'claim_approved') continue;
    if (actorKind(event.actor) !== 'person' || availabilityOf(event) !== 'available') { note('approval_ignored', event); continue; }
    const targets = claims.filter(claim => claim.event === event.approves && claim.redaction === null && !claim.forkedFrom);
    if (!targets.length) { note('approval_without_target', event); continue; }
    for (const claim of targets) {
      const at = claims.indexOf(claim);
      try { claims[at] = transition(claim, 'authority', 'human_confirmed', { approval: { kind: 'person', by: event.actor, event: event.body_hash } }); }
      catch { note('approval_refused', event); }
    }
  }

  const visibleIds = new Set(claims.filter(claim => claim.redaction !== 'restricted').map(claim => claim.id));
  const out = claims.sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : 1)).map(({ order, ...claim }) => claim);
  return {
    version: 1,
    item,
    asOf: opts.asOf,
    claims: out,
    links: links.filter(link => visibleIds.has(link.from) && visibleIds.has(link.to))
      .sort((a, b) => `${a.type}${a.from}${a.to}` < `${b.type}${b.from}${b.to}` ? -1 : 1),
    diagnostics: diagnostics.sort((a, b) => (a.seq ?? -1) - (b.seq ?? -1) || (a.code < b.code ? -1 : 1)),
  };
}

// One line per claim. Status and source state are always present (D3); redacted claims carry only their placeholder.
export function summarizeView(view) {
  return view.claims.map(claim => {
    const sources = claim.sources.map(source => source.availability).join('+');
    const flags = [claim.stale ? 'stale' : '', claim.forkedFrom ? 'forked' : ''].filter(Boolean).join(',');
    return `[${claim.authority}/${claim.lifecycle}/${claim.evidentialStatus ?? 'n/a'}] ${claim.text} (sources: ${sources}${flags ? `; ${flags}` : ''})`;
  });
}

export const canonicalJson = value => JSON.stringify(value, (key, entry) =>
  entry && typeof entry === 'object' && !Array.isArray(entry) ? Object.fromEntries(Object.keys(entry).sort().map(name => [name, entry[name]])) : entry);
export const viewDigest = view => digest(canonicalJson(view));
