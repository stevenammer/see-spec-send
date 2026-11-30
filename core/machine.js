const open = new Set(['SEEN', 'CHECKED', 'SPECCED', 'SUBMITTED', 'SENDING', 'TRYING']);
const verdicts = new Set(['already_have', 'setting', 'free', 'pay', 'build_needed']);
export const DECISION_OUTCOMES = new Set(['return_for_revision', 'defer', 'redirect', 'resolve_without_build', 'decline', 'prohibited']);
export function validDateOnly(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return year >= 1 && month >= 1 && month <= 12 && day >= 1 && day <= days[month - 1];
}
const decisionMetadataValid = (disposition, metadata) => {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return false;
  const fields = {
    return_for_revision: ['needed', 'next_reviewer'], defer: ['owner', 'review_by', 'trigger', 'interim_work'],
    redirect: ['destination', 'accepted', 'follow_up_owner'], resolve_without_build: ['alternative', 'action_owner'],
    decline: ['reconsider_if'], prohibited: ['policy_class'],
  }[disposition];
  if (!fields || Object.keys(metadata).some(key => !fields.includes(key))) return false;
  const has = key => nonempty(metadata[key]) && metadata[key].length <= 2000;
  if (disposition === 'return_for_revision') return has('needed') && has('next_reviewer');
  if (disposition === 'defer') return has('owner') && (has('review_by') || has('trigger'))
    && (!metadata.review_by || validDateOnly(metadata.review_by))
    && (metadata.interim_work === undefined || has('interim_work'));
  if (disposition === 'redirect') return has('destination') && has('follow_up_owner') && typeof metadata.accepted === 'boolean';
  if (disposition === 'resolve_without_build') return has('alternative') && has('action_owner');
  if (disposition === 'decline') return metadata.reconsider_if === undefined || has('reconsider_if');
  return has('policy_class');
};
const MICROS_PER_USD = 1_000_000;
export const CURRENT_RULES = 3;
export const NOT_BUILT_LABEL = 'Not building';
const DEFAULT_MAX_ITERATIONS = 5;
const DEFAULT_WINDOW_MINUTES = 7 * 24 * 60;
const researchSources = ['internal tools and licenses', 'internal prior work', 'configuration options',
  'open source', 'commercial options', 'process change'];

export const initial = () => ({
  phase: 'SEEN', steward: null, approver: null, specAuthor: null, specHash: null,
  capMicros: null, quorum: 2, spentMicros: 0, approval: 0, artifact: null, helpers: [],
  ineligibleHelpers: [],
});

const fail = refusal => ({ refusal });
const nonempty = value => typeof value === 'string' && value.length > 0;
const array = value => Array.isArray(value);
const result = (context, effects = []) => ({ state: context.phase, context, effects });
const person = who => who?.kind === 'person';
const sourceActor = who => who?.kind === 'source';
const leader = who => person(who) && who.leader === true;
const steward = (state, event, who) => person(who) && event.actor === state.steward;
const addIneligible = (state, id) => state.ineligibleHelpers.includes(id)
  ? state.ineligibleHelpers
  : [...state.ineligibleHelpers, id];
const source = (evidence, actor) => evidence && typeof evidence === 'object'
  && nonempty(evidence.url) && /^https?:\/\//.test(evidence.url)
  && nonempty(evidence.claim) && nonempty(evidence.kind)
  && ['observed', 'reported', 'documented'].includes(evidence.kind)
  && (evidence.kind !== 'reported' || (nonempty(evidence.reported_by) && evidence.reported_by === actor));
const evidenceList = (value, actor) => value === undefined || (array(value) && value.every(evidence => source(evidence, actor)));
const forgedReporter = (value, actor) => array(value)
  && value.some(evidence => evidence?.kind === 'reported' && evidence.reported_by !== actor);
