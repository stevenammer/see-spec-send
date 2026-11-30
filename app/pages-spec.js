import { renderEffortStatus } from './pages-effort.js';
import { lineDiff } from '../core/diff.js';
import { canReopenTransferredSpec } from '../core/machine.js';
import { renderThread } from './pages-thread.js';
import { forkForm, scopeFields, renderEffortAllowance } from './pages.js';

const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
import { shell } from './layout.js';

export function specPage(item, events, person, leader = false) {
  const context = item.context;
  const specs = events.filter(event => event.type === 'specced');
  const current = specs.at(-1);
  if (!current) return shell('Spec', '<p class="backlink"><a href="/">Back to the work</a></p><h1>Spec</h1><p>No spec has been written yet.</p>', { leader });
  const active = context.rules !== 3 || context.activePost?.kind === 'spec';
  const own = active && context.steward === person;
  const reopening = canReopenTransferredSpec(context) && context.steward === person;
  const fields = key => escape((current[key] || []).join('\n'));
  const ledger = current.ledger || [];
  const ledgerControls = ledger.length ? `<input type="hidden" name="ledger_json" value="${escape(JSON.stringify(ledger))}">${ledger.map(entry => {
    const choices = entry.kind === 'assumption' ? ['unverified', 'observed', 'reported', 'contradicted'] : ['open', 'answered'];
    const claims = events.filter(event => event.type === 'commented' && event.resolves?.ledger_id === entry.id);
    return `<label>${escape(entry.text)} status<select name="ledger_status_${escape(entry.id)}">${choices.map(status => `<option value="${status}"${entry.status === status ? ' selected' : ''}>${status}</option>`).join('')}</select></label>${claims.length ? `<label>Linked comment<select name="ledger_ref_${escape(entry.id)}"><option value="">Keep current links</option>${claims.map(comment => `<option value="${escape(comment.body_hash)}">${escape(comment.actor)}: ${escape(comment.comment.slice(0, 100))}</option>`).join('')}</select></label>` : ''}`;
  }).join('')}` : '';
  const estimateFields = `<fieldset><legend>Add estimate (optional)</legend><label>Dimension<select name="estimate_dimension"><option value="">None</option><option value="build_spend">Build spend</option><option value="people_time">People time</option><option value="recurring_cost">Recurring cost</option><option value="calendar_time">Calendar time</option></select></label><label>Low<input name="estimate_low" type="number" min="0" step="any"></label><label>High<input name="estimate_high" type="number" min="0" step="any"></label><label>Unit<input name="estimate_unit"></label><label>Based on<textarea name="estimate_basis"></textarea></label><label>Basis type<select name="estimate_basis_kind"><option value="author_judgment">Author judgment</option><option value="gateway_policy">Gateway policy</option><option value="prior_item">Prior item</option><option value="document">Document</option></select></label><label>What's unknown<textarea name="estimate_unknowns"></textarea></label><label>Cheaper alternative<textarea name="estimate_alternatives"></textarea></label></fieldset>`;
  const update = (own || reopening) && !['HELPS', 'SHELVED'].includes(item.state) ? `<form data-event="specced"><h2>Update the spec</h2><input type="hidden" name="see_hash" value="${escape(context.seeHash)}"><label>Must do<textarea name="must" required>${fields('must')}</textarea></label><label>How we'll know<textarea name="how_we_know" required>${fields('how_we_know')}</textarea></label><label>Out of scope<textarea name="out_of_scope">${fields('out_of_scope')}</textarea></label><label>Assumptions, one per line<textarea name="assumptions">${fields('assumptions')}</textarea></label><label>Open questions, one per line<textarea name="open_questions">${fields('open_questions')}</textarea></label>${ledgerControls}${estimateFields}${scopeFields(current.scope)}<button>Save Spec update</button></form>` : '';
  // Keep each existing list entry and the source text intact, including blank lines.
  const source = own && item.state === 'SPECCED' ? item.sourceComment : null;
  const baseline = Object.fromEntries(['must', 'how_we_know', 'out_of_scope', 'assumptions', 'open_questions'].filter(key => Object.hasOwn(current, key)).map(key => [key, current[key]]));
  if (current.scope) baseline.scope = current.scope;
  const adoption = source ? `<section><h2>Use historical comment in this SPEC</h2><p>Source: ${escape(source.actor)}. Review the text before adding it to the current SPEC.</p><form data-include="historical-spec"><input type="hidden" name="comment" value="${escape(source.body_hash)}"><input type="hidden" name="see_hash" value="${escape(context.seeHash)}"><input type="hidden" name="base_spec_hash" value="${escape(context.specHash)}"><textarea name="baseline" hidden>${escape(JSON.stringify(baseline))}</textarea><label>Text to add to Must do<textarea name="source_text" required maxlength="4000">${escape(source.comment)}</textarea></label><button name="mode" value="quoted">Include exact text</button><button name="mode" value="paraphrased">Include as paraphrase</button></form></section>` : '';
  const send = own && item.state === 'SPECCED' ? `<form data-research="true"><p>${item.workspaceResearch ? 'Workspace research is connected. Other sources remain disconnected.' : "Research sources aren't connected. An operator can enable workspace research."} Refreshing records exactly what was and wasn't checked.</p><button>Refresh research record</button></form><form data-send="true"><input type="hidden" name="spec_hash" value="${escape(context.specHash)}"><label>Your cost and time estimate (optional, not independently verified)<textarea name="estimate" maxlength="2000"></textarea></label><button>SEND IT!</button></form>` : '';
  const scope = current.scope || { data_sources: [], audiences: [] };
  const scopeSummary = `<section><h2>Proposed scope</h2><p>Data sources: ${scope.data_sources.length ? scope.data_sources.map(escape).join(', ') : 'none'}. Audiences: ${scope.audiences.length ? scope.audiences.map(escape).join(', ') : 'none'}. These IDs describe the proposal; they don't connect a source or grant access.</p></section>`;
  const versionText = spec => ['must', 'how_we_know', 'out_of_scope', 'assumptions', 'open_questions'].map(key => `${key}:\n${(spec?.[key] || []).join('\n')}`).join('\n');
  const versions = specs.map((spec, index) => `<li>Spec v${index + 1}${spec.body_hash === context.specHash ? ' (current)' : ''}<details><summary>Read this version and its changes</summary><pre>${escape(versionText(spec))}</pre>${lineDiff(index ? versionText(specs[index - 1]) : '', versionText(spec)).map(row => `<p>${escape(row.kind)}: ${escape(row.line)}</p>`).join('')}</details></li>`).join('');
  const research = events.filter(event => event.type === 'researched').at(-1);
  const researchView = research ? `<section><h2>Research record</h2><p>Recorded by ${escape(research.actor)} on ${escape(research.at)}. This snapshot may become outdated.</p><ul>${Object.entries(research.sources).map(([source, entry]) => `<li>${escape(source)}: ${escape(entry.status)}. ${escape(entry.finding)}${entry.checkedAt ? ` (recorded at ${escape(entry.checkedAt)})` : ' (never checked)'}</li>`).join('')}</ul></section>` : '<p>Research: no sources connected, nothing checked.</p>';
  const ledgerPanel = `<section><h2>Working ledger</h2><ul>${ledger.map(entry => `<li>${escape(entry.kind)}: ${escape(entry.text)} (${escape(entry.status)})${active && entry.kind === 'question' && entry.status === 'open' ? `<form data-event="commented"><input type="hidden" name="resolves_ledger_id" value="${escape(entry.id)}"><input type="hidden" name="resolves_claim" value="answers"><input type="hidden" name="kind" value="comment"><input type="hidden" name="anchor_kind" value="spec"><input type="hidden" name="anchor_hash" value="${escape(context.specHash)}"><label>Answer<textarea name="comment" required maxlength="4000"></textarea></label><button>Answer</button></form>` : ''}</li>`).join('') || '<li>Nothing recorded.</li>'}</ul><h3>Estimates</h3><ul>${(current.estimates || []).map(entry => `<li>${escape(entry.dimension)}: ${escape(entry.low)} to ${escape(entry.high)} ${escape(entry.unit)}</li>`).join('') || '<li>None recorded.</li>'}</ul></section>`;
  const comment = active ? `<form data-event="commented"><h2>Talk about this spec</h2><label>Comment<textarea name="comment" required maxlength="4000"></textarea></label><input type="hidden" name="kind" value="comment"><input type="hidden" name="anchor_kind" value="spec"><input type="hidden" name="anchor_hash" value="${escape(context.specHash)}"><button>Post comment</button></form>` : '<p>This SPEC discussion is frozen. Fork it to start a separate branch.</p>';
  const itemHref = `/items/${encodeURIComponent(item.id)}`;
  // One plain sentence about what to do next with this spec.
  const specNext = (() => {
    const mine = context.steward === person;
    if (reopening) return '<div class="next" id="next-step" tabindex="-1"><p><strong>The steward changed.</strong> Save the spec to reopen it. Then you can send it for a fresh decision.</p></div>';
    if (item.state === 'SPECCED') return mine
      ? '<div class="next" id="next-step" tabindex="-1"><p><strong>Next:</strong> read it once more. When it says what you want, press SEND IT! below so a leader can decide whether to try it.</p></div>'
      : '<div class="next" id="next-step" tabindex="-1"><p><strong>This spec is not sent yet.</strong> Read it and say what you think in the discussion below.</p></div>';
    if (item.state === 'SUBMITTED') return `<div class="next" id="next-step" tabindex="-1"><p><strong>Sent.</strong> A leader who didn't write it decides, on <a href="${itemHref}#decision">the problem's page</a>. They can approve it with a budget, send it back with a reason, or record that it won't be built.</p></div>`;
    if (item.state === 'SENDING') return '<div class="next" id="next-step" tabindex="-1"><p><strong>Approved.</strong> A small version is being built.</p></div>';
    if (item.state === 'TRYING') return `<div class="next" id="next-step" tabindex="-1"><p><strong>A try is ready.</strong> <a href="${itemHref}">Open the problem's page</a> to use it and say whether it helped.</p></div>`;
    return '';
  })();
  const list = values => values.map(value => `<li>${escape(value)}</li>`).join('');
  const body = `<section class="spec-body" aria-label="The spec"><h2>Must do</h2><ul>${list(current.must)}</ul><h2>How we'll know</h2><ul>${list(current.how_we_know)}</ul><h2>Out of scope</h2><ul>${list(current.out_of_scope)}</ul>` +
    `<h2>Assumptions</h2><ul>${list(current.assumptions || []) || '<li>None recorded.</li>'}</ul><h2>Open questions</h2><ul>${list(current.open_questions || []) || '<li>None recorded. This isn’t proof that every question is answered.</li>'}</ul></section>`;
  const thread = `<section class="thread" aria-label="Conversation">${comment}<h2>Spec thread</h2>${renderThread(events, { ...context, readOnly: !active, steward: own ? context.steward : null }, 'spec') || '<p class="empty">No comments yet. Say what is missing or unclear in this spec.</p>'}</section>`;
  // Changing or forking the spec is a deliberate step, so it waits in a quiet card instead of filling the page.
  // Once a leader sends this version back for revision, updating it is the next step, so the form stays open.
  const sentBack = item.state === 'SPECCED' && ((context.decided?.specHash === context.specHash && context.decided?.disposition === 'return_for_revision') ||
    events.some(event => event.type === 'returned' && event.spec_hash === context.specHash));
  const card = (summary, form) => form ? `<details class="action-card"><summary>${summary}</summary>${form}</details>` : '';
  const showUpdate = sentBack || reopening;
  const cards = card('Update the spec', showUpdate ? '' : update) + card('Fork', forkForm(events, context));
  const more = cards ? `<section class="more" aria-labelledby="more-actions"><h2 id="more-actions">More actions</h2>${cards}</section>` : '';
  return shell('Spec', `${context.rules === 3 && context.activePost ? `<span hidden data-active-post="${escape(context.activePost.id)}" data-post-version="${escape(context.activePost.version)}"></span>` : ''}<p class="backlink"><a href="/items/${encodeURIComponent(item.id)}">Back to the problem</a></p><h1>Spec v${escape(context.specVersion)}</h1>${specNext}` +
    `${body}${adoption}${showUpdate && update ? `<div class="step">${update}</div>` : ''}${send ? `<div class="step">${send}</div>` : ''}${renderEffortStatus((item.effort || []).filter(job => job.kind === 'spec_draft' && (context.rules !== 3 || job.post_id === item.specPostId)))}${thread}${ledgerPanel}${scopeSummary}${researchView}` +
    `<h2>Versions</h2><ol>${versions}</ol>${more}<details><summary>AI usage and limits for this item</summary>${renderEffortAllowance(item.effortAllowance)}</details>`, { leader });

}
