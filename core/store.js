import { chmodSync, closeSync, openSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { fold, initial, step } from './machine.js';
import { attach, guard } from '../worker/control.js';
import { migrate } from './migrations.js';
import { invalid, refused } from './errors.js';
import { appendAudit } from './audit.js';
import { emptyScope, validScope, withinScope } from './scope.js';
import { initializeMemory, syncMemory, rebuildMemory, verifyMemory, searchMemory, contributionMemory } from './memory.js';
import { initializeMentoring } from './mentoring.js';
import { reconciliation, stewardInactivity, transferEligibility, parseAt, legacyInactive } from './reconcile.js';
import { buildCloseout } from './closeout.js';
import { normalizeLedger, rebuildLedger, validLedger } from '../knowledge/ledger.js';
import { normalizeEstimates, validEstimates } from '../knowledge/estimate.js';
import { KnowledgeLog } from '../knowledge/chain.js';
import { canRead } from '../access/read.js';
import { propagateErasure } from '../knowledge/corrections.js';

const digest = value => createHash('sha256').update(value).digest('hex');
// Fixed page size for the feed and the item API. There is no setting for it.
export const PAGE_SIZE = 50;
const stable = value => {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  // Match JSON's treatment of absent values. Direct callers can build an event
  // object with an optional field set to `undefined`; persisting that literal
  // would make the derived context unreadable on its next replay.
  if (Array.isArray(value)) return `[${value.map(entry => stable(entry) ?? 'null').join(',')}]`;
  return `{${Object.keys(value).sort().flatMap(key => {
    const entry = stable(value[key]);
    return entry === undefined ? [] : [`${JSON.stringify(key)}:${entry}`];
  }).join(',')}}`;
};
const eventHash = (prev, seq, type, actor, bodyHash, at, authority) => {
  const event = { prev, seq, type, actor, bodyHash, at };
  if (authority) {
    event.actor_kind = authority.kind;
    event.actor_leader = authority.leader ? 1 : 0;
  }
  return digest(stable(event));
};
const scopedBodyHash = (item, bytes) => digest(`${item}\0${bytes}`);
// The idempotency key is part of the hash so a forged key is caught by verify.
const submittedEventHash = (event, idem) => digest(stable({ idem, event }));

function bodyOf(event) {
  const body = { ...event };
  delete body.type;
  delete body.actor;
  delete body.at;
  return body;
}

function erasedText(value) {
  return Array.isArray(value) ? value.map(() => '[erased]') : '[erased]';
}

function redactBody(type, body) {
  const tombstone = {};
  const structural = ['verdict', 'quorum', 'cap_usd', 'approval', 'spec_hash',
    'artifact_hash', 'usd', 'steward', 'body_hash', 'redacted_hash', 'delivered_by',
    'anchor_kind', 'anchor_hash', 'parent', 'kind', 'base_hash', 'steward_left', 'rules', 'post_id', 'post_version', 'source_label', 'honesty_label',
    'see_hash', 'spec_hash', 'base_spec_hash', 'packet_hash', 'approval', 'iteration', 'job', 'receipt', 'model', 'mode', 'credits', 'questMemo', 'consent', 'absent', 'ground', 'max_iterations', 'window_minutes', 'restricted_evidence', 'pivot_note', 'from', 'scope', 'person', 'source', 'seed_policy'];
  const textFields = ['problem', 'looked', 'found', 'must', 'how_we_know', 'out_of_scope',
    'note', 'reason', 'comment', 'original', 'text', 'assumptions', 'open_questions', 'instruction'];
  // Preserve only known machine fields; unknown metadata may contain personal writing.
  for (const field of structural) {
    if (Object.hasOwn(body, field)) tombstone[field] = body[field];
  }
  for (const field of textFields) {
    if (Object.hasOwn(body, field)) tombstone[field] = erasedText(body[field]);
  }
  // Handoff reasons must stay long enough to replay their historical rule.
  if (type === 'steward_changed' && Object.hasOwn(body, 'reason')) tombstone.reason = '[erased note]';
  if (type === 'researched') tombstone.sources = Object.fromEntries(Object.entries(body.sources).map(([source, entry]) =>
    [source, { ...entry, finding: entry.status === 'not connected' ? 'nothing checked' : '[erased]' }]));
  if (body.seed_spec) tombstone.seed_spec = { ...body.seed_spec,
    must: erasedText(body.seed_spec.must), how_we_know: erasedText(body.seed_spec.how_we_know), out_of_scope: erasedText(body.seed_spec.out_of_scope) };
  return tombstone;
}

// A model-built bundle stores its files as base64 inside JSON, so the erased wording would never match the stored bytes.
// Decode the files too before looking for it.
function readableText(bytes) {
  if (!bytes.startsWith('{"sss_bundle"')) return bytes;
  try {
    const bundle = JSON.parse(bytes);
    return [bytes, ...Object.values(bundle.files || {}).map(file => Buffer.from(String(file), 'base64').toString('utf8'))].join('\n');
  } catch { return bytes; }
}

export class Store {
  migrateStagePosts() {
    this.db.exec(`CREATE TABLE stage_posts(item TEXT NOT NULL, post_id TEXT NOT NULL, kind TEXT NOT NULL,
      opened_seq INTEGER NOT NULL, previous_post_id TEXT, closed_seq INTEGER, snapshot_hash TEXT,
      successor_post_id TEXT, PRIMARY KEY(item,post_id));
      CREATE UNIQUE INDEX stage_one_active ON stage_posts(item) WHERE closed_seq IS NULL;
      CREATE TABLE closeout_jobs(item TEXT NOT NULL, post_id TEXT NOT NULL, snapshot_hash TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending', artifact_hash TEXT, PRIMARY KEY(item,post_id,snapshot_hash));
      ALTER TABLE effort_jobs ADD COLUMN post_id TEXT;
      ALTER TABLE effort_jobs ADD COLUMN post_version TEXT;`);
  }
  migrateCloseoutReports() {
    const columns = this.db.prepare('PRAGMA table_info(closeout_jobs)').all().map(row => row.name);
    if (!columns.includes('artifact_hash')) this.db.exec('ALTER TABLE closeout_jobs ADD COLUMN artifact_hash TEXT');
  }
  migrateLedger() {
    this.db.exec(`CREATE TABLE ledger_entries(item TEXT NOT NULL, ledger_id TEXT NOT NULL, kind TEXT NOT NULL,
      text TEXT NOT NULL, status TEXT NOT NULL, refs TEXT NOT NULL, spec_hash TEXT NOT NULL, seq INTEGER NOT NULL,
      PRIMARY KEY(item,ledger_id,spec_hash));
      CREATE INDEX ledger_entries_item ON ledger_entries(item,seq);`);
    rebuildLedger(this);
  }
  migrateReanalysis() {
    this.db.exec(`CREATE TABLE knowledge_log(seq INTEGER PRIMARY KEY, kind TEXT NOT NULL, body TEXT NOT NULL,
      body_hash TEXT NOT NULL, prev_hash TEXT NOT NULL, hash TEXT NOT NULL, at TEXT NOT NULL,
      UNIQUE(kind,body_hash));
      CREATE TABLE reanalysis_cursor(item TEXT PRIMARY KEY, seq INTEGER NOT NULL);
      CREATE TABLE reanalysis_pairs(delta_hash TEXT NOT NULL, item TEXT NOT NULL, decision_hash TEXT NOT NULL DEFAULT '',
        provenance TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(delta_hash,item,decision_hash));`);
  }
  migrateReanalysisDelivery() {
    this.db.exec(`CREATE TABLE digest_entries(id TEXT PRIMARY KEY, person TEXT NOT NULL, annex_hash TEXT NOT NULL, created_at TEXT NOT NULL, seen_at TEXT, pinged INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE ping_log(person TEXT NOT NULL, day TEXT NOT NULL, annex_hash TEXT NOT NULL, PRIMARY KEY(person,day));
      CREATE TABLE reanalysis_mute(person TEXT PRIMARY KEY);
      CREATE TABLE lineage_relations(child TEXT PRIMARY KEY, relation TEXT NOT NULL);`);
    this.rebuildLineage();
  }
  migrateS3() {
    this.db.exec(`CREATE TABLE groups(name TEXT PRIMARY KEY, description TEXT NOT NULL DEFAULT '');
      CREATE TABLE group_members(group_name TEXT NOT NULL, person TEXT NOT NULL, PRIMARY KEY(group_name,person));
      CREATE TABLE capability_catalog(id TEXT PRIMARY KEY, tags TEXT NOT NULL, summary TEXT NOT NULL, source_item TEXT, source_hash TEXT, created_at TEXT NOT NULL);`);
  }
  migrateS5() {
    this.db.exec(`CREATE TABLE knowledge_bodies(body_hash TEXT PRIMARY KEY, bytes TEXT NOT NULL, erased INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE knowledge_dependencies(source_body_hash TEXT NOT NULL, derived_hash TEXT NOT NULL, kind TEXT NOT NULL,
        PRIMARY KEY(source_body_hash,derived_hash));
      CREATE TABLE knowledge_tombstones(target_hash TEXT PRIMARY KEY, reason TEXT NOT NULL, source_body_hash TEXT, at TEXT NOT NULL);
      INSERT OR IGNORE INTO knowledge_bodies(body_hash,bytes) SELECT body_hash,body FROM knowledge_log;`);
  }
  migrateAnalysis() {
    this.db.exec(`CREATE TABLE gateway_analysis_receipts(
      id TEXT PRIMARY KEY, person TEXT NOT NULL, idem TEXT NOT NULL, payload_hash TEXT NOT NULL,
      policy TEXT NOT NULL, day TEXT NOT NULL, input_bound INTEGER NOT NULL, output_bound INTEGER NOT NULL,
      worst_micros INTEGER NOT NULL, charged_micros INTEGER NOT NULL, state TEXT NOT NULL,
      usage TEXT, outcome TEXT, seal TEXT NOT NULL, job_class TEXT NOT NULL,
      UNIQUE(person,idem)
    );`);
  }
  migrateChannels() {
    this.db.exec(`CREATE TABLE channel_teams(
      channel TEXT NOT NULL, tenant_id TEXT NOT NULL, team_id TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1, revoked INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(channel,tenant_id,team_id)
    );
    CREATE TABLE channel_identities(
      channel TEXT NOT NULL, tenant_id TEXT NOT NULL, external_user_id TEXT NOT NULL,
      person TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY(channel,tenant_id,external_user_id), UNIQUE(channel,tenant_id,person)
    );
    CREATE TABLE external_events(
      id INTEGER PRIMARY KEY AUTOINCREMENT, channel TEXT NOT NULL, tenant_id TEXT NOT NULL, team_id TEXT NOT NULL,
      external_event_id TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL,
      item TEXT, person TEXT, source_message_id TEXT, source_version TEXT, source_hash TEXT,
      audience TEXT NOT NULL DEFAULT '[]', payload TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL,
      UNIQUE(channel,tenant_id,team_id,external_event_id)
    );
    CREATE TABLE channel_nonces(
      channel TEXT NOT NULL, tenant_id TEXT NOT NULL, nonce TEXT NOT NULL, expires INTEGER NOT NULL,
      PRIMARY KEY(channel,tenant_id,nonce)
    );
    CREATE INDEX external_events_item ON external_events(item,id);`);
  }
  migrateAdminRetention() {
    this.db.exec(`CREATE TABLE retention_settings(kind TEXT PRIMARY KEY, days INTEGER NOT NULL DEFAULT 0);
      INSERT OR IGNORE INTO retention_settings(kind,days) VALUES ('comments',0),('ledger_answers',0),('closeout_artifacts',0),('receipts',0);
      CREATE TABLE sign_in_log(person TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE TABLE legal_holds(target_kind TEXT NOT NULL, target_id TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1,
        reason TEXT NOT NULL, actor TEXT NOT NULL, created_at TEXT NOT NULL, released_at TEXT, released_by TEXT,
        PRIMARY KEY(target_kind,target_id));`);
  }
  migratePrivacyQuarantine() {
    this.db.exec(`CREATE TABLE IF NOT EXISTS privacy_quarantine(
      item TEXT PRIMARY KEY, author TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('pending','held')), hold_id TEXT,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS privacy_quarantine_audit(
      seq INTEGER PRIMARY KEY AUTOINCREMENT, item TEXT NOT NULL, category TEXT NOT NULL, at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS privacy_quarantine_audit_item ON privacy_quarantine_audit(item,seq);`);
  }
  privacyQuarantine(item) { return this.db.prepare('SELECT item,author,state,hold_id,updated_at FROM privacy_quarantine WHERE item=?').get(item) || null; }
  setPrivacyPending(item, author, at) {
    this.db.prepare(`INSERT INTO privacy_quarantine(item,author,state,hold_id,updated_at) VALUES(?,?,'pending',NULL,?)
      ON CONFLICT(item) DO UPDATE SET author=excluded.author,state='pending',hold_id=NULL,updated_at=excluded.updated_at`).run(item, author, at);
  }
  quarantinePrivacy(item, author, hold, at) {
    const category = Object.keys(hold.categories || {}).sort().join(',');
    if (!category) throw Error('privacy quarantine needs a category');
    this.db.prepare(`INSERT INTO privacy_quarantine(item,author,state,hold_id,updated_at) VALUES(?,?,'held',?,?)
      ON CONFLICT(item) DO UPDATE SET author=excluded.author,state='held',hold_id=excluded.hold_id,updated_at=excluded.updated_at`).run(item, author, hold.hold_id, at);
    this.db.prepare('INSERT INTO privacy_quarantine_audit(item,category,at) VALUES(?,?,?)').run(item, category, at);
  }
  clearPrivacyQuarantine(item) { this.db.prepare('DELETE FROM privacy_quarantine WHERE item=?').run(item); }
  privacyQuarantinedTextIn(text) {
    if (typeof text !== 'string') return false;
    const rows = this.db.prepare(`SELECT q.item,b.bytes FROM privacy_quarantine q
      JOIN events e ON e.item=q.item JOIN bodies b ON b.hash=e.body_hash WHERE b.erased=0`).all();
    const strings = value => typeof value === 'string' ? [value] : value && typeof value === 'object' ? Object.values(value).flatMap(strings) : [];
    return rows.some(row => {
      try { return strings(JSON.parse(row.bytes)).some(value => value.length >= 8 && text.includes(value)); } catch { return false; }
    });
  }
  retentionSettings() { return Object.fromEntries(this.db.prepare('SELECT kind,days FROM retention_settings ORDER BY kind').all().map(row => [row.kind, row.days])); }
  setRetention(kind, days) {
    if (!['comments', 'ledger_answers', 'closeout_artifacts', 'receipts'].includes(kind) || !Number.isSafeInteger(days) || days < 0 || days > 36500) throw invalid('invalid retention setting');
    this.db.prepare('UPDATE retention_settings SET days=? WHERE kind=?').run(days, kind);
  }
  hold(targetKind, targetId, actor, reason, at) {
    if (!['item', 'group'].includes(targetKind) || typeof targetId !== 'string' || !targetId || typeof reason !== 'string' || !reason || reason.length > 2000) throw invalid('invalid legal hold');
    this.db.prepare(`INSERT INTO legal_holds(target_kind,target_id,active,reason,actor,created_at,released_at,released_by) VALUES(?,?,1,?,?,?,NULL,NULL)
      ON CONFLICT(target_kind,target_id) DO UPDATE SET active=1,reason=excluded.reason,actor=excluded.actor,created_at=excluded.created_at,released_at=NULL,released_by=NULL`).run(targetKind, targetId, reason, actor, at);
  }
  releaseHold(targetKind, targetId, actor, at) {
    if (this.db.prepare('UPDATE legal_holds SET active=0,released_at=?,released_by=? WHERE target_kind=? AND target_id=? AND active=1').run(at, actor, targetKind, targetId).changes !== 1) throw invalid('legal hold is not active');
  }
  holds() { return this.db.prepare('SELECT * FROM legal_holds ORDER BY active DESC,created_at DESC,target_kind,target_id').all(); }
  isHeld(item) {
    const scope = this.readScope(item), groups = scope?.audience || [];
    const q = groups.map(() => '?').join(',') || "''";
    return Boolean(this.db.prepare(`SELECT 1 FROM legal_holds WHERE active=1 AND ((target_kind='item' AND target_id=?) OR (target_kind='group' AND target_id IN (${q})))`).get(item, ...groups));
  }
  retentionProposals(now = new Date().toISOString()) {
    const settings = this.retentionSettings(), cutoff = days => new Date(parseAt(now) - days * 86400000).toISOString(), rows = [];
    if (settings.comments > 0) rows.push(...this.db.prepare("SELECT e.item,e.body_hash AS id,e.at,'comments' AS kind FROM events e WHERE e.type='commented' AND e.at<=?").all(cutoff(settings.comments)));
    if (settings.ledger_answers > 0) rows.push(...this.db.prepare("SELECT e.item,e.body_hash AS id,e.at,'ledger_answers' AS kind FROM events e WHERE e.type='specced' AND e.at<=?").all(cutoff(settings.ledger_answers)));
    if (settings.closeout_artifacts > 0) rows.push(...this.db.prepare("SELECT c.item,c.artifact_hash AS id,e.at,'closeout_artifacts' AS kind FROM closeout_jobs c JOIN stage_posts p ON p.item=c.item AND p.post_id=c.post_id JOIN events e ON e.item=p.item AND e.seq=p.closed_seq WHERE c.artifact_hash IS NOT NULL AND e.at<=?").all(cutoff(settings.closeout_artifacts)));
    return rows.map(row => ({ ...row, held: this.isHeld(row.item) })).filter(row => !row.held);
  }
  groupCreate(name, description = '') {
    if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9 _-]{0,63}$/.test(name) || typeof description !== 'string' || description.length > 1000) throw invalid('invalid group');
    this.db.prepare('INSERT INTO groups(name,description) VALUES(?,?)').run(name, description);
  }
  groupAdd(name, person) { this.actor(person); if (!this.db.prepare('SELECT 1 FROM groups WHERE name=?').get(name)) throw invalid('unknown group'); this.db.prepare('INSERT OR IGNORE INTO group_members VALUES(?,?)').run(name, person); }
  groupRemove(name, person) { this.db.prepare('DELETE FROM group_members WHERE group_name=? AND person=?').run(name, person); }
  groups() { return this.db.prepare("SELECT g.name,g.description,COALESCE(json_group_array(m.person) FILTER (WHERE m.person IS NOT NULL),'[]') AS members FROM groups g LEFT JOIN group_members m ON m.group_name=g.name GROUP BY g.name,g.description ORDER BY g.name").all().map(row => ({ ...row, members: JSON.parse(row.members) })); }
  // Scope checks run for every item in a listing or search, so they read only the first event (where the audience
  // is fixed) and the cached steward, never the whole history.
  firstEventRow(item) { return this.db.prepare('SELECT * FROM events WHERE item=? ORDER BY seq LIMIT 1').get(item); }
  readScope(item) {
    const first = this.firstEventRow(item); if (!first) return null;
    const event = this.eventFromRow(first); const audience = Array.isArray(event.audience) ? event.audience : [];
    const members = audience.length ? this.db.prepare(`SELECT person FROM group_members WHERE group_name IN (${audience.map(() => '?').join(',')})`).all(...audience).map(row => row.person) : [];
    return { id: item, audience, members, steward: this.cache(item).steward };
  }
  canRead(viewer, item) { return canRead(viewer, this.readScope(item)); }
  stageProjection(item) {
    let context = initial();
    const posts = [], jobs = [], byId = new Map();
    let previous = '';
    for (const row of this.eventRows(item)) {
      const event = this.eventFromRow(row), before = context.activePost;
      const next = step(context, event, this.authorityFromRow(row));
      if (next.refusal) throw new Error(`stage replay refused: ${next.refusal}`);
      context = next.context;
      const after = context.activePost;
      if (context.rules === 3) {
        if (!before && after && ['posted', 'forked'].includes(event.type)) {
          const post = { item, post_id: after.id, kind: after.kind, opened_seq: row.seq, previous_post_id: null, closed_seq: null, snapshot_hash: null, successor_post_id: null };
          posts.push(post); byId.set(post.post_id, post);
        } else if (before && before.id !== after?.id) {
          const post = byId.get(before.id);
          if (!post || post.closed_seq !== null) throw new Error('stage projection inconsistent');
          const closingEventIncluded = ['helped', 'shelved', 'failed'].includes(event.type);
          const snapshotSeq = closingEventIncluded ? row.seq : row.seq - 1;
          const snapshotHash = closingEventIncluded ? row.hash : previous;
          const decisionId = ['approved', 'returned', 'not_built', 'decided', 'experiment_not_helpful', 'op_withdrew'].includes(event.type) ? `decision:${row.body_hash}` : null;
          Object.assign(post, { closed_seq: snapshotSeq, snapshot_hash: snapshotHash, successor_post_id: decisionId ?? after?.id ?? null });
          jobs.push({ item, post_id: post.post_id, snapshot_hash: snapshotHash });
          if (after) {
            const successor = { item, post_id: after.id, kind: after.kind, opened_seq: row.seq, previous_post_id: decisionId ?? before.id, closed_seq: null, snapshot_hash: null, successor_post_id: null };
            posts.push(successor); byId.set(successor.post_id, successor);
          }
          if (['approved', 'returned', 'not_built', 'decided', 'experiment_not_helpful', 'op_withdrew'].includes(event.type)) {
            const decision = { item, post_id: decisionId, kind: 'decision', opened_seq: row.seq, previous_post_id: before.id, closed_seq: row.seq, snapshot_hash: row.hash, successor_post_id: after?.id ?? null };
            posts.push(decision); jobs.push({ item, post_id: decision.post_id, snapshot_hash: row.hash });
          }
        }
      }
      previous = row.hash;
    }
    return { posts: posts.sort((a,b) => a.post_id.localeCompare(b.post_id)), jobs: jobs.sort((a,b) => a.post_id.localeCompare(b.post_id)) };
  }
  rebuildStagePosts() {
    this.db.exec('DELETE FROM stage_posts');
    for (const { item } of this.db.prepare('SELECT DISTINCT item FROM events').all()) {
      const projection = this.stageProjection(item);
      for (const p of projection.posts) this.db.prepare('INSERT INTO stage_posts VALUES(?,?,?,?,?,?,?,?)').run(...Object.values(p));
      for (const j of projection.jobs) this.db.prepare('INSERT OR IGNORE INTO closeout_jobs(item,post_id,snapshot_hash) VALUES(?,?,?)').run(...Object.values(j));
    }
    this.db.exec('DELETE FROM closeout_jobs WHERE NOT EXISTS (SELECT 1 FROM stage_posts p WHERE p.item=closeout_jobs.item AND p.post_id=closeout_jobs.post_id AND p.snapshot_hash=closeout_jobs.snapshot_hash)');
  }
  migrateF6() { initializeMentoring(this); }
  migrateF5() { initializeMemory(this); }
  search(person, text, options) { return searchMemory(this, person, text, options); }
  contributions(viewer, subject) { return contributionMemory(this, viewer, subject); }
  migrateF4() {
    this.db.exec(`CREATE TABLE lineage(child TEXT PRIMARY KEY, parent_item TEXT NOT NULL,
      parent_seq INTEGER NOT NULL, parent_hash TEXT NOT NULL, source_kind TEXT, source_body_hash TEXT);
      CREATE INDEX lineage_parent ON lineage(parent_item);`);
    this.rebuildLineage();
  }

  forkPoint(item, selection, sequence, { extended = false } = {}) {
    const events = this.events(item), rows = this.eventRows(item);
    const snapshot = selection?.kind === 'snapshot' ? this.db.prepare('SELECT closed_seq FROM stage_posts WHERE item=? AND snapshot_hash=? AND post_id=?').get(item, selection.hash, selection.post_id) : null;
    const index = selection?.kind === 'snapshot' ? (snapshot?.closed_seq ?? 0) - 1 : selection ? events.findIndex(event => event.body_hash === selection.hash) : (sequence ?? events.length) - 1;
    const selected = events[index], row = rows[index];
    const kinds = { see: ['posted', 'forked', 'revised', 'checked', 'seen'], spec: ['specced'], artifact: ['tried'] };
    if (!row || (selection && selection.kind !== 'snapshot' && !kinds[selection.kind]?.includes(selected.type))) throw refused('fork selection does not match its parent event');
    const history = events.slice(0, index + 1);
    const first = history[0];
    const original = history.filter(event => event.type === 'revised').at(-1)?.text ?? first?.original ?? first?.problem;
    const spec = history.filter(event => event.type === 'specced').at(-1);
    const seed_spec = spec ? { must: spec.must, how_we_know: spec.how_we_know, out_of_scope: spec.out_of_scope,
      ...(spec.scope ? { scope: spec.scope } : {}),
      ...(extended ? Object.fromEntries(['assumptions', 'open_questions'].filter(key => spec[key] !== undefined).map(key => [key, spec[key]])) : {}) } : undefined;
    return { original, ...(seed_spec ? { seed_spec } : {}), parent: { item, seq: row.seq, hash: row.hash } };
  }

  lineageOf(item) {
    const first = this.events(item)[0];
    if (first?.type !== 'forked') return null;
    return { child: item, parent_item: first.parent.item, parent_seq: first.parent.seq, parent_hash: first.parent.hash,
      source_kind: first.from?.kind || null, source_body_hash: first.from?.hash || null };
  }

  recordLineage(item) {
    const row = this.lineageOf(item);
    if (row) {
      this.db.prepare('INSERT INTO lineage VALUES(?,?,?,?,?,?)').run(...Object.values(row));
      // Older databases reach their lineage migration before the relation table exists; its own
      // migration backfills every row, so skipping here is safe.
      if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='lineage_relations'").get())
        this.db.prepare('INSERT INTO lineage_relations(child,relation) VALUES(?,?)').run(item, this.events(item)[0]?.relation === 'renewal' ? 'renewal' : 'disagreement');
    }
  }

  rebuildLineage() {
    this.db.exec('DELETE FROM lineage');
    if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='lineage_relations'").get()) this.db.exec('DELETE FROM lineage_relations');
    for (const { item } of this.db.prepare("SELECT item FROM events WHERE seq=1 AND type='forked'").all()) this.recordLineage(item);
  }
  // `database` is deliberately a small synchronous compatibility surface
  // (`exec`, `prepare`, and `close`).  It keeps the event-store contract
  // independent of SQLite without making an unreviewed network client the
  // default runtime.
  constructor(file = ':memory:', { database, kind = 'sqlite', busyMs = 5000 } = {}) {
    if (!Number.isSafeInteger(busyMs) || busyMs < 0 || busyMs > 60_000) throw new Error('busy timeout out of range');
    if (!database && file !== ':memory:' && file !== '') {
      // The database holds event bodies and token digests: owner-only from the first byte.
      closeSync(openSync(file, 'a', 0o600));
      chmodSync(file, 0o600);
    }
    this.kind = kind;
    this.db = database || new DatabaseSync(file);
    try {
      this.db.exec(`PRAGMA busy_timeout=${busyMs}; PRAGMA journal_mode=WAL;`);
      // Schema, backfills and the version check all live in core/migrations.js.
      migrate(this, database ? '' : file);
    } catch (error) {
      if (!database) this.db.close();
      throw error;
    }
    attach(this, file);
    // This separate append-only log is deliberately not part of item replay.
    // It remains available after import/rebuild without changing legacy hashes.
    this.knowledge = new KnowledgeLog(this);
  }

  migrateActorKinds() {
    const schema = this.db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='actors'").get()?.sql || '';
    if (schema.includes("'source'")) return;
    // SQLite cannot alter a CHECK constraint. Keep the registry bytes intact while
    // adding the deliberately non-person integration source kind. Runs in the migration transaction.
    this.db.exec(`ALTER TABLE actors RENAME TO actors_legacy_kind;
      CREATE TABLE actors(id TEXT PRIMARY KEY, kind TEXT CHECK(kind IN ('person','gateway','run','source')),
        leader INTEGER DEFAULT 0, item TEXT NULL);
      INSERT INTO actors(id,kind,leader,item) SELECT id,kind,leader,item FROM actors_legacy_kind;
      DROP TABLE actors_legacy_kind;`);
  }

  migrateF1() {
    const effort = this.db.prepare("SELECT kind FROM actors WHERE id='effort'").get();
    if (effort?.kind === 'person') throw new Error('cannot migrate: person account effort is reserved for Effort (AI)');
    const actorsSql = this.db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='actors'").get()?.sql || '';
    if (!actorsSql.includes("'agent'")) {
      this.db.exec(`ALTER TABLE actors RENAME TO actors_before_f1;
        CREATE TABLE actors(id TEXT PRIMARY KEY, kind TEXT CHECK(kind IN ('person','gateway','run','source','agent')),
          leader INTEGER DEFAULT 0, item TEXT NULL);
        INSERT INTO actors(id,kind,leader,item) SELECT id,kind,leader,item FROM actors_before_f1;
        DROP TABLE actors_before_f1;`);
    }
    this.db.prepare("INSERT OR IGNORE INTO actors(id,kind,leader,item) VALUES('effort','agent',0,NULL)").run();
    const runColumns = this.db.prepare('PRAGMA table_info(runs)').all().map(row => row.name);
    if (!runColumns.includes('iteration')) {
      this.db.exec(`ALTER TABLE runs RENAME TO runs_before_f1;
        CREATE TABLE runs(
          id TEXT PRIMARY KEY, item TEXT NOT NULL, approval INTEGER NOT NULL, iteration INTEGER NOT NULL DEFAULT 0,
          spec_hash TEXT NOT NULL, run_actor TEXT UNIQUE NOT NULL, gateway_actor TEXT UNIQUE NOT NULL,
          status TEXT NOT NULL, delivered INTEGER NOT NULL DEFAULT 0, started_at INTEGER,
          UNIQUE(item,approval,iteration)
        );
        INSERT INTO runs(id,item,approval,iteration,spec_hash,run_actor,gateway_actor,status,delivered,started_at)
          SELECT id,item,approval,0,spec_hash,run_actor,gateway_actor,status,delivered,started_at FROM runs_before_f1;
        DROP TABLE runs_before_f1;`);
    }
    this.db.exec(`CREATE TABLE IF NOT EXISTS effort_jobs(
      id TEXT PRIMARY KEY, item TEXT NOT NULL, kind TEXT NOT NULL, trigger_seq INTEGER NOT NULL,
      requester TEXT NOT NULL, state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
      next_at INTEGER, last_error TEXT, created INTEGER NOT NULL, UNIQUE(item,kind,trigger_seq)
    );
    CREATE TABLE IF NOT EXISTS gateway_effort_receipts(
      id TEXT PRIMARY KEY, person TEXT NOT NULL, idem TEXT NOT NULL, payload_hash TEXT NOT NULL,
      policy TEXT NOT NULL, day TEXT NOT NULL, input_bound INTEGER NOT NULL, output_bound INTEGER NOT NULL,
      worst_micros INTEGER NOT NULL, charged_micros INTEGER NOT NULL, state TEXT NOT NULL,
      usage TEXT, outcome TEXT, seal TEXT NOT NULL, item TEXT NOT NULL, job TEXT NOT NULL,
      UNIQUE(person,idem)
    );`);
  }

  migrateR() {
    const columns = this.db.prepare('PRAGMA table_info(runs)').all().map(row => row.name);
    if (!columns.includes('see_hash')) this.db.exec('ALTER TABLE runs ADD COLUMN see_hash TEXT');
    // The machine now tracks supersession, so the derived item cache is rebuilt from the events.
    this.rebuild();
  }

  // Runs as the authority migration step on every upgrade. The runner holds the transaction,
  // so any throw here rolls the whole upgrade back.
  backfillAuthoritySnapshots() {
    const rows = this.db.prepare(`SELECT * FROM events
      WHERE (authority_version=0 OR authority_version IS NULL)
      AND (actor_kind IS NULL OR actor_leader IS NULL)`).all();
    const actor = this.db.prepare('SELECT kind,leader FROM actors WHERE id=?');
    const fillSnapshots = this.db.prepare(`UPDATE events
      SET actor_kind=?, actor_leader=?, authority_version=0 WHERE item=? AND seq=?`);
    try {
      // Legacy hashes cannot recover past roles. Capture today's registry once.
      for (const row of rows) {
        const snapshot = actor.get(row.actor);
        if (!snapshot) throw new Error('legacy authority migration requires a known actor');
        fillSnapshots.run(snapshot.kind, snapshot.leader, row.item, row.seq);
      }
      for (const { item } of this.db.prepare('SELECT DISTINCT item FROM events').all()) {
        if (!this.verify(item).ok) throw new Error('legacy migration found an invalid chain');
      }
      // The machine now records past shapers, and releases change item contexts. Refresh the
      // derived cache from events on every upgrade, including databases with no legacy rows.
      this.rebuild();
    } catch (error) {
      throw new Error(`authority migration failed: ${error.message}`, { cause: error });
    }
  }

  backfillSubmittedHashes() {
    const rows = this.db.prepare(`SELECT e.* FROM events e
      JOIN bodies b ON b.hash=e.body_hash WHERE e.submitted_hash IS NULL`).all();
    const fill = this.db.prepare('UPDATE events SET submitted_hash=? WHERE item=? AND seq=?');
    for (const row of rows) fill.run(submittedEventHash(this.submittedEventFromRow(row), row.idem), row.item, row.seq);
  }

  registerPerson(id, { leader = false } = {}) {
    if (!id) throw new Error('person id required');
    const existing = this.db.prepare('SELECT kind FROM actors WHERE id=?').get(id);
    if (existing && existing.kind !== 'person') throw new Error('actor kind cannot change');
    this.db.prepare(`INSERT INTO actors(id,kind,leader,item) VALUES(?,?,?,NULL)
      ON CONFLICT(id) DO UPDATE SET leader=excluded.leader, item=NULL`)
      .run(id, 'person', leader ? 1 : 0);
  }

  registerToken(id, { kind, item } = {}) {
    if (!id || !['gateway', 'run'].includes(kind) || !item) {
      throw new Error('token id, kind, and item required');
    }
    const existing = this.db.prepare('SELECT kind FROM actors WHERE id=?').get(id);
    if (existing && existing.kind !== kind) throw new Error('actor kind cannot change');
    this.db.prepare(`INSERT INTO actors(id,kind,leader,item) VALUES(?,?,0,?)
      ON CONFLICT(id) DO UPDATE SET leader=0, item=excluded.item`)
      .run(id, kind, item);
  }

  registerSource(id) {
    if (!id) throw new Error('source id required');
    const existing = this.db.prepare('SELECT kind FROM actors WHERE id=?').get(id);
    if (existing && existing.kind !== 'source') throw new Error('actor kind cannot change');
    this.db.prepare(`INSERT INTO actors(id,kind,leader,item) VALUES(?, 'source', 0, NULL)
      ON CONFLICT(id) DO UPDATE SET leader=0, item=NULL`).run(id);
  }

  actor(id, item) {
    const row = this.db.prepare('SELECT id,kind,leader,item FROM actors WHERE id=?').get(id);
    if (!row) throw invalid('unknown actor');
    if (!['person', 'source', 'agent'].includes(row.kind) && row.item !== item) throw invalid('token is scoped to another item');
    return { kind: row.kind, leader: row.leader === 1 };
  }

  eventRows(item) {
    return this.db.prepare('SELECT * FROM events WHERE item=? ORDER BY seq').all(item);
  }

  eventFromRow(row) {
    const bytes = this.db.prepare('SELECT bytes FROM bodies WHERE hash=?').get(row.body_hash)?.bytes;
    return { ...(bytes ? JSON.parse(bytes) : {}), type: row.type, actor: row.actor,
      body_hash: row.body_hash, at: row.at };
  }

  submittedEventFromRow(row) {
    const bytes = this.db.prepare('SELECT bytes FROM bodies WHERE hash=?').get(row.body_hash)?.bytes;
    if (!bytes) return null;
    return { ...JSON.parse(bytes), type: row.type, actor: row.actor, at: row.at };
  }

  events(item) { return this.eventRows(item).map(row => this.eventFromRow(row)); }

  authorityFromRow(row) {
    return { kind: row.actor_kind, leader: row.actor_leader === 1 };
  }

  replay(item) {
    const rows = this.eventRows(item);
    const events = rows.map(row => ({ ...this.eventFromRow(row), authority: this.authorityFromRow(row) }));
    return fold(events, (actor, event) => event.authority);
  }

  putArtifact(item, html) {
    // Bundle source itself is capped at 1 MiB by validateBundle; base64 transport adds overhead.
    const bundle = typeof html === 'string' && html.startsWith('{"sss_bundle":1');
    if (typeof html !== 'string' || Buffer.byteLength(html, 'utf8') > (bundle ? 1536 * 1024 : 256 * 1024)) {
      throw refused('artifact too large');
    }
    const hash = scopedBodyHash(item, html);
    this.db.prepare('INSERT OR IGNORE INTO bodies(hash,bytes) VALUES(?,?)').run(hash, html);
    return hash;
  }

  artifact(item, hash) {
    const row = this.db.prepare('SELECT bytes FROM bodies WHERE hash=? AND erased=0').get(hash);
    if (!row || scopedBodyHash(item, row.bytes) !== hash) return null;
    return row.bytes;
  }

  artifactByHashPrefix(prefix) {
    if (typeof prefix !== 'string' || !/^[a-f0-9]{32,64}$/.test(prefix)) return null;
    const rows = this.db.prepare('SELECT hash,bytes FROM bodies WHERE hash >= ? AND hash < ? AND erased=0 LIMIT 2').all(prefix, `${prefix}g`)
      .filter(row => /^[a-f0-9]{64}$/.test(row.hash));
    if (rows.length !== 1) return null;
    const row = rows[0];
    const item = this.db.prepare("SELECT e.item FROM events e JOIN bodies b ON b.hash=e.body_hash WHERE e.type='tried' AND json_extract(b.bytes,'$.artifact_hash')=? LIMIT 2").all(row.hash);
    if (item.length !== 1 || scopedBodyHash(item[0].item, row.bytes) !== row.hash) return null;
    return { item: item[0].item, hash: row.hash, bytes: row.bytes };
  }

  // One fixed-size page, keyed by item ID. `next` is the cursor for the following page, or null.
  listPage(after = '') {
    const rows = this.db.prepare('SELECT item,state,context FROM items WHERE item > ? ORDER BY item LIMIT ?')
      .all(String(after), PAGE_SIZE + 1);
    const items = rows.slice(0, PAGE_SIZE).map(row => {
      const context = JSON.parse(row.context);
      const first = this.eventFromRow(this.firstEventRow(row.item));
      return { id: row.item, state: row.state, problem: first?.original || first?.problem || '', steward: context.steward,
        spent: context.spentMicros / 1_000_000, quorum: context.quorum, helpers: context.helpers.length };
    });
    return { items, next: rows.length > PAGE_SIZE ? items.at(-1).id : null };
  }

  listItems() { return this.listPage().items; }

  eventCount(item) {
    return Number(this.db.prepare('SELECT count(*) AS n FROM events WHERE item=?').get(item).n);
  }

  commentCount(item) {
    return Number(this.db.prepare("SELECT count(*) AS n FROM events WHERE item=? AND type='commented'").get(item).n);
  }

  stateEventCount(item) {
    return Number(this.db.prepare("SELECT count(*) AS n FROM events WHERE item=? AND type<>'commented'").get(item).n);
  }

  eventCapReached(item, type) {
    return type === 'commented' ? this.commentCount(item) >= 1000 : this.stateEventCount(item) >= 200;
  }

  read(item) { return this.replay(item); }

  cache(item) {
    const row = this.db.prepare('SELECT context FROM items WHERE item=?').get(item);
    return row?.context ? JSON.parse(row.context) : initial();
  }

  ensureEvent(item, event, { importing = false } = {}) {
    if (!item || !event?.type || !event.actor) throw refused('item, event, and actor required');
    if (Object.hasOwn(event, 'role')) throw refused('event role is forbidden');
    if (typeof event.at !== 'string' || !event.at) throw refused('event.at required');
    if (Object.hasOwn(event, 'audience')) {
      if (!['posted', 'forked'].includes(event.type) || event.rules !== 3 || !Array.isArray(event.audience) || new Set(event.audience).size !== event.audience.length
        || !event.audience.every(name => typeof name === 'string' && this.db.prepare('SELECT 1 FROM groups WHERE name=?').get(name))) throw refused('audience is only allowed on a rules 3 posted or forked event and must name existing groups');
    }
    if (Object.hasOwn(event, 'related')) {
      if (event.type !== 'posted' || event.rules !== 3 || !Array.isArray(event.related) || !event.related.every(ref => ref && Object.keys(ref).length === 4
        && typeof ref.item === 'string' && Number.isSafeInteger(ref.seq) && typeof ref.hash === 'string' && typeof ref.edge === 'string'
        && this.eventRows(ref.item).some(row => row.seq === ref.seq && row.hash === ref.hash))) throw refused('related must contain exact recorded item, sequence, hash, and edge references');
    }
    this.actor(event.actor, item);
    if (!importing && this.read(item).context.rules >= 3 && ['returned', 'not_built'].includes(event.type))
      throw refused('legacy decision type unavailable for current rules');
    if (event.type === 'credit_note') {
      const source = this.db.prepare(`SELECT e.actor,b.erased FROM events e JOIN bodies b ON b.hash=e.body_hash
        WHERE e.item=? AND e.body_hash=?`).get(item, event.source);
      const target = this.db.prepare('SELECT kind FROM actors WHERE id=?').get(event.person);
      const erasedReceipt = this.db.prepare(`SELECT 1 FROM events e JOIN bodies b ON b.hash=e.body_hash
        WHERE e.item=? AND e.type='erased' AND json_extract(b.bytes,'$.body_hash')=?`).get(item, event.source);
      if (!source || ((source.erased || erasedReceipt) && !importing) || source.actor !== event.person || !['person', 'agent'].includes(target?.kind))
        throw refused('credit source must be an unerased contribution by this person in this item');
    }
    if (event.type === 'steward_changed') {
      const next = this.db.prepare('SELECT kind FROM actors WHERE id=?').get(event.steward);
      if (!next || next.kind !== 'person') throw invalid('steward must be a registered person');
      if (event.steward_left !== undefined && event.steward_left !== true) throw invalid('steward_left can only be true');
      const context = this.read(item).context;
      // The steward has left the organization: a leader disabled their account, so the handoff need not wait out their
      // inactivity. The server records that basis on the event. Live, it must still be true now; an import trusts the
      // recorded basis, because account state isn't part of an export and the event hash covers the field.
      const left = event.steward_left === true && (importing
        || this.db.prepare('SELECT disabled FROM person_state WHERE id=?').get(context.steward ?? '')?.disabled === 1);
      if (event.steward_left === true && !left) throw refused('the current steward has not left: their account is not disabled');
      if (context.rules >= 2 && !left) {
        const consented = this.events(item).some(entry => entry.type === 'checked_in'
          && entry.actor === context.steward && entry.consent === true);
        const events = this.events(item);
        const posts = this.db.prepare('SELECT post_id, opened_seq, closed_seq FROM stage_posts WHERE item=?').all(item);
        // Rules 3 has stage identities, so it measures only the active stage.
        // Keep older histories replayable under their original item-wide rule.
        const inactivity = context.rules >= 3
          ? stewardInactivity(events, { steward: context.steward, activePost: context.activePost, posts, now: parseAt(event.at) })
          : legacyInactive(events, context.steward, event.at);
        if (!consented && !inactivity.inactive) throw refused(context.rules >= 3
          ? 'steward consent or fourteen days of active-stage inactivity required'
          : 'steward consent or fourteen days of inactivity required');
      }
    }
    if (event.type === 'commented' && event.kind === 'transfer_request') {
      const context = this.read(item).context;
      const events = this.events(item);
      const posts = this.db.prepare('SELECT post_id, opened_seq, closed_seq FROM stage_posts WHERE item=?').all(item);
      const report = reconciliation(events, { posts, steward: context.steward, now: parseAt(event.at) });
      const inactivity = stewardInactivity(events, { steward: context.steward, activePost: context.activePost, posts, now: parseAt(event.at) });
      const eligibility = transferEligibility(report, inactivity, { person: event.actor, steward: context.steward });
      if (!eligibility.allowed) throw refused(eligibility.reason);
    }
    if (event.type === 'erased' && event.fork_copy !== undefined) {
      // Written by the store itself, right after a source item erased the wording this fork copied. The proof is the
      // source's own erasure record, so no person (and no import) can use it to erase a fork's text on their own say-so.
      const first = this.eventFromRow(this.firstEventRow(item) || {});
      const target = this.db.prepare('SELECT type FROM events WHERE item=? AND body_hash=?').get(item, event.body_hash);
      const proof = first?.type === 'forked' && first.parent?.item
        ? this.db.prepare(`SELECT 1 FROM events e JOIN bodies b ON b.hash=e.body_hash
            WHERE e.item=? AND e.type='erased' AND json_extract(b.bytes,'$.body_hash')=?`).get(first.parent.item, event.fork_copy) : null;
      if (target?.type !== 'forked' || !proof || typeof event.redacted_hash !== 'string') throw refused('fork copy erasure needs its source erasure');
    } else if (event.type === 'erased') {
      // Every path to an erasure (the product, a direct append, an import) meets the same rules.
      const context = this.read(item).context;
      const authority = this.actor(event.actor, item);
      const privileged = authority?.leader === true || event.actor === context.steward;
      if (!(context.rules >= 2)) {
        if (!privileged) throw refused('event not allowed');
      } else {
        const target = this.db.prepare('SELECT type, actor FROM events WHERE item=? AND body_hash=?').get(item, event.body_hash);
        if (!target) { if (!privileged) throw refused('event not allowed'); }
        else {
          if (['posted', 'forked', 'approved', 'returned', 'not_built', 'decided', 'experiment_not_helpful', 'op_withdrew', 'sent'].includes(target.type)) throw refused('decision records and original SEEs cannot erase');
          if (target.actor !== event.actor) {
            // Erasing someone else's words takes a leader. A steward can erase their own, not other people's comments on their post.
            if (authority?.leader !== true) throw refused('event not allowed');
            if (!['privacy', 'legal', 'safety', 'customer or employee personal data'].includes(event.ground)) throw refused('erase ground required');
            if (typeof event.note !== 'string' || event.note.length < 1 || event.note.length > 2000) throw refused('erase note required');
          }
        }
      }
    }
    if (event.type === 'posted' && this.eventRows(item).length !== 0) throw refused('posted event requires a fresh item');
    if (event.type === 'forked') {
      if (this.eventRows(item).length !== 0) throw refused('forked event requires a fresh item');
      const parent = event.parent;
      const row = parent && typeof parent.item === 'string' && Number.isInteger(parent.seq)
        ? this.db.prepare('SELECT hash FROM events WHERE item=? AND seq=?').get(parent.item, parent.seq)
        : null;
      if (!row || row.hash !== parent.hash) throw refused('fork parent does not match');
      // A fork copies its parent's text, so restricted work stays restricted: the fork carries the parent's audience,
      // exactly. A fork of open work has no audience. Older histories predate the rule, so an import keeps what it has.
      const inherited = this.readScope(parent.item)?.audience || [];
      if (Object.hasOwn(event, 'audience') ? stable(event.audience) !== stable(inherited) : (inherited.length && !importing))
        throw refused('a fork keeps its parent audience exactly');
      if (event.relation === 'renewal') {
        if (!event.basis || typeof event.basis.annex !== 'string' || typeof event.basis.what_is_new !== 'string' || !event.basis.what_is_new.trim() || event.basis.what_is_new.length > 2000) throw refused('renewal annex and what is new required');
        const annex = this.knowledge.entries('annex').find(entry => entry.hash === event.basis.annex);
        if (!annex || annex.body.parent?.item !== parent.item) throw refused('renewal annex does not target parent');
        if (this.knowledge.entries().some(entry => entry.kind === 'annex_response' && entry.body.kind === 'retract' && entry.body.annex === event.basis.annex)) throw refused('renewal annex is retracted');
        const parentEvents = this.events(parent.item), parentContext = this.read(parent.item).context;
        if (![parentContext.steward, parentEvents[0]?.actor].includes(event.actor)) throw refused('only the parent steward or original author may renew');
        if (this.db.prepare("SELECT 1 FROM events e JOIN bodies b ON b.hash=e.body_hash WHERE e.type='forked' AND e.actor=? AND json_extract(b.bytes,'$.relation')='renewal' AND json_extract(b.bytes,'$.basis.annex')=?").get(event.actor, event.basis.annex)) throw refused('renewal already exists for this annex');
      } else if (event.relation !== undefined) throw refused('invalid fork relation');
      if (event.from !== undefined) {
        const selected = this.events(parent.item)[parent.seq - 1];
        const kinds = { see: ['posted', 'forked', 'revised', 'checked', 'seen'], spec: ['specced'], artifact: ['tried'] };
        if (!selected || (event.from?.kind === 'snapshot' ? !this.db.prepare('SELECT 1 FROM stage_posts WHERE item=? AND closed_seq=? AND snapshot_hash=? AND post_id=?').get(parent.item, parent.seq, event.from.hash, event.from.post_id) : (!kinds[event.from?.kind]?.includes(selected.type) || selected.body_hash !== event.from.hash)))
          throw refused('fork selection does not match its parent event');
      }
      if (event.from !== undefined || event.seed_spec !== undefined || event.seed_policy === 2) {
        const point = this.forkPoint(parent.item, event.from, parent.seq, { extended: event.seed_policy === 2 });
        // Imported fork copies are historical records in their own chains. A
        // later parent erasure cannot recover or re-hash the original source.
        const redactedParent = importing && this.eventRows(parent.item).slice(0, parent.seq)
          .some(entry => this.db.prepare('SELECT erased FROM bodies WHERE hash=?').get(entry.body_hash)?.erased === 1);
        if (!redactedParent && (event.original !== point.original || stable(event.seed_spec) !== stable(point.seed_spec)))
          throw refused('fork content must match the selected historical point');
      }
    }
    if (event.type === 'specced' && event.scope !== undefined && !validScope(event.scope)) throw refused('invalid approved scope');
    if (event.type === 'specced' && this.read(item).context.rules !== 3
      && (event.ledger !== undefined || event.estimates !== undefined)) throw refused('working ledger is rules 3 only');
    if (event.type === 'specced' && this.read(item).context.rules === 3
      && (!validLedger(event.ledger, event.assumptions || [], event.open_questions || []) || !validEstimates(event.estimates || [])))
      throw refused('invalid working ledger or estimates');
    if (event.type === 'commented' && event.resolves !== undefined) {
      const resolution = event.resolves;
      if (!resolution || typeof resolution.ledger_id !== 'string' || !['answers', 'contradicts', 'supports'].includes(resolution.claim))
        throw refused('invalid ledger resolution claim');
      const ledger = this.events(item).filter(entry => entry.type === 'specced').at(-1)?.ledger || [];
      if (!ledger.some(entry => entry.id === resolution.ledger_id)) throw refused('ledger resolution must name a current entry');
    }
    if (event.type === 'steered' && event.scope !== undefined) {
      const specHash = this.read(item).context.specHash;
      const approved = this.events(item).find(entry => entry.type === 'specced' && entry.body_hash === specHash);
      if (!withinScope(approved?.scope || emptyScope(), event.scope)) throw refused('scope expansion requires a new spec and approval');
    }
    if (event.type === 'commented' && event.parent !== undefined) {
      const parent = this.db.prepare(`SELECT b.bytes FROM events e JOIN bodies b ON b.hash=e.body_hash
        WHERE e.item=? AND e.body_hash=? AND e.type='commented'`).get(item, event.parent);
      if (!parent) throw refused('parent must be a comment in this item');
      let body;
      try { body = JSON.parse(parent.bytes); } catch { throw refused('parent is invalid'); }
      if (body.anchor_kind !== event.anchor_kind || body.anchor_hash !== event.anchor_hash) throw refused('parent anchor does not match');
      if (this.read(item).context.rules === 3 && body.post_id !== event.post_id) throw refused('parent belongs to a frozen post');
    }
    const comment = hash => this.db.prepare(`SELECT b.bytes,b.erased FROM events e JOIN bodies b ON b.hash=e.body_hash
      WHERE e.item=? AND e.body_hash=? AND e.type='commented'`).get(item, hash);
    if (event.type === 'revised' && Array.isArray(event.credits)) for (const credit of event.credits) {
      const row = comment(credit?.comment);
      if (!row || row.erased) throw refused('credit must reference an unerased comment in this item');
      const body = JSON.parse(row.bytes);
      if (credit.mode === 'quoted' && (!event.text.includes(body.comment) || !body.comment.includes(credit.quote || body.comment)))
        throw refused('quoted credit must be verbatim in the comment and revision');
    }
    if (this.read(item).context.rules === 3 && event.type === 'specced' && Array.isArray(event.credits)) for (const credit of event.credits) {
      const row = comment(credit.comment);
      if (!row || (row.erased && !importing)) throw refused('credit must reference an unerased comment in this item');
      const body = JSON.parse(row.bytes);
      if (!row.erased && credit.mode === 'quoted' && ![...(event.must || []), ...(event.how_we_know || []), ...(event.out_of_scope || []),
        ...(event.assumptions || []), ...(event.open_questions || [])].some(text => text.includes(body.comment)))
        throw refused('quoted credit must be verbatim in the comment and spec');
    }
    if (event.type === 'steered' && event.source) {
      const row = comment(event.source);
      if (!row || row.erased) throw refused('steer source must be an unerased comment in this item');
      if (this.read(item).context.rules === 3 && JSON.parse(row.bytes).post_id !== event.post_id) throw refused('steer source belongs to a frozen post');
      if (event.mode === 'quoted' && !event.instruction.includes(JSON.parse(row.bytes).comment)) throw refused('quoted steer must be verbatim');
    }
    if (event.type === 'sent') {
      const packet = this.artifact(item, event.packet_hash);
      let data; try { data = packet && JSON.parse(packet); } catch { data = null; }
      if (!data || data.specHash !== event.spec_hash) throw refused('sent packet must exist and bind the spec hash');
    }
  }

  append(item, event, options = {}) {
    if (!options.idem) throw invalid('idem required');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const answer = this.appendInTransaction(item, event, options);
      this.db.exec('COMMIT');
      return answer;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  appendInTransaction(item, event, options) {
    const { expectedSeq, idem, authoritySnapshot, authorityVersion = 1, bodyHash } = options;
    if (event.type === 'specced' && this.read(item).context.rules === 3) {
      const prior = this.events(item).filter(entry => entry.type === 'specced').at(-1)?.ledger || [];
      event.ledger = normalizeLedger(item, event, prior);
      event.estimates = normalizeEstimates(event.estimates, this.events(item).filter(entry => entry.type === 'specced').at(-1)?.estimates || []);
    }
    const submittedHash = submittedEventHash(event, idem);
    const existing = this.db.prepare('SELECT * FROM events WHERE item=? AND idem=?').get(item, idem);
    if (existing) {
      const storedEvent = this.submittedEventFromRow(existing);
      const existingHash = existing.submitted_hash || (storedEvent && submittedEventHash(storedEvent, existing.idem));
      if (!existingHash) throw invalid('idempotency record cannot be compared');
      if (existingHash !== submittedHash) {
        throw refused('idempotency key reused with a different event');
      }
      if (!existing.submitted_hash) {
        this.db.prepare('UPDATE events SET submitted_hash=? WHERE item=? AND seq=?')
          .run(existingHash, item, existing.seq);
      }
      return { idempotent: true, seq: existing.seq, ...this.read(item) };
    }
    this.ensureEvent(item, event, options);
    if (this.eventCapReached(item, event.type)) throw refused('item is full');
    guard(this, item, event);
    const cached = this.db.prepare('SELECT * FROM items WHERE item=?').get(item);
    const currentSeq = cached?.seq || 0;
    if (expectedSeq !== undefined && expectedSeq !== currentSeq) throw refused('stale expectedSeq');
    const bytes = stable(bodyOf(event));
    const hashOfBody = bodyHash || scopedBodyHash(item, bytes);
    const prior = this.read(item);
    if (prior.refusal) throw refused(`cannot append: replay refused: ${prior.refusal}`);
    const authority = authoritySnapshot || this.actor(event.actor, item);
    const outcome = step(prior.context, { ...event, body_hash: hashOfBody }, authority);
    if (outcome.refusal) throw refused(outcome.refusal);
    const seq = currentSeq + 1;
    const previous = cached?.head || '';
    const hash = eventHash(previous, seq, event.type, event.actor, hashOfBody, event.at,
      authorityVersion === 1 ? authority : null);
    this.db.prepare('INSERT OR IGNORE INTO bodies(hash,bytes) VALUES(?,?)').run(hashOfBody, bytes);
    this.db.prepare(`INSERT INTO events(item,seq,type,actor,body_hash,prev_hash,hash,at,idem,
      submitted_hash,actor_kind,actor_leader,authority_version) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(item, seq, event.type, event.actor, hashOfBody, previous, hash, event.at, idem,
        submittedHash, authority.kind, authority.leader ? 1 : 0, authorityVersion);
    this.db.prepare(`INSERT INTO items(item,state,head,seq,context) VALUES(?,?,?,?,?)
      ON CONFLICT(item) DO UPDATE SET state=excluded.state,head=excluded.head,
      seq=excluded.seq,context=excluded.context`)
      .run(item, outcome.state, hash, seq, stable(outcome.context));
    if (outcome.context.rules === 3) {
      const before = prior.context.activePost, after = outcome.context.activePost;
      if (!before && after && ['posted', 'forked'].includes(event.type)) {
        this.db.prepare('INSERT INTO stage_posts(item,post_id,kind,opened_seq) VALUES(?,?,?,?)').run(item, after.id, after.kind, seq);
      } else if (before && before.id !== after?.id) {
        const closingEventIncluded = ['helped', 'shelved', 'failed'].includes(event.type);
        const snapshotSeq = closingEventIncluded ? seq : currentSeq;
        const snapshotHash = closingEventIncluded ? hash : previous;
        const decisionId = ['approved', 'returned', 'not_built', 'decided', 'experiment_not_helpful', 'op_withdrew'].includes(event.type) ? `decision:${hashOfBody}` : null;
        const changed = this.db.prepare('UPDATE stage_posts SET closed_seq=?,snapshot_hash=?,successor_post_id=? WHERE item=? AND post_id=? AND closed_seq IS NULL')
          .run(snapshotSeq, snapshotHash, decisionId ?? after?.id ?? null, item, before.id);
        if (changed.changes !== 1) throw refused('post freeze inconsistent');
        this.db.prepare('INSERT INTO closeout_jobs(item,post_id,snapshot_hash) VALUES(?,?,?)').run(item, before.id, snapshotHash);
        if (after) this.db.prepare('INSERT INTO stage_posts(item,post_id,kind,opened_seq,previous_post_id) VALUES(?,?,?,?,?)')
          .run(item, after.id, after.kind, seq, decisionId ?? before.id);
        if (['approved', 'returned', 'not_built', 'decided', 'experiment_not_helpful', 'op_withdrew'].includes(event.type)) {
          const decision = decisionId;
          this.db.prepare('INSERT INTO stage_posts(item,post_id,kind,opened_seq,previous_post_id,closed_seq,snapshot_hash,successor_post_id) VALUES(?,?,?,?,?,?,?,?)')
            .run(item, decision, 'decision', seq, before.id, seq, hash, after?.id ?? null);
          this.db.prepare('INSERT INTO closeout_jobs(item,post_id,snapshot_hash) VALUES(?,?,?)').run(item, decision, hash);
        }
      }
    }
    this.enqueueIntegrationOutbox(item, event, outcome.state, seq);
    if (event.type === 'forked') this.recordLineage(item);
    if (event.type === 'posted' || event.type === 'forked' || (event.type === 'specced' && prior.context.specHash === null) || (outcome.context.rules === 3 && ['returned', 'failed'].includes(event.type))) {
      const kind = ['specced', 'returned', 'failed'].includes(event.type) ? 'spec_draft' : 'see_first';
      const now = new Date(event.at).getTime();
      this.db.prepare(`INSERT OR IGNORE INTO effort_jobs(id,item,kind,trigger_seq,requester,state,attempts,next_at,last_error,created)
        VALUES(?,?,?,?,?,'queued',0,?,NULL,?)`)
        .run(digest(stable(['effort', item, kind, seq])), item, kind, seq, ['returned', 'failed'].includes(event.type) ? outcome.context.steward : event.actor, now, now);
    }
    if (outcome.context.rules === 3) this.db.prepare('UPDATE effort_jobs SET post_id=?,post_version=? WHERE item=? AND trigger_seq=? AND post_id IS NULL').run(outcome.context.activePost?.id ?? null, outcome.context.activePost?.version ?? null, item, seq);
    // A mention is a request, never an instruction. Agent output cannot ask itself
    // for more work, and hitting a cap never prevents the person's comment landing.
    if (event.type === 'commented' && authority.kind === 'person' && /@effort\b/i.test(event.comment)) {
      const dayStart = new Date(event.at); dayStart.setUTCHours(0, 0, 0, 0);
      const dayEnd = dayStart.getTime() + 24 * 60 * 60 * 1000;
      const tagsByPerson = this.db.prepare("SELECT count(*) AS n FROM effort_jobs WHERE kind='tag' AND requester=? AND created>=? AND created<?")
        .get(event.actor, dayStart.getTime(), dayEnd).n;
      const tagsByItem = this.db.prepare("SELECT count(*) AS n FROM effort_jobs WHERE kind='tag' AND item=? AND created>=? AND created<?")
        .get(item, dayStart.getTime(), dayEnd).n;
      if (tagsByPerson < 10 && tagsByItem < 30) this.db.prepare(`INSERT OR IGNORE INTO effort_jobs(id,item,kind,trigger_seq,requester,state,attempts,next_at,last_error,created)
        VALUES(?,?,?,?,?,'queued',0,?,NULL,?)`).run(digest(stable(['effort', item, 'tag', seq])), item, 'tag', seq, event.actor, new Date(event.at).getTime(), new Date(event.at).getTime());
    }
    if (outcome.effects.some(effect => effect.kind === 'build.stop')) {
      this.db.prepare("UPDATE runs SET status='stop_requested' WHERE item=? AND approval=? AND status='active'")
        .run(item, prior.context.approval);
    }
    if (outcome.context.rules === 3) this.db.prepare('UPDATE effort_jobs SET post_id=?,post_version=? WHERE item=? AND trigger_seq=? AND post_id IS NULL').run(outcome.context.activePost?.id ?? null, outcome.context.activePost?.version ?? null, item, seq);
    syncMemory(this, item);
    if (event.type === 'specced' && outcome.context.rules === 3) rebuildLedger(this);
    return { seq, hash, ...this.read(item), effects: outcome.effects };
  }

  // These rows are deliberately written before the event transaction commits. A
  // process can die after commit, but it cannot leave a delivered event without a
  // durable delivery record for a configured destination.
  enqueueIntegrationOutbox(item, event, stage, seq) {
    const destinations = this.db.prepare('SELECT name,include_text FROM integration_destinations WHERE enabled=1').all();
    const insert = this.db.prepare(`INSERT OR IGNORE INTO integration_outbox(destination,item,seq,event_type,stage,payload,state,attempts,next_at,created)
      VALUES(?,?,?,?,?,?, 'pending',0,?,?)`);
    for (const destination of destinations) {
      const payload = { item_id: item, stage, event_type: event.type, link: `/items/${encodeURIComponent(item)}` };
      const text = event.problem || event.note || event.comment;
      if (destination.include_text && typeof text === 'string') payload.text = text;
      const created = new Date(event.at).getTime();
      if (!Number.isSafeInteger(created)) throw new Error('event timestamp is invalid');
      insert.run(destination.name, item, seq, event.type, stage, stable(payload), created, created);
    }
  }

  verify(item) {
    const rows = this.eventRows(item);
    const erased = new Map();
    for (const row of rows.filter(row => row.type === 'erased')) {
      const bytes = this.db.prepare('SELECT bytes FROM bodies WHERE hash=?').get(row.body_hash)?.bytes;
      if (!bytes) continue;
      let receipt;
      try { receipt = JSON.parse(bytes); } catch {
        return { ok: false, seq: row.seq, reason: 'body' };
      }
      erased.set(receipt.body_hash, receipt.redacted_hash);
    }
    let previous = '';
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index];
      if (row.seq !== index + 1) return { ok: false, seq: row.seq, reason: 'sequence' };
      const body = this.db.prepare('SELECT bytes,erased FROM bodies WHERE hash=?').get(row.body_hash);
      if (body && body.erased !== 1 && scopedBodyHash(item, body.bytes) !== row.body_hash) {
        return { ok: false, seq: row.seq, reason: 'body' };
      }
      // The sealed receipt binds the replacement bytes as well as the original body hash.
      if (body?.erased === 1
          && erased.get(row.body_hash) !== scopedBodyHash(item, body.bytes)) {
        return { ok: false, seq: row.seq, reason: 'erasure' };
      }
      if (!body && !erased.has(row.body_hash)) return { ok: false, seq: row.seq, reason: 'body' };
      // An erased body cannot be re-hashed, but its receipt is in the chain.
      if (body && body.erased !== 1
          && submittedEventHash(this.submittedEventFromRow(row), row.idem) !== row.submitted_hash) {
        return { ok: false, seq: row.seq, reason: 'submission' };
      }
      const authority = row.authority_version === 1
        ? { kind: row.actor_kind, leader: row.actor_leader === 1 }
        : null;
      const hash = eventHash(previous, row.seq, row.type, row.actor, row.body_hash, row.at, authority);
      if (row.prev_hash !== previous || row.hash !== hash) {
        return { ok: false, seq: row.seq, reason: 'chain' };
      }
      previous = row.hash;
    }
    return { ok: true };
  }

  // Every item that has events or a cache row: orphaned events cannot hide, and the
  // cache must equal a full replay.
  verifyAll() {
    const names = new Set([
      ...this.db.prepare('SELECT DISTINCT item FROM events').all().map(row => row.item),
      ...this.db.prepare('SELECT item FROM items').all().map(row => row.item),
      ...this.db.prepare('SELECT child FROM lineage').all().map(row => row.child),
      ...this.db.prepare('SELECT DISTINCT item FROM search_docs').all().map(row => row.item),
      ...this.db.prepare('SELECT DISTINCT item FROM contributions').all().map(row => row.item),
    ]);
    return [...names].sort().map(item => {
      const chain = this.verify(item);
      if (!chain.ok) return { item, ...chain };
      const cache = this.db.prepare('SELECT * FROM items WHERE item=?').get(item);
      if (!cache) return { item, ok: false, reason: 'cache-missing' };
      const replay = this.read(item);
      if (replay.refusal) return { item, ok: false, reason: 'state' };
      const last = this.eventRows(item).at(-1);
      const same = cache.head === (last?.hash || '') && cache.seq === (last?.seq || 0)
        && cache.state === replay.state && cache.context === stable(replay.context);
      if (!same) return { item, ok: false, reason: 'cache' };
      const lineage = this.db.prepare('SELECT * FROM lineage WHERE child=?').get(item);
      const expectedLineage = this.lineageOf(item);
      if (stable(lineage || null) !== stable(expectedLineage)) return { item, ok: false, reason: 'lineage' };
      if (expectedLineage) {
        const parent = this.db.prepare('SELECT hash FROM events WHERE item=? AND seq=?').get(expectedLineage.parent_item, expectedLineage.parent_seq);
        if (parent?.hash !== expectedLineage.parent_hash) return { item, ok: false, reason: 'lineage-parent' };
      }
      if (!verifyMemory(this, item)) return { item, ok: false, reason: 'memory' };
      if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='stage_posts'").get()) {
        const expected = this.stageProjection(item);
        const posts = this.db.prepare('SELECT * FROM stage_posts WHERE item=? ORDER BY post_id').all(item);
        const jobs = this.db.prepare('SELECT item,post_id,snapshot_hash FROM closeout_jobs WHERE item=? ORDER BY post_id').all(item);
        if (stable(posts) !== stable(expected.posts) || stable(jobs) !== stable(expected.jobs)) return { item, ok: false, reason: 'stage-projection' };
        for (const job of this.db.prepare('SELECT * FROM closeout_jobs WHERE item=?').all(item)) {
          if (job.state === 'pending' && job.artifact_hash === null) continue;
          if (job.state !== 'done' || typeof job.artifact_hash !== 'string') return { item, ok: false, reason: 'closeout-state' };
          const post = posts.find(value => value.post_id === job.post_id && value.snapshot_hash === job.snapshot_hash);
          const closing = this.eventRows(item).find(row => row.hash === job.snapshot_hash);
          const events = this.eventRows(item).map(row => ({ ...this.eventFromRow(row), seq: row.seq,
            erased: this.db.prepare('SELECT erased FROM bodies WHERE hash=?').get(row.body_hash)?.erased === 1 }));
          let expectedReport;
          try { expectedReport = post && closing && buildCloseout(events, post, { hash: job.snapshot_hash, body_hash: closing.body_hash }); } catch {}
          if (!expectedReport || this.artifact(item, job.artifact_hash) !== JSON.stringify(expectedReport)) return { item, ok: false, reason: 'closeout-report' };
        }
      }
      return { item, ok: true };
    });
  }

  rebuild() {
    this.db.exec('DELETE FROM items');
    for (const { item } of this.db.prepare('SELECT DISTINCT item FROM events').all()) {
      const outcome = this.read(item);
      if (outcome.refusal) throw new Error(`cannot rebuild: replay refused: ${outcome.refusal}`);
      const last = this.eventRows(item).at(-1);
      this.db.prepare('INSERT INTO items VALUES(?,?,?,?,?)').run(
        item, outcome.state, last?.hash || '', last?.seq || 0, stable(outcome.context),
      );
    }
    if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='lineage'").get()) this.rebuildLineage();
    rebuildMemory(this);
    if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='stage_posts'").get()) this.rebuildStagePosts();
  }

  erase(item, targetHash, actor, at, { ground, note } = {}) {
    if (!targetHash || !actor || typeof at !== 'string' || !at) throw new Error('erase arguments required');
    this.db.exec('BEGIN IMMEDIATE');
    let forkCopies = { erased: 0, unreached: 0 };
    try {
      if (this.isHeld(item)) throw refused('legal hold blocks erasure');
      const target = this.db.prepare('SELECT * FROM events WHERE item=? AND body_hash=?').get(item, targetHash);
      if (!target) throw new Error('body is not part of item');
      const rules2 = this.read(item).context.rules >= 2;
      if (rules2 && ['posted', 'forked', 'approved', 'returned', 'not_built', 'decided', 'experiment_not_helpful', 'op_withdrew', 'sent'].includes(target.type)) throw refused('decision records and original SEEs cannot erase');
      const authority = this.actor(actor, item);
      if (!rules2 && !(authority?.leader || actor === this.read(item).context.steward)) throw refused('event not allowed');
      if (rules2 && target.actor !== actor) {
        if (authority?.leader !== true) throw refused('event not allowed');
        if (!['privacy', 'legal', 'safety', 'customer or employee personal data'].includes(ground)) throw refused('erase ground required');
        if (typeof note !== 'string' || note.length < 1 || note.length > 2000) throw refused('erase note required');
      }
      const current = this.db.prepare('SELECT seq FROM items WHERE item=?').get(item);
      const body = this.db.prepare('SELECT bytes FROM bodies WHERE hash=?').get(targetHash);
      if (!body) throw new Error('body is already erased');
      const tombstone = stable(redactBody(target.type, JSON.parse(body.bytes)));
      const redacted_hash = scopedBodyHash(item, tombstone);
      this.appendInTransaction(item, { type: 'erased', actor, body_hash: targetHash,
        redacted_hash, ...(target.actor !== actor ? { ground, note } : {}), at }, {
        expectedSeq: current?.seq || 0, idem: `erase:${targetHash}`,
      });
      // Keep machine fields so an erasure cannot corrupt item history.
      this.db.prepare('UPDATE bodies SET bytes=?, erased=1 WHERE hash=?').run(tombstone, targetHash);
      // Sent packets, closing reports and tries are stored copies. Any that contain the erased wording are replaced by a
      // placeholder, so the text is gone from the live database, from pages, and from every export and backup made later.
      this.redactStoredCopies(JSON.parse(body.bytes), targetHash);
      // A closeout is a derived view, never a second copy of erased content.
      this.db.prepare("UPDATE closeout_jobs SET state='pending',artifact_hash=NULL WHERE item=? AND post_id IN (SELECT post_id FROM stage_posts WHERE item=? AND opened_seq<=? AND closed_seq>=?)")
        .run(item, item, target.seq, target.seq);
      // Derived records are a separate append-only chain. Their tombstones and
      // digest cleanup are committed with this source erasure, never later.
      propagateErasure(this, targetHash, { reason: ground || 'author erased own content', at });
      rebuildLedger(this);   // the ledger table is a projection of specs: rebuild it from the now-redacted body
      syncMemory(this, item);
      forkCopies = this.eraseForkCopies(item, JSON.parse(body.bytes), targetHash, actor, at);
      this.db.exec('COMMIT');
      return forkCopies;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  exportJsonl() {
    const rows = this.db.prepare(`SELECT e.*,b.bytes,b.erased FROM events e LEFT JOIN bodies b ON b.hash=e.body_hash
      ORDER BY e.item,e.seq`).all();
    const actors = this.db.prepare('SELECT id,kind,leader,item FROM actors ORDER BY id').all();
    const lines = actors.map(row => JSON.stringify({ registry: row }));
    const artifacts = new Map();
    for (const row of rows) {
      if (!['sent', 'tried'].includes(row.type)) continue;
      const body = JSON.parse(row.bytes);
      const hash = row.type === 'sent' ? body.packet_hash : body.artifact_hash;
      const bytes = this.artifact(row.item, hash);
      if (bytes !== null) artifacts.set(`${row.item}:${hash}`, { item: row.item, hash, bytes });
    }
    lines.push(...[...artifacts.values()].sort((a, b) => `${a.item}:${a.hash}`.localeCompare(`${b.item}:${b.hash}`)).map(artifact => JSON.stringify({ artifact })));
    lines.push(...rows.map(row => JSON.stringify(row)));
    // Everything an organization needs to take its memory elsewhere, not only the events: who may read restricted work
    // (groups), the derived knowledge log (hash-chained), what was erased, and the small delivery state that stops an
    // imported copy from announcing everything again. Erased records leave only their hashes, never their text.
    // Accounts and passwords are not exported (people sign in again), and mentoring is private and stays out.
    const db = this.db, extra = { groups: 0, knowledge: 0, tombstones: 0, derived: 0 };
    for (const group of db.prepare('SELECT name,description FROM groups ORDER BY name').all()) {
      const members = db.prepare('SELECT person FROM group_members WHERE group_name=? ORDER BY person').all(group.name).map(row => row.person);
      lines.push(JSON.stringify({ group: { ...group, members } })); extra.groups += 1;
    }
    for (const row of db.prepare(`SELECT l.seq,l.kind,l.body,l.body_hash,l.prev_hash,l.hash,l.at,
        (t.target_hash IS NOT NULL OR COALESCE(k.erased,0)=1) AS gone FROM knowledge_log l
        LEFT JOIN knowledge_tombstones t ON t.target_hash=l.hash LEFT JOIN knowledge_bodies k ON k.body_hash=l.body_hash ORDER BY l.seq`).all()) {
      const { gone, body, ...rest } = row;
      lines.push(JSON.stringify({ knowledge: { ...rest, ...(gone ? { redacted: true } : { body }) } })); extra.knowledge += 1;
    }
    for (const row of db.prepare('SELECT * FROM knowledge_tombstones ORDER BY target_hash').all()) { lines.push(JSON.stringify({ tombstone: row })); extra.tombstones += 1; }
    for (const table of ['reanalysis_pairs', 'reanalysis_cursor', 'digest_entries', 'ping_log', 'reanalysis_mute']) {
      for (const row of db.prepare(`SELECT * FROM ${table}`).all()) { lines.push(JSON.stringify({ derived: { table, row } })); extra.derived += 1; }
    }
    lines.push(JSON.stringify({ complete: true, events: rows.length, actors: actors.length, artifacts: artifacts.size, ...extra }));
    return `${lines.join('\n')}\n`;
  }

  // An export is trusted data: it can name any person, any past decision and any authority snapshot, so import only a file you
  // made yourself or have verified (see `export --sign-key`). By default imported people keep NO current authority:
  // leaders are re-promoted deliberately with `person promote`. Past events keep the authority they were recorded with.
  importJsonl(text, { keepAuthority = false } = {}) {
    const lines = text.trim() ? text.trim().split('\n').map(JSON.parse) : [];
    const footer = lines.pop();
    const actors = lines.filter(row => row.registry).map(row => row.registry);
    const artifacts = lines.filter(row => row.artifact).map(row => row.artifact);
    const groupRows = lines.filter(row => row.group).map(row => row.group);
    const knowledgeRows = lines.filter(row => row.knowledge).map(row => row.knowledge);
    const tombstoneRows = lines.filter(row => row.tombstone).map(row => row.tombstone);
    const derivedRows = lines.filter(row => row.derived).map(row => row.derived);
    const events = lines.filter(row => !row.registry && !row.artifact && !row.group && !row.knowledge && !row.tombstone && !row.derived);
    // Exports made before groups and the knowledge log were included carry none of them and still import.
    if ((footer?.groups ?? 0) !== groupRows.length || (footer?.knowledge ?? 0) !== knowledgeRows.length
      || (footer?.tombstones ?? 0) !== tombstoneRows.length || (footer?.derived ?? 0) !== derivedRows.length) throw new Error('incomplete import');
    if (!footer?.complete || footer.events !== events.length || footer.actors !== actors.length) {
      throw new Error('incomplete import');
    }
    if ((footer.artifacts ?? 0) !== artifacts.length) throw new Error('incomplete artifact import');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const actor of actors) this.importActor(actor);          // replayed with the authority each event was recorded under
      // Groups first: a restricted post names its groups, and an event naming a missing group is refused.
      this.importGroups(groupRows);
      for (const artifact of artifacts) {
        if (typeof artifact.item !== 'string' || typeof artifact.hash !== 'string'
          || this.putArtifact(artifact.item, artifact.bytes) !== artifact.hash) throw new Error('bad import artifact');
      }
      const groups = new Map();
      for (const row of events) {
        if (!groups.has(row.item)) groups.set(row.item, []);
        groups.get(row.item).push(row);
      }
      const visiting = new Set(), imported = new Set();
      const importItem = item => {
        if (imported.has(item)) return;
        if (visiting.has(item)) throw new Error('cyclic fork lineage');
        const rows = groups.get(item);
        if (!rows) return; // ensureEvent still checks parents already in this store.
        visiting.add(item);
        const first = rows.find(row => row.seq === 1);
        if (first?.type === 'forked') importItem(JSON.parse(first.bytes).parent.item);
        for (const row of rows.sort((a, b) => a.seq - b.seq)) this.importRow(row, events);
        visiting.delete(item); imported.add(item);
      };
      for (const item of groups.keys()) importItem(item);
      this.importExtras({ knowledgeRows, tombstoneRows, derivedRows });
      // After the history is in, nobody keeps current authority from the file unless the operator says so.
      if (!keepAuthority) this.db.prepare("UPDATE actors SET leader=0 WHERE kind='person'").run();
      this.db.exec('COMMIT');
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  // Groups, the knowledge log and delivery state, imported inside the same transaction as the events. The knowledge log
  // must be empty: its chain is one sequence, so two cannot be merged.
  // A fork copies the source's SPEC lines into its own first event, and that event can't be erased by a person. When the
  // source erases wording, the copies of that wording in forks go with it: only the copied lines are blanked, the fork's
  // own SEE and everything else stay. A fork that can no longer take an erasure (it has reached a final state) is
  // counted, not skipped silently, so the person erasing can be told.
  eraseForkCopies(sourceItem, erasedBody, sourceHash, actor, at) {
    const wording = [];
    const visit = value => { if (typeof value === 'string') { if (value.length >= 8 && !/^[a-f0-9]{64}$/.test(value)) wording.push(value, JSON.stringify(value).slice(1, -1)); } else if (Array.isArray(value)) value.forEach(visit); else if (value && typeof value === 'object') Object.values(value).forEach(visit); };
    visit(erasedBody);
    const report = { erased: 0, unreached: 0 };
    if (!wording.length) return report;
    const hit = text => typeof text === 'string' && wording.some(part => text.includes(part));
    const forks = this.db.prepare(`SELECT e.item, e.body_hash, b.bytes FROM events e JOIN bodies b ON b.hash=e.body_hash
      WHERE e.type='forked' AND e.seq=1 AND b.erased=0 AND json_extract(b.bytes,'$.parent.item')=?`).all(sourceItem);
    for (const fork of forks) {
      const body = JSON.parse(fork.bytes); const seed = body.seed_spec;
      if (!seed || ![...(seed.must || []), ...(seed.how_we_know || []), ...(seed.out_of_scope || [])].some(hit)) continue;
      // Only a fork that copied this very SPEC. Another SPEC that happens to share a line is its own record.
      const copiedFrom = this.db.prepare("SELECT body_hash FROM events WHERE item=? AND type='specced' AND seq<=? ORDER BY seq DESC LIMIT 1").get(sourceItem, body.parent?.seq ?? 0);
      if (copiedFrom?.body_hash !== sourceHash) continue;
      const scrub = list => Array.isArray(list) ? list.map(text => hit(text) ? '[erased]' : text) : list;
      const tombstone = stable({ ...body, seed_spec: { ...seed, must: scrub(seed.must), how_we_know: scrub(seed.how_we_know), out_of_scope: scrub(seed.out_of_scope) } });
      this.db.exec('SAVEPOINT fork_copy');
      try {
        const current = this.db.prepare('SELECT seq FROM items WHERE item=?').get(fork.item);
        this.appendInTransaction(fork.item, { type: 'erased', actor, body_hash: fork.body_hash, redacted_hash: scopedBodyHash(fork.item, tombstone),
          fork_copy: sourceHash, at }, { expectedSeq: current?.seq || 0, idem: `erase:${fork.body_hash}` });
        this.db.prepare('UPDATE bodies SET bytes=?, erased=1 WHERE hash=?').run(tombstone, fork.body_hash);
        this.db.exec('RELEASE fork_copy'); report.erased += 1;
      } catch {
        this.db.exec('ROLLBACK TO fork_copy'); this.db.exec('RELEASE fork_copy'); report.unreached += 1;
      }
    }
    return report;
  }

  redactStoredCopies(erasedBody, exceptHash) {
    const wording = new Set();
    const visit = value => { if (typeof value === 'string') { if (value.length >= 8 && !/^[a-f0-9]{64}$/.test(value)) { wording.add(value); wording.add(JSON.stringify(value).slice(1, -1)); } } else if (Array.isArray(value)) value.forEach(visit); else if (value && typeof value === 'object') Object.values(value).forEach(visit); };
    visit(erasedBody);
    if (!wording.size) return 0;
    const placeholder = JSON.stringify({ redacted: true, note: 'This copy contained text that was erased.' });
    let changed = 0;
    for (const row of this.db.prepare('SELECT hash, bytes FROM bodies WHERE erased=0 AND hash != ? AND hash NOT IN (SELECT body_hash FROM events)').all(exceptHash)) {
      if (typeof row.bytes === 'string' && [...wording].some(text => readableText(row.bytes).includes(text))) {
        this.db.prepare('UPDATE bodies SET bytes=?, erased=1 WHERE hash=?').run(placeholder, row.hash); changed += 1;
      }
    }
    return changed;
  }

  importGroups(groupRows) {
    for (const group of groupRows) {
      if (typeof group.name !== 'string' || !Array.isArray(group.members)) throw new Error('bad import group');
      this.db.prepare('INSERT OR IGNORE INTO groups(name,description) VALUES(?,?)').run(group.name, group.description ?? '');
      for (const person of group.members) { this.actor(person); this.db.prepare('INSERT OR IGNORE INTO group_members VALUES(?,?)').run(group.name, person); }
    }
  }

  importExtras({ knowledgeRows, tombstoneRows, derivedRows }) {
    const db = this.db;
    if (knowledgeRows.length && db.prepare('SELECT COUNT(*) AS n FROM knowledge_log').get().n !== 0) throw new Error('knowledge log is not empty');
    const redacted = new Set();
    for (const row of knowledgeRows) {
      const gone = row.redacted === true;
      if (typeof row.hash !== 'string' || typeof row.body_hash !== 'string' || !Number.isInteger(row.seq) || (!gone && typeof row.body !== 'string')) throw new Error('bad import knowledge row');
      db.prepare('INSERT INTO knowledge_log(seq,kind,body,body_hash,prev_hash,hash,at) VALUES(?,?,?,?,?,?,?)').run(row.seq, row.kind, gone ? '' : row.body, row.body_hash, row.prev_hash, row.hash, row.at);
      if (gone) { redacted.add(row.body_hash); db.prepare('INSERT OR REPLACE INTO knowledge_bodies(body_hash,bytes,erased) VALUES(?,?,1)').run(row.body_hash, ''); }
      else db.prepare('INSERT OR IGNORE INTO knowledge_bodies(body_hash,bytes) VALUES(?,?)').run(row.body_hash, row.body);
    }
    for (const row of tombstoneRows) db.prepare('INSERT OR IGNORE INTO knowledge_tombstones(target_hash,reason,source_body_hash,at) VALUES(?,?,?,?)').run(row.target_hash, row.reason, row.source_body_hash ?? null, row.at);
    const allowed = new Set(['reanalysis_pairs', 'reanalysis_cursor', 'digest_entries', 'ping_log', 'reanalysis_mute']);
    for (const { table, row } of derivedRows) {
      if (!allowed.has(table)) throw new Error('bad import table');
      const columns = Object.keys(row); if (!columns.every(name => /^[a-z_]+$/.test(name))) throw new Error('bad import column');
      db.prepare(`INSERT OR IGNORE INTO ${table}(${columns.join(',')}) VALUES(${columns.map(() => '?').join(',')})`).run(...columns.map(name => row[name]));
    }
    const check = this.knowledge.verify();
    if (!check.ok) throw new Error('imported knowledge log does not verify');
  }

  importActor(actor) {
    if (!actor.id || !['person', 'gateway', 'run', 'source', 'agent'].includes(actor.kind)) {
      throw new Error('bad import actor');
    }
    if (!['person', 'source', 'agent'].includes(actor.kind) && !actor.item) throw new Error('bad import actor');
    this.db.prepare(`INSERT INTO actors(id,kind,leader,item) VALUES(?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET kind=excluded.kind, leader=excluded.leader, item=excluded.item`)
      .run(actor.id, actor.kind, actor.leader ? 1 : 0, actor.item || null);
  }

  importRow(row, allRows = [row]) {
    const erased = row.erased === 1;
    const hasReceipt = allRows.some(record => record.type === 'erased'
      && record.item === row.item && record.bytes
      && JSON.parse(record.bytes).body_hash === row.body_hash
      && JSON.parse(record.bytes).redacted_hash === scopedBodyHash(row.item, row.bytes));
    if (!row.bytes || (!erased && scopedBodyHash(row.item, row.bytes) !== row.body_hash)) {
      throw new Error('bad import body');
    }
    if (erased && !hasReceipt) throw new Error('erased import body lacks receipt');
    const authority = row.authority_version === 1
      ? { kind: row.actor_kind, leader: row.actor_leader === 1 }
      : null;
    if (eventHash(row.prev_hash, row.seq, row.type, row.actor, row.body_hash, row.at, authority) !== row.hash) {
      throw new Error('bad import chain');
    }
    const existing = this.db.prepare('SELECT * FROM events WHERE item=? AND idem=?').get(row.item, row.idem);
    if (existing) {
      const { bytes, erased: incomingErased, submitted_hash: incomingSubmittedHash, ...stored } = row;
      const { submitted_hash: existingSubmittedHash, ...incoming } = existing;
      const hash = incomingSubmittedHash || submittedEventHash({ ...JSON.parse(row.bytes), type: row.type, actor: row.actor, at: row.at }, row.idem);
      if (stable(incoming) !== stable(stored) || (existingSubmittedHash && existingSubmittedHash !== hash)) {
        throw new Error('conflicting import');
      }
      return;
    }
    const head = this.db.prepare('SELECT head,seq FROM items WHERE item=?').get(row.item);
    if (row.prev_hash !== (head?.head || '') || row.seq !== (head?.seq || 0) + 1) {
      throw new Error('import is not next in chain');
    }
    const event = { ...JSON.parse(row.bytes), type: row.type, actor: row.actor, at: row.at };
    if (!erased && row.submitted_hash && row.submitted_hash !== submittedEventHash(event, row.idem)) {
      throw new Error('bad import event');
    }
    const snapshot = { kind: row.actor_kind, leader: row.actor_leader === 1 };
    const answer = this.appendInTransaction(row.item, event, {
      expectedSeq: row.seq - 1,
      idem: row.idem,
      authoritySnapshot: snapshot,
      authorityVersion: row.authority_version || 0,
      bodyHash: erased ? row.body_hash : undefined,
      importing: true,
    });
    if (answer.hash !== row.hash) throw new Error('import hash differs');
    if (erased) this.db.prepare('UPDATE bodies SET erased=1 WHERE hash=?').run(row.body_hash);
  }

  close() { this.db.close(); }
}
