const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
import { shell as layoutShell } from './layout.js';
const shell = (title, body, viewer = {}, current = '') => layoutShell(title, body, { leader: viewer.leader, current });
const source = row => `/items/${encodeURIComponent(row.item)}/record/${encodeURIComponent(row.hash)}`;
export function searchPage(query, rows, { related = false } = {}, viewer = {}) {
  return shell(related ? 'Related work' : 'Search workspace', `<h1>${related ? 'Related work' : 'Search workspace'}</h1><form method="get" action="/search"><label>Words to find<input name="q" value="${escape(query)}" maxlength="500"></label><button>Search</button></form><p>Results are discovery aids. Similar wording doesn't establish agreement, independent corroboration, or approval. Separate SEEs stay separate.</p>${rows.length ? `<ul>${rows.map(row => `<li><a href="${source(row)}">${escape(row.kind)} by ${escape(row.author)}</a><p>${escape(row.text.slice(0, 1200))}</p><a href="/items/${encodeURIComponent(row.item)}">Open SEE</a></li>`).join('')}</ul>` : related ? '<p class="empty">No related work found.</p>' : query.trim() ? '<p class="empty">Nothing matches those words. Try fewer or different words. If nobody has posted it yet, <a href="/items/new">post it as a new problem</a>.</p>' : '<p class="empty">Type a few words from the problem you have in mind. It looks through what you\'re allowed to see.</p>'}`, viewer, related ? '' : '/search');
}
export function contributionsPage(person, rows, viewer = {}) {
  return shell('Contribution record', `<h1>Contribution record: ${escape(person)}</h1><p>These are source-linked work records, including AI labels and erased-content tombstones. They aren't a score, ranking, or personnel recommendation.</p>${rows.length ? `<ul>${rows.map(row => `<li>${escape(row.person)}${row.ai ? ' (AI)' : ''}: ${escape(row.action)} in ${escape(row.kind)}${row.erased ? ' (content erased)' : ''}. <a href="${source(row)}">Work record</a>${row.ref_hash !== row.hash ? ` <a href="/items/${encodeURIComponent(row.source_item)}/record/${encodeURIComponent(row.ref_hash)}">Contribution source</a>` : ''}</li>`).join('')}</ul>` : '<p class="empty">No contribution records are available.</p>'}`, viewer);
}
export function recordPage(item, event, erased = false, canAcknowledge = true, viewer = {}) {
  const fields = ['original', 'problem', 'text', 'comment', 'must', 'how_we_know', 'out_of_scope', 'reason', 'note', 'instruction'];
  const text = fields.flatMap(key => Array.isArray(event[key]) ? event[key] : typeof event[key] === 'string' ? [event[key]] : []).join('\n');
  const acknowledge = !erased && canAcknowledge ? `<form data-event="credit_note"><h2>Acknowledge this contribution</h2><input type="hidden" name="person" value="${escape(event.actor)}"><input type="hidden" name="source" value="${escape(event.body_hash)}"><label>What did it contribute?<textarea name="note" required maxlength="2000"></textarea></label><button>Record acknowledgement</button></form>` : '';
  return shell('Work record', `<p><a href="/items/${encodeURIComponent(item)}">Back to SEE</a></p><h1>Work record</h1><p>${escape(event.type)} by <a href="/people/${encodeURIComponent(event.actor)}">${escape(event.actor)}</a> on ${escape(event.at)}.</p><p>Version identity: ${escape(event.body_hash)}.</p>${erased ? '<p>This content was erased. Its existence and attribution remain recorded.</p>' : `<pre>${escape(text)}</pre>${acknowledge}`}`, viewer);
}

// The typed Knowledge index. It uses the same page shell as every other page, so it has a title, a language and the shared navigation.
export function knowledgePage(query, rows, viewer = {}) {
  const list = rows.map(row => `<li>${escape(row.type)}: <a href="/items/${encodeURIComponent(row.item)}/record/${encodeURIComponent(row.hash)}">${escape(row.text)}</a>${row.connected === false ? ' (not connected)' : ''}</li>`).join('');
  return shell('Knowledge', `<h1>Knowledge</h1><form method="get"><label>Search typed records<input name="q" value="${escape(query)}"></label><button>Search</button></form>${rows.length ? `<ul>${list}</ul>` : '<p class="empty">No typed records match.</p>'}`, viewer);
}