const commentAnchor = (state, event) => {
  if (!nonempty(event.comment) || event.comment.length > 4000) return false;
  if (state.rules >= 2) {
    if (!['comment', 'question', 'concern', 'alternative', 'decline', 'transfer_request'].includes(event.kind)) return false;
    // Only the steward can decline, and a decline answers a specific comment.
    if (event.kind === 'decline' && (event.parent === undefined || event.actor !== state.steward)) return false;
    // A Spec is only a live discussion anchor while it still describes the
    // current SEE. Once SEE changes, discussion must attach to SEE until a
    // replacement Spec is written.
    const current = { see: state.seeHash,
      spec: state.specSeeHash === state.seeHash ? state.specHash : null,
      artifact: state.artifact, ...(state.rules === 3 && state.activePost?.kind === 'send' ? { send: state.activePost.version } : {}) };
    return current[event.anchor_kind] !== undefined && current[event.anchor_kind] !== null
      && event.anchor_hash === current[event.anchor_kind];
  }
  if (!state.specHash && !state.artifact) return event.anchor_kind === undefined && event.anchor_hash === undefined;
  if (event.anchor_kind === 'spec') return event.anchor_hash === state.specHash;
  if (event.anchor_kind === 'artifact') return event.anchor_hash === state.artifact;
  return false;
};

export function usdToMicros(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  const scaled = value * MICROS_PER_USD;
  const micros = Math.round(scaled);
  const tolerance = Number.EPSILON * Math.max(1, Math.abs(scaled)) * 4;
  if (Math.abs(scaled - micros) > tolerance) return null;
  return Number.isSafeInteger(micros) ? micros : null;
}

function currentApproval(state, event) {
  if (event.approval !== state.approval) return fail('approval does not match current approval');
  if (event.spec_hash !== state.specHash) return fail('spec hash does not match approved spec');
  return null;
}

function stopsBuild(state, next, reason) {
  return ['SENDING', 'TRYING'].includes(state.phase) && next !== 'SENDING'
    ? [{ kind: 'build.stop', reason }]
    : [];
}

function validSpec(event) {
  return array(event.must) && array(event.out_of_scope)
    && array(event.how_we_know) && event.how_we_know.length > 0;
}
const validCredits = value => value === undefined || (array(value) && value.every(credit => credit
  && typeof credit.comment === 'string' && ['quoted', 'paraphrased'].includes(credit.mode)));
const validWords = value => value === undefined || (array(value) && value.every(nonempty));

// A handoff in an active Send or Try resets the phase but keeps the old
// stage until the new steward saves an editable Spec.
export const canReopenTransferredSpec = context => context.rules === 3 && context.phase === 'SPECCED'
  && ['send', 'artifact'].includes(context.activePost?.kind);

