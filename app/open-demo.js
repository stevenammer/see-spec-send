// The open live demo: anyone who finds the address can play, with no invite, no email and no password.
//
// How it keeps the product's core rule meaningful for one lone visitor: every visitor gets a PRIVATE CAST. Pressing the
// button creates seven made-up people (You, plus the invented roster Jose, Omar, Cleo, Priya, Wren and Dara), a private
// group, and a private copy of the four seeded stories that only that group can read. A persona bar on every page lets the
// visitor take any seat, labelled demo-only. The machine rules are untouched: whoever posts and specs the work is its
// author, so "You" cannot approve it and cannot vote that it helps; the visitor has to take a leader's seat to approve and
// another member's seat to vote. Nothing is faked: each of those is a real event by a real (made-up) actor.
//
// What stops an open door from being a money tap lives in two places. Dollars: the per-visitor and per-network day caps are
// enforced by the gateway ledger itself (gateway/ledger.js openDoorCheck), next to the per-person cap, so a spend can't
// pass the app by going around it. Counts (cohorts, builds): enforced here, at the moment they would be created. All of it
// is read from the sealed gateway policy; when a key is missing the door stays shut.
import { createHash, randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import { Ledger, OPEN_DOOR_KEYS } from '../gateway/ledger.js';
import { killed } from '../worker/control.js';
import { ROSTER, seedStories } from '../deploy/hosted-demo/seed.js';

export const COOKIE_PLAIN = 'sss-visitor';
const digest = value => createHash('sha256').update(value).digest('hex');
const DAY_MS = 86_400_000;
const SNAPSHOT_MS = 3000;
const dayStart = now => Math.floor(now / DAY_MS) * DAY_MS;

// The seats a visitor can take. "you" is the visitor's own seat (a member who posts the problem); the rest are the invented roster.
export const PERSONAS = Object.freeze([
  { name: 'you', label: 'You', leader: false, note: 'a member; you post the problem and write the spec' },
  ...ROSTER.map(person => ({ name: person.id, label: person.id[0].toUpperCase() + person.id.slice(1), leader: person.leader,
    note: person.leader ? 'a leader; leaders can approve work they did not write' : 'a member; members can say a try helped if they did not shape it' })),
]);
const personaNames = new Set(PERSONAS.map(persona => persona.name));

// One network key per address: an IPv4 address as is, an IPv6 address by its /64 (one household or one phone, not one address
// in a block anyone can rotate through). Only a salted hash is stored, and the database is wiped at midnight UTC.
export function expandV6(address) {
  const bare = address.split('%')[0];
  const [head, tail = null] = bare.split('::');
  const part = text => (text ? text.split(':') : []);
  let groups = part(head);
  if (tail !== null) groups = [...groups, ...Array(8 - groups.length - part(tail).length).fill('0'), ...part(tail)];
  return groups.map(group => group.padStart(4, '0'));
}
export function networkPart(address) {
  const text = String(address ?? '').replace(/^::ffff:/i, '');
  const kind = isIP(text);
  if (kind === 4) return text;
  if (kind === 6) return `${expandV6(text).slice(0, 4).join(':')}::/64`;
  return `peer:${text}`;
}

export class OpenDemo {
  constructor(store, auth, { clock = Date.now, ledger = new Ledger(store, { clock }) } = {}) {
    this.store = store; this.db = store.db; this.auth = auth; this.clock = clock; this.ledger = ledger;
    this.db.exec(`CREATE TABLE IF NOT EXISTS open_visitor(visitor TEXT PRIMARY KEY, net TEXT NOT NULL, token TEXT NOT NULL UNIQUE, created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS open_cohort(person TEXT PRIMARY KEY, visitor TEXT NOT NULL, net TEXT NOT NULL, persona TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS open_cohort_visitor ON open_cohort(visitor);
      CREATE TABLE IF NOT EXISTS open_build(id INTEGER PRIMARY KEY AUTOINCREMENT, visitor TEXT NOT NULL, net TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS open_meta(k TEXT PRIMARY KEY, v TEXT NOT NULL);`);
    // The salt only has to be unguessable and stay with this database.
    this.db.prepare('INSERT OR IGNORE INTO open_meta(k,v) VALUES(?,?)').run('salt', randomBytes(24).toString('hex'));
    this.salt = this.db.prepare("SELECT v FROM open_meta WHERE k='salt'").get().v;
  }

  // The sealed policy decides whether the door can open at all. Any missing key keeps it shut (fail closed).
  config() {
    const policy = this.ledger.policy();
    const missing = OPEN_DOOR_KEYS.filter(key => !Number.isSafeInteger(policy[key]) || policy[key] <= 0);
    return { policy, missing };
  }

  networkOf(address) { return digest(`${this.salt}|${networkPart(address)}`).slice(0, 24); }

  // The money picture (day total, lifetime total, per-visitor and per-network totals) for deciding whether to open the door or
  // start a build. It is plain sums over the receipt tables, no seal checks, computed at most once every few seconds however many
  // pages ask. The gateway ledger enforces the real caps at every admission, verified and in a transaction, and does not use this;
  // a few seconds of staleness only moves when the door closes by a call or two.
  snapshot() {
    const now = this.clock();
    if (this.cached && now - this.cached.at < SNAPSHOT_MS && now >= this.cached.at) return this.cached;
    const day = new Date(now).toISOString().slice(0, 10);
    const has = name => this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
    const lanes = ['gateway_receipts', 'gateway_quest_receipts', 'gateway_effort_receipts', 'gateway_analysis_receipts'].filter(has);
    const sum = (where, ...args) => lanes.reduce((n, table) => n + this.db.prepare(`SELECT COALESCE(SUM(charged_micros),0) AS s FROM ${table} ${where}`).get(...args).s, 0);
    const byVisitor = new Map(), byNetwork = new Map();
    const add = (cohort, micros) => { if (cohort) { byVisitor.set(cohort.visitor, (byVisitor.get(cohort.visitor) ?? 0) + micros); byNetwork.set(cohort.net, (byNetwork.get(cohort.net) ?? 0) + micros); } };
    for (const table of lanes.filter(name => name !== 'gateway_receipts')) {
      for (const row of this.db.prepare(`SELECT person, SUM(charged_micros) AS s FROM ${table} WHERE day=? GROUP BY person`).all(day)) add(this.cohortOf(row.person), row.s);
    }
    if (lanes.includes('gateway_receipts')) {
      for (const row of this.db.prepare('SELECT item, SUM(charged_micros) AS s FROM gateway_receipts WHERE day=? GROUP BY item').all(day)) add(this.cohortOf(this.ledger.itemOwner(row.item)), row.s);
    }
    this.cached = { at: now, day, dayTotal: sum('WHERE day=?', day), lifetime: sum(''), open: { byVisitor, byNetwork } };
    return this.cached;
  }

  // 'ok', or the reason the demo is resting. Never throws: the page says "resting" for every one of these.
  status(address = null) {
    let config;
    try { config = this.config(); } catch { return { ok: false, reason: 'ledger' }; }
    if (!config.policy.enabled || config.missing.length) return { ok: false, reason: 'policy' };
    if (killed(this.store)) return { ok: false, reason: 'stopped' };
    const start = dayStart(this.clock());
    try {
      const money = this.snapshot();
      // Less than one worst-case model call of room left in the day means nothing could run: rest now rather than fail later.
      if (money.dayTotal + ROOM_MICROS > config.policy.day_micros) return { ok: false, reason: 'day' };
      if (money.lifetime + ROOM_MICROS > config.policy.global_micros) return { ok: false, reason: 'lifetime' };
    } catch { return { ok: false, reason: 'ledger' }; }
    if (this.db.prepare('SELECT count(*) n FROM open_visitor WHERE created>=?').get(start).n >= config.policy.open_visitors_per_day) return { ok: false, reason: 'visitors' };
    if (address !== null) {
      const net = this.networkOf(address);
      if (this.db.prepare('SELECT count(*) n FROM open_visitor WHERE net=? AND created>=?').get(net, start).n >= config.policy.open_visitors_per_network_day) return { ok: false, reason: 'network-visitors' };
    }
    return { ok: true };
  }

  cohortOf(person) {
    return typeof person === 'string' ? this.db.prepare('SELECT * FROM open_cohort WHERE person=?').get(person) ?? null : null;
  }
  groupOf(cohort) { return `demo-${cohort.visitor}`; }
  personOf(visitor, persona) { return `${persona}.${visitor}`; }

  // Starts (or resumes) a visitor. Returns { session, token } or { resting: reason }. `token` is the resume cookie value.
  enter({ address, resume = null }) {
    const now = this.clock();
    // A returning visitor with a valid resume cookie gets their own cast back and costs no new cohort.
    const known = typeof resume === 'string' && resume.length === 43 ? this.db.prepare('SELECT * FROM open_visitor WHERE token=? AND created>=?').get(digest(resume), dayStart(now)) : null;
    if (known) {
      const state = this.status();
      if (!state.ok && ['policy', 'stopped', 'day', 'lifetime', 'ledger'].includes(state.reason)) return { resting: state.reason };
      return { session: this.auth.newSession(this.personOf(known.visitor, 'you'), 'open-demo'), token: resume, visitor: known.visitor };
    }
    const state = this.status(address);
    if (!state.ok) return { resting: state.reason };
    // One network can only create a few casts a day and only a few a minute; this is the session-churn limit.
    if (!this.auth.take(`open:ip:${this.networkOf(address)}`)) return { resting: 'rate' };
    const visitor = randomBytes(5).toString('hex').slice(0, 8);
    const token = randomBytes(32).toString('base64url');
    const net = this.networkOf(address);
    const person = persona => this.personOf(visitor, persona);
    // This whole method is synchronous, so two requests can't both take the last slot. The rows go in as one unit; the four
    // stories follow (Store.append runs its own transactions) and are private to the group from their first event.
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('INSERT INTO open_visitor(visitor,net,token,created) VALUES(?,?,?,?)').run(visitor, net, digest(token), now);
      const group = `demo-${visitor}`;
      this.store.groupCreate(group, 'Private cast for one open-demo visitor');
      for (const seat of PERSONAS) {
        this.store.registerPerson(person(seat.name), { leader: seat.leader });
        this.store.groupAdd(group, person(seat.name));
        this.db.prepare('INSERT INTO open_cohort(person,visitor,net,persona) VALUES(?,?,?,?)').run(person(seat.name), visitor, net, seat.name);
      }
      this.db.exec('COMMIT');
    } catch (error) { try { this.db.exec('ROLLBACK'); } catch { /* already rolled back */ } throw error; }
    seedStories(this.store, { now: new Date(now), who: id => person(id), itemId: id => `${id}-${visitor}`, audience: [`demo-${visitor}`] });
    return { session: this.auth.newSession(person('you'), 'open-demo'), token, visitor };
  }

  // Takes another seat. The seat must belong to the caller's own cast: the name is looked up inside it, never taken as an ID.
  switchTo(sessionToken, session, persona) {
    const mine = this.cohortOf(session.person);
    if (!mine || !personaNames.has(persona)) return null;
    this.auth.revoke(sessionToken);
    return this.auth.newSession(this.personOf(mine.visitor, persona), 'open-demo');
  }

  // May a build start for this visitor right now? Records nothing; `recordBuild` does that after the approval is accepted.
  // Counts and money are checked together so one answer is "resting" for whichever limit is reached first.
  buildAllowed(person) {
    const mine = this.cohortOf(person);
    if (!mine) return { ok: true };
    const state = this.status();
    if (!state.ok) return { ok: false, reason: state.reason };
    const { policy } = this.config(); const now = this.clock(), start = dayStart(now);
    const count = (column, value, since) => this.db.prepare(`SELECT count(*) n FROM open_build WHERE ${column}=? AND at>=?`).get(value, since).n;
    if (count('visitor', mine.visitor, start) >= policy.visitor_builds_per_day) return { ok: false, reason: 'visitor-builds' };
    if (count('net', mine.net, start) >= policy.network_builds_per_day) return { ok: false, reason: 'network-builds' };
    if (this.db.prepare('SELECT count(*) n FROM open_build WHERE at>=?').get(now - 3_600_000).n >= policy.open_builds_per_hour) return { ok: false, reason: 'hour' };
    // Room for at least one builder call in the visitor's and the network's own caps.
    const totals = this.snapshot().open;
    if ((totals.byVisitor.get(mine.visitor) ?? 0) + ROOM_MICROS > policy.visitor_day_micros) return { ok: false, reason: 'visitor-money' };
    if ((totals.byNetwork.get(mine.net) ?? 0) + ROOM_MICROS > policy.network_day_micros) return { ok: false, reason: 'network-money' };
    return { ok: true };
  }
  recordBuild(person) {
    const mine = this.cohortOf(person);
    if (mine) this.db.prepare('INSERT INTO open_build(visitor,net,at) VALUES(?,?,?)').run(mine.visitor, mine.net, this.clock());
  }

  // Which pages and calls a guest session may reach. Everything not listed is refused: no admin, no mentoring, no
  // connectors or outside research, no forks or renewals, no Quest (the visitor's cast is the only data they can touch).
  allowed(method, path) {
    const id = '[A-Za-z0-9_-]{1,128}';
    const get = [/^\/$/, /^\/items\/new$/, new RegExp(`^/items/${id}$`), new RegExp(`^/items/${id}/spec$`), /^\/words$/, /^\/api\/me$/, /^\/api\/items$/,
      new RegExp(`^/api/items/${id}(/events)?$`), new RegExp(`^/api/items/${id}/updates$`), new RegExp(`^/api/items/${id}/artifact/[a-f0-9]{64}$`)];
    const post = [/^\/api\/items$/, new RegExp(`^/api/items/${id}/(events|spec-draft|send)$`), /^\/api\/privacy\/confirm$/, /^\/api\/stepup$/, /^\/api\/logout$/, /^\/api\/open\/persona$/];
    return (method === 'GET' ? get : method === 'POST' ? post : []).some(pattern => pattern.test(path));
  }

  // Is the demo resting for this person right now: the whole demo (stopped, day or lifetime budget spent), or their own share?
  resting(person) {
    const state = this.status();
    if (!state.ok && ['policy', 'stopped', 'day', 'lifetime', 'ledger'].includes(state.reason)) return true;
    const mine = this.cohortOf(person);
    if (!mine) return false;
    try {
      const { policy } = this.config(); const totals = this.snapshot().open;
      return (totals.byVisitor.get(mine.visitor) ?? 0) + ROOM_MICROS > policy.visitor_day_micros || (totals.byNetwork.get(mine.net) ?? 0) + ROOM_MICROS > policy.network_day_micros;
    } catch { return true; }
  }

  // The private cast's bar: who you are right now, and the other seats. All of it is labelled demo-only.
  bar(person, next = '/') {
    const mine = this.cohortOf(person);
    if (!mine) return '';
    const here = PERSONAS.find(seat => seat.name === mine.persona);
    const target = /^\/items\/[A-Za-z0-9_-]{1,128}(\/spec)?$/.test(next) || next === '/' ? next : '/';
    const seats = PERSONAS.map(seat => `<form data-api="/api/open/persona" data-next="${target}"><input type="hidden" name="persona" value="${seat.name}"><button${seat.name === mine.persona ? ' aria-current="true" disabled' : ''}>${seat.label}${seat.leader ? ' (leader)' : ''}</button></form>`).join('');
    const rest = this.resting(person)
      ? '<p class="open-resting" role="status"><strong>The demo is resting.</strong> Today\'s budget, or your share of it, is used up, or the demo has been stopped. You can still read and move around what you made, but nothing new will be written or built until it wakes at 00:00 UTC. Come back tomorrow.</p>' : '';
    return `${rest}<section class="open-bar" aria-label="Demo seats"><p><strong>Demo only.</strong> ${here.name === 'you' ? 'You are in <strong>your own seat</strong>' : `You are sitting in the seat of <strong>${here.label}</strong>`}, ${here.note}. `
      + `Everyone here is made up, and this copy of the demo is private to you. The rule that makes the product work still holds: whoever wrote the work can't approve it or vote that it helps, so change seats to play the other parts.</p>`
      + `<div class="open-seats" role="group" aria-label="Change seat">${seats}</div></section>`;
  }
}

// One worst-case builder call at the live profile's limits (24 KB in, 8,192 tokens out) is about $0.028; round up. Below this
// much room in the day, or in a visitor's own share, a build can't finish, so the demo rests instead of starting one.
export const ROOM_MICROS = 30_000;