// Authority is separate so event data cannot grant it.
export function step(state, event, who) {
  const context = typeof state === 'string' ? { ...initial(), phase: state } : state;
  if (!event || typeof event !== 'object' || typeof event.type !== 'string') return fail('invalid event');
  if (event.type === 'credit_note' && person(who) && nonempty(event.person) && nonempty(event.source)
      && nonempty(event.note) && event.note.length <= 2000) return result(context);
  if (!open.has(context.phase)) return fail('terminal state');
  if (forgedReporter(event.evidence, event.actor)) return fail('reported evidence reported_by must equal actor');

  if (context.rules === 3 && !['erased', 'credit_note', 'charged', 'tried', 'failed'].includes(event.type)
      && (!context.activePost || event.post_id !== context.activePost.id || event.post_version !== context.activePost.version)) return fail('frozen or superseded post');
  if (context.rules === 3 && event.type === 'commented' && event.anchor_kind !== context.activePost?.kind) return fail('frozen or superseded post');
  if (context.rules === 3 && event.type === 'revised' && context.activePost?.kind !== 'see') return fail('frozen or superseded post');
  if (context.rules === 3 && event.type === 'specced' && !['see', 'spec'].includes(context.activePost?.kind)
      && !canReopenTransferredSpec(context)) return fail('frozen or superseded post');
  if (event.type === 'commented' && person(who) && commentAnchor(context, event)) return result(context);
  if (event.type === 'commented' && who?.kind === 'agent' && event.actor === 'effort'
      && nonempty(event.comment) && event.comment.length <= 4000 && event.kind === 'agent'
      && nonempty(event.job) && nonempty(event.receipt) && nonempty(event.model)
      && ({ see: context.seeHash, spec: context.specHash, artifact: context.artifact, ...(context.rules === 3 && context.activePost?.kind === 'send' ? { send: context.activePost.version } : {}) })[event.anchor_kind] === event.anchor_hash) return result(context);
  if (event.type === 'checked_in' && person(who) && nonempty(event.note) && event.note.length <= 2000)
    return result(context);
  if (event.type === 'erased' && person(who)) return result(context);
  // An integration may report a problem, but it has no person authority. It
  // cannot choose a steward or move the item beyond the feed's earliest stage.
  if (event.type === 'seen' && context.phase === 'SEEN' && sourceActor(who)
      && nonempty(event.problem) && event.problem.length <= 2000
      && nonempty(event.source_label) && event.source_label.length <= 120
      && ['observed', 'reported', 'documented'].includes(event.honesty_label)) return result(context);
  if (event.type === 'posted' && context.phase === 'SEEN' && !context.steward && context.rules === undefined
      && person(who) && [2, 3].includes(event.rules) && nonempty(event.original) && event.original.length <= 4000) {
    return result({ ...context, rules: event.rules, steward: event.actor, originator: event.actor,
      authors: [event.actor], seeHash: event.body_hash, seeVersion: 1,
      ...(event.rules === 3 ? { activePost: { id: `see:${event.body_hash}`, kind: 'see', version: event.body_hash } } : {}),
      ineligibleHelpers: addIneligible(context, event.actor) });
  }
  if (event.type === 'forked' && context.phase === 'SEEN' && !context.steward && context.rules === undefined
      && person(who) && [2, 3].includes(event.rules) && nonempty(event.original) && event.original.length <= 4000
      && event.parent && nonempty(event.parent.item) && Number.isInteger(event.parent.seq) && nonempty(event.parent.hash)) {
    return result({ ...context, rules: event.rules, steward: event.actor, originator: event.actor,
      authors: [event.actor], seeHash: event.body_hash, seeVersion: 1,
      ...(event.rules === 3 ? { activePost: { id: `see:${event.body_hash}`, kind: 'see', version: event.body_hash } } : {}), parent: event.parent,
      ineligibleHelpers: addIneligible(context, event.actor) });
  }
  if (event.type === 'revised' && context.rules >= 2 && steward(context, event, who)
      && nonempty(event.text) && event.text.length <= 4000 && event.base_hash === context.seeHash
      && validCredits(event.credits)) {
    const invalidates = ['SUBMITTED', 'SENDING', 'TRYING'].includes(context.phase);
    const next = { ...context, phase: invalidates ? 'SPECCED' : context.phase,
      seeHash: event.body_hash, seeVersion: context.seeVersion + 1, sent: null,
      ...(context.rules === 3 ? { activePost: { ...context.activePost, version: event.body_hash } } : {}),
      ...(invalidates ? { superseded: true, supersededArtifact: context.artifact || null } : {}) };
    return result(next, stopsBuild(context, next.phase, event.type));
  }
  if (event.type === 'steward_changed' && leader(who) && nonempty(event.steward)
      && (!(context.rules >= 2) || (nonempty(event.reason) && event.reason.length >= 12))) {
    const ineligibleHelpers = addIneligible(context, event.steward);
    const helpers = context.helpers.filter(id => id !== event.steward);
    const authors = context.rules >= 2 && !context.authors.includes(event.steward)
      ? [...context.authors, event.steward] : context.authors;
    // A new steward receives the branch and its history, not an active build
    // authorization. Advance the approval fence so stale run tokens cannot
    // match a later approval, then require a fresh Send and leader approval.
    const invalidatesApproval = context.rules >= 3 && ['SUBMITTED', 'SENDING', 'TRYING'].includes(context.phase);
    const next = { ...context, steward: event.steward, helpers, ineligibleHelpers, ...(authors ? { authors } : {}),
      ...(invalidatesApproval ? { phase: 'SPECCED', sent: null, approver: null, capMicros: null, spentMicros: 0,
        approval: context.approval + 1, leash: null } : {}) };
    return result(next, invalidatesApproval ? stopsBuild(context, next.phase, event.type) : []);
  }
  if (event.type === 'shelved' && nonempty(event.reason)
      && (leader(who) || steward(context, event, who))) {
    return result({ ...context, phase: 'SHELVED', ...(context.rules === 3 ? { activePost: null } : {}) }, stopsBuild(context, 'SHELVED', event.type));
  }
  if (event.type === 'checked' && !(context.rules >= 2) && context.phase === 'SEEN' && person(who)
      && nonempty(event.problem) && event.problem.length <= 2000
      && array(event.looked) && event.looked.length > 0 && array(event.found)
      && verdicts.has(event.verdict) && evidenceList(event.evidence, event.actor)) {
    const phase = event.verdict === 'already_have' ? 'SHELVED' : 'CHECKED';
    return result({ ...context, phase, steward: event.actor,
      ineligibleHelpers: addIneligible(context, event.actor) });
  }
  if (event.type === 'researched' && context.rules >= 2 && person(who)
      && event.sources && Object.keys(event.sources).length === researchSources.length
      && researchSources.every(source => {
        const entry = event.sources[source];
        return entry && ['checked', 'not connected', 'failed'].includes(entry.status)
          && nonempty(entry.finding) && entry.finding.length <= 2000
          && (entry.status !== 'not connected' || (entry.finding === 'nothing checked' && entry.checkedAt === null));
      })) return result(context);
  if (event.type === 'specced'
      && ((context.rules >= 2 && ['SEEN', 'SPECCED', 'SUBMITTED', 'SENDING', 'TRYING'].includes(context.phase)
        && event.see_hash === context.seeHash && validWords(event.assumptions) && validWords(event.open_questions)) ||
        (!(context.rules >= 2) && ['CHECKED', 'SPECCED', 'SENDING', 'TRYING'].includes(context.phase)))
      && steward(context, event, who) && validSpec(event)
      && (event.base_spec_hash === undefined || event.base_spec_hash === context.specHash)) {
    const next = { ...context, phase: 'SPECCED', specAuthor: event.actor, specHash: event.body_hash || event.spec_hash,
      ...(context.rules >= 2 ? { specSeeHash: event.see_hash, specVersion: (context.specVersion || 0) + 1 } : {}),
      sent: null, artifact: null, helpers: [], superseded: false, supersededArtifact: null,
      ...(context.rules === 3 ? { activePost: { id: context.activePost.kind === 'spec' ? context.activePost.id : `spec:${event.body_hash}`, kind: 'spec', version: event.body_hash } } : {}),
      ineligibleHelpers: addIneligible(context, event.actor) };
    return result(next, stopsBuild(context, 'SPECCED', event.type));
  }
  if (event.type === 'sent' && context.rules >= 2 && context.phase === 'SPECCED'
      && steward(context, event, who) && event.spec_hash === context.specHash
      && context.specSeeHash === context.seeHash && nonempty(event.packet_hash)
      && !(context.decided?.specHash === event.spec_hash && context.decided?.packetHash === event.packet_hash)) {
    return result({ ...context, phase: 'SUBMITTED', sent: { specHash: event.spec_hash, packetHash: event.packet_hash },
      ...(context.rules === 3 ? { activePost: { id: `send:${event.body_hash}`, kind: 'send', version: event.body_hash } } : {}) });
  }
  if (event.type === 'approved' && context.rules >= 2 && context.phase === 'SUBMITTED' && leader(who)
      && !context.authors.includes(event.actor) && event.spec_hash === context.sent?.specHash
      && event.packet_hash === context.sent?.packetHash && nonempty(event.reason) && event.reason.length >= 12
      && usdToMicros(event.cap_usd) !== null && Number.isInteger(event.quorum) && event.quorum >= 1
      && (event.max_iterations === undefined || (Number.isInteger(event.max_iterations) && event.max_iterations >= 1 && event.max_iterations <= 5))
      && (event.window_minutes === undefined || (Number.isInteger(event.window_minutes) && event.window_minutes >= 1))) {
    const maxIterations = event.max_iterations ?? DEFAULT_MAX_ITERATIONS;
    const windowMinutes = event.window_minutes ?? DEFAULT_WINDOW_MINUTES;
    const deadline = new Date(event.at).getTime() + windowMinutes * 60_000;
    if (event.window_minutes !== undefined && (!Number.isFinite(deadline) || Math.abs(deadline) > 8.64e15))
      return fail('approval window is out of range');
    const expiresAt = event.window_minutes === undefined ? (event.expires_at || null)
      : new Date(deadline).toISOString();
    if (event.window_minutes !== undefined && event.expires_at !== undefined && event.expires_at !== expiresAt)
      return fail('approval expiry must match its time window');
    const next = { ...context, phase: 'SENDING', approver: event.actor, capMicros: usdToMicros(event.cap_usd),
      quorum: event.quorum, spentMicros: 0, approval: context.approval + 1, iteration: 0,
      ...(context.rules === 3 ? { activePost: { id: `artifact:${event.body_hash}`, kind: 'artifact', version: event.body_hash }, decisionId: `decision:${event.body_hash}` } : {}),
      leash: { maxIterations, expiresAt, windowMinutes }, decided: { disposition: 'approved', actor: event.actor, at: event.at,
        reason: event.reason, packetHash: event.packet_hash, specHash: event.spec_hash,
        ...(context.rules === 3 ? { bodyHash: event.body_hash } : {}) },
      ineligibleHelpers: addIneligible(context, event.actor) };
    return result(next, [{ kind: 'build.start', approval: next.approval, spec_hash: event.spec_hash, cap_usd: event.cap_usd }]);
  }
  if (event.type === 'decided' && context.rules === 3 && context.phase === 'SUBMITTED' && leader(who)
      && !context.authors.includes(event.actor) && DECISION_OUTCOMES.has(event.disposition)
      && event.spec_hash === context.sent?.specHash && event.packet_hash === context.sent?.packetHash
      && nonempty(event.reason) && event.reason.length >= 12 && nonempty(event.reason_code)
      && event.reason_code.length <= 120 && decisionMetadataValid(event.disposition, event.metadata)) {
    const next = { ...context, phase: 'SPECCED', sent: null,
      ...(context.rules === 3 ? { activePost: event.disposition === 'return_for_revision'
        ? { id: `spec:${event.body_hash}`, kind: 'spec', version: context.specHash } : null,
        decisionId: `decision:${event.body_hash}` } : {}),
      decided: { disposition: event.disposition, actor: event.actor, at: event.at, reason: event.reason,
        reasonCode: event.reason_code, metadata: event.metadata, packetHash: event.packet_hash, specHash: event.spec_hash,
        bodyHash: event.body_hash } };
    return result(next);
  }
  if (event.type === 'approved' && !(context.rules >= 2) && context.phase === 'SPECCED' && leader(who)
      && event.actor !== context.steward && nonempty(event.spec_hash)
      && (context.specAuthor ? event.actor !== context.specAuthor : !context.ineligibleHelpers.includes(event.actor))
      && event.spec_hash === context.specHash && usdToMicros(event.cap_usd) !== null
      && Number.isInteger(event.quorum) && event.quorum >= 1) {
    const next = { ...context, phase: 'SENDING', approver: event.actor,
      capMicros: usdToMicros(event.cap_usd), quorum: event.quorum, spentMicros: 0,
      approval: context.approval + 1, ineligibleHelpers: addIneligible(context, event.actor) };
    return result(next, [{ kind: 'build.start', approval: next.approval,
      spec_hash: event.spec_hash, cap_usd: event.cap_usd }]);
  }
  if (['returned', 'not_built'].includes(event.type) && context.rules >= 2 && context.phase === 'SUBMITTED' && leader(who)
      && !context.authors.includes(event.actor) && event.spec_hash === context.sent?.specHash
      && event.packet_hash === context.sent?.packetHash && nonempty(event.reason) && event.reason.length >= 12
      && (event.restricted_evidence === undefined || (nonempty(event.restricted_evidence) && event.restricted_evidence.startsWith('a restricted source exists; ask ')))
      && (event.pivot_note === undefined || nonempty(event.pivot_note)))
    return result({ ...context, phase: 'SPECCED', sent: null,
      ...(context.rules === 3 ? { activePost: event.type === 'returned' ? { id: `spec:${event.body_hash}`, kind: 'spec', version: context.specHash } : null, decisionId: `decision:${event.body_hash}` } : {}),
      decided: { disposition: event.type, actor: event.actor,
      at: event.at, reason: event.reason, packetHash: event.packet_hash, specHash: event.spec_hash,
      ...(event.restricted_evidence ? { restrictedEvidence: event.restricted_evidence } : {}),
      ...(event.pivot_note ? { pivotNote: event.pivot_note } : {}),
      ...(context.rules === 3 ? { bodyHash: event.body_hash } : {}) } });
  if (event.type === 'experiment_not_helpful' && context.rules === 3 && context.phase === 'TRYING' && leader(who)
      && !context.authors.includes(event.actor) && event.approval === context.approval
      && event.spec_hash === context.specHash && event.artifact_hash === context.artifact
      && nonempty(event.reason) && event.reason.length >= 12 && nonempty(event.evidence_summary) && nonempty(event.evidence_limits))
    return result({ ...context, phase: 'SPECCED', artifact: null, helpers: [], activePost: null,
      decisionId: `decision:${event.body_hash}`, decided: { disposition: 'experiment_did_not_help', actor: event.actor,
        at: event.at, reason: event.reason, evidenceSummary: event.evidence_summary, evidenceLimits: event.evidence_limits,
        packetHash: context.sent?.packetHash || null, specHash: event.spec_hash, artifactHash: event.artifact_hash, bodyHash: event.body_hash } },
      stopsBuild(context, 'SPECCED', event.type));
  if (event.type === 'op_withdrew' && context.rules === 3 && open.has(context.phase)
      && steward(context, event, who) && nonempty(event.reason))
    return result({ ...context, phase: 'SHELVED', activePost: null, artifact: null, helpers: [],
      decisionId: `decision:${event.body_hash}`, decided: { disposition: 'op_withdrew', actor: event.actor,
        at: event.at, reason: event.reason, bodyHash: event.body_hash } }, stopsBuild(context, 'SHELVED', event.type));
  if (event.type === 'returned' && !(context.rules >= 2) && context.phase === 'SPECCED' && leader(who)
      && nonempty(event.note)) return result({ ...context, phase: 'CHECKED' });
  if (event.type === 'steered' && context.rules >= 2 && ['SENDING', 'TRYING'].includes(context.phase)
      && steward(context, event, who) && event.approval === context.approval && event.spec_hash === context.specHash
      && nonempty(event.instruction) && context.iteration + 1 <= (context.leash?.maxIterations ?? DEFAULT_MAX_ITERATIONS)
      && (!context.leash?.expiresAt || event.at < context.leash.expiresAt)) {
    return result({ ...context, phase: 'SENDING', iteration: context.iteration + 1, artifact: null, helpers: [],
      ...(context.rules === 3 ? { activePost: { id: `artifact:${event.body_hash}`, kind: 'artifact', version: event.body_hash } } : {}) },
      stopsBuild(context, 'SENDING', event.type));
  }
  if (event.type === 'charged' && context.phase === 'SENDING' && who?.kind === 'gateway') {
    const bound = currentApproval(context, event);
    if (bound) return bound;
    const micros = usdToMicros(event.usd);
    if (micros === null) return fail('invalid usd');
    if (context.spentMicros + micros > context.capMicros) return fail('cap exceeded');
    return result({ ...context, spentMicros: context.spentMicros + micros });
  }
  if (event.type === 'tried' && context.phase === 'SENDING' && who?.kind === 'run'
      && nonempty(event.artifact_hash)) {
    const bound = currentApproval(context, event);
    if (bound) return bound;
    if (context.rules >= 2 && event.iteration !== context.iteration) return fail('iteration does not match current iteration');
    // Whoever supplied the try by hand shaped it, so others judge whether it helps. (A model-built try has no person.)
    const deliverer = typeof event.delivered_by === 'string' && event.delivered_by ? event.delivered_by : null;
    return result({ ...context, phase: 'TRYING', artifact: event.artifact_hash, helpers: [],
      ...(deliverer ? { ineligibleHelpers: addIneligible(context, deliverer) } : {}),
      ...(context.rules === 3 ? { activePost: { ...context.activePost, version: event.artifact_hash } } : {}) },
      stopsBuild(context, 'TRYING', event.type));
  }
  if (event.type === 'failed' && ['SENDING', 'TRYING'].includes(context.phase) && who?.kind === 'run') {
    const bound = currentApproval(context, event);
    if (bound) return bound;
    if (context.rules >= 2 && event.iteration !== context.iteration) return fail('iteration does not match current iteration');
    return result({ ...context, phase: 'SPECCED', artifact: null, helpers: [],
      ...(context.rules === 3 ? { activePost: { id: `spec:${event.body_hash}`, kind: 'spec', version: context.specHash } } : {}) },
      stopsBuild(context, 'SPECCED', event.type));
  }
  if (event.type === 'helped' && context.phase === 'TRYING' && person(who)
      && !context.ineligibleHelpers.includes(event.actor)
      && nonempty(event.artifact_hash) && event.artifact_hash === context.artifact
      && evidenceList(event.evidence, event.actor)) {
    const helpers = context.helpers.includes(event.actor) ? context.helpers : [...context.helpers, event.actor];
    return result({ ...context, helpers, phase: helpers.length >= context.quorum ? 'HELPS' : 'TRYING',
      ...(context.rules === 3 && helpers.length >= context.quorum ? { activePost: null } : {}) });
  }
  return fail('event not allowed');
}

export function fold(events = [], resolve = () => undefined) {
  let context = initial();
  let effects = [];
  for (const event of events) {
    const outcome = step(context, event, resolve(event.actor, event));
    if (outcome.refusal) return outcome;
    context = outcome.context;
    effects = effects.concat(outcome.effects);
  }
  return { state: context.phase, context, effects };
}
