import { createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { invalid } from '../core/errors.js';
import { Provisioning } from './provisioning.js';

const scrypt = promisify(scryptCallback);
// Entries of 12 or more characters matter: the policy's length floor is 12, so shorter entries never reach the check.
const common = new Set(`password 123456 12345678 123456789 qwerty abc123 111111 1234567 password1
12345 1234567890 000000 letmein welcome monkey dragon football iloveyou admin login
princess solo passw0rd master sunshine ashley bailey shadow superman qazwsx trustno1
password1234 password12345 iloveyou1234 letmein123456 welcome123456 changeme1234
qwertyuiop12 monkey1234567 football12345 superman12345 sunshine12345 passw0rd1234
administrator`.split(/\s+/));
const hash = value => createHash('sha256').update(value).digest('hex');
const token = () => randomBytes(32).toString('base64url');
const now = () => Date.now();
const minute = 60_000;
const failureWindow = 15 * minute;
const accountFailureCeiling = 30;
// New hashes use the current cost. Older records keep verifying and are re-hashed on their next good login.
const SCRYPT_N = 2 ** 17;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_MAXMEM = 256 * 1024 * 1024;
// Failure rows are bounded so a flood of invented IDs cannot grow the table without limit.
const failureRowCap = 100_000;
// An unknown ID gets one scrypt run at the current cost, the same as a real account. It can never match.
const decoyRecord = () => `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${randomBytes(16).toString('base64url')}$${randomBytes(64).toString('base64url')}`;
const validAccountId = value => typeof value === 'string' && /^[a-z][a-z0-9._-]{0,63}$/.test(value)
  && value !== 'effort' && !value.startsWith('agent:') && !value.startsWith('source:') && !value.startsWith('oidc-') && !value.startsWith('scim-') && !/^[a-f0-9]{64}$/.test(value);

export class Auth {
  constructor(store, options = {}) {
    this.store = store;
    this.db = store.db;
    this.clock = options.clock || now;
    this.oidc = options.oidc || null;
    this.provisioning = new Provisioning(store, { clock: this.clock });
    this.buckets = new Map();
    this.lastBucketTime = -Infinity;
  }


  // The record format is scrypt$N$r$p$salt$value. This never applies the password policy.
  async record(password) {
    const salt = randomBytes(16).toString('base64url');
    const value = await scrypt(password, salt, 64, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, maxmem: SCRYPT_MAXMEM });
    return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt}$${value.toString('base64url')}`;
  }

  async passwordRecord(password) {
    this.checkPassword(password);
    return this.record(password);
  }

  checkPassword(password) {
    if (typeof password !== 'string' || password.length < 12
      || common.has(password.toLowerCase())) {
      throw invalid('password does not meet policy');
    }
  }

  async matches(password, record) {
    if (typeof password !== 'string') return false;          // a missing or non-text password never reaches the hash function
    const [kind, n, r, p, salt, expected] = String(record).split('$');
    if (kind !== 'scrypt') return false;
    const value = await scrypt(password, salt, 64, {
      N: Number(n), r: Number(r), p: Number(p), maxmem: SCRYPT_MAXMEM,
    });
    return timingSafeEqual(value, Buffer.from(expected, 'base64url'));
  }

  async createUser(id, password, leader = false, { mustChange = false } = {}) {
    if (!validAccountId(id)) throw invalid('invalid account id');
    if (this.db.prepare('SELECT 1 FROM users WHERE lower(id)=lower(?)').get(id)) throw invalid('account id exists');
    const record = await this.passwordRecord(password);
    this.db.prepare('INSERT INTO users(id,password,leader,must_change) VALUES(?,?,?,?)')
      .run(id, record, leader ? 1 : 0, mustChange ? 1 : 0);
    this.store.registerPerson(id, { leader });
  }

  // An invite can be made for one named account. Whoever redeems it gets that account and no other, so a forwarded
  // code can't be turned into a second, differently named person. Without a name, the redeemer picks one.
  createInvite(role, expires = this.clock() + 24 * 60 * minute, { forId = null } = {}) {
    if (!['member', 'leader'].includes(role)) throw new Error('invalid invite role');
    if (forId !== null && !validAccountId(forId)) throw new Error('invalid account id for invite');
    const value = token();
    this.db.prepare('INSERT INTO invites(digest,role,expires,for_id) VALUES(?,?,?,?)')
      .run(hash(value), role, expires, forId);
    return value;
  }

  take(key) {
    // A backwards clock adjustment must not reorder buckets or mint tokens.
    const at = Math.max(this.lastBucketTime, this.clock());
    this.lastBucketTime = at;
    const state = this.buckets.get(key) || { tokens: 5, at };
    const elapsed = at - state.at;
    state.tokens = Math.min(5, state.tokens + elapsed / minute);
    state.at = at;
    // Re-insert so the map stays in least-recently-used order for pruning.
    this.buckets.delete(key);
    this.buckets.set(key, state);
    if (this.buckets.size > 10_000) this.prune(at);
    if (state.tokens < 1) return false;
    state.tokens -= 1;
    return true;
  }

  prune(at) {
    const cutoff = at - 5 * minute;
    for (const [key, state] of this.buckets) {
      // Map order is oldest first. Once a bucket is current, every later one is too.
      if (state.at >= cutoff) break;
      this.buckets.delete(key);
    }
    // Hard cap: attacker-chosen identities can never grow this map without bound.
    while (this.buckets.size > 50_000) this.buckets.delete(this.buckets.keys().next().value);
  }

  loginBlocked(id, ip) {
    const now = this.clock();
    this.db.prepare('DELETE FROM login_failures WHERE at<?').run(now - failureWindow);
    const pair = this.db.prepare(
      'SELECT count(*) AS n, max(at) AS last FROM login_failures WHERE account=? AND ip=?',
    ).get(id, ip);
    // Lockout is per address, so a stranger's failures can never lock the owner out.
    if (pair.n > 0 && pair.last + Math.min(failureWindow, 1000 * 2 ** pair.n) > now) return true;
    const account = this.db.prepare('SELECT count(*) AS n FROM login_failures WHERE account=?').get(id);
    // Spread-out guessing hits a high ceiling that expires by itself.
    return account.n >= accountFailureCeiling;
  }

  allowed(ip, account, action = 'login') {
    // Both dimensions stop one address or one account from consuming all attempts.
    return this.take(`${action}:ip:${ip}`) && this.take(`${action}:account:${account}`);
  }

  async redeem(value, id, password, ip = 'local') {
    // Missing or non-text inputs are an ordinary refusal, never a crash inside hashing.
    if (typeof value !== 'string' || typeof password !== 'string') throw invalid('invite unavailable');
    if (!validAccountId(id)) throw invalid('invalid account id');
    const existing = this.db.prepare('SELECT id FROM users WHERE lower(id)=lower(?)').get(id);
    // Leave an exact duplicate to the INSERT below. That preserves the no-transaction-during-
    // password-work guarantee while still refusing case-variant identities before redemption.
    if (existing && existing.id !== id) throw invalid('account id exists');
    if (!this.allowed(ip, hash(value), 'invite')) throw invalid('try again later');
    const digest = hash(value);
    // Password work must finish before the transaction so other requests stay isolated.
    const record = await this.passwordRecord(password);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const invite = this.db.prepare('SELECT * FROM invites WHERE digest=?').get(digest);
      if (!invite || invite.expires <= this.clock() || invite.revoked === 1) throw invalid('invite unavailable');
      if (invite.for_id !== null && invite.for_id !== undefined && invite.for_id !== id) throw invalid('invite unavailable');
      const changed = this.db.prepare('UPDATE invites SET used=1 WHERE digest=? AND used=0').run(digest);
      if (changed.changes !== 1) throw invalid('invite unavailable');
      this.db.prepare('INSERT INTO users(id,password,leader) VALUES(?,?,?)')
        .run(id, record, invite.role === 'leader' ? 1 : 0);
      this.store.registerPerson(id, { leader: invite.role === 'leader' });
      this.db.exec('COMMIT');
      return this.newSession(id);
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  newSession(person, authMethod = 'password') {
    const value = token();
    const csrf = token();
    const time = this.clock();
    const insert = this.db.prepare(`INSERT INTO sessions(digest,person,csrf,created,seen,expires,auth_method)
      VALUES(?,?,?,?,?,?,?)`);
    insert.run(hash(value), person, csrf, time, time, time + 8 * 60 * minute, authMethod);
    if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sign_in_log'").get()) this.db.prepare('INSERT INTO sign_in_log(person,at) VALUES(?,?)').run(person, time);
    return { value, csrf };
  }

  beginOidc(binder) {
    if (!this.oidc) throw new Error('OIDC unavailable');
    return this.oidc.begin(binder);
  }

  async completeOidc(response) {
    if (!this.oidc) throw new Error('OIDC unavailable');
    const identity = await this.oidc.complete(response);
    if (identity.purpose !== 'login') throw new Error('OIDC response refused');   // a step-up answer is never a sign-in
    // A provisioned person is found by an existing link, or by their organization's link rule (app/provisioning.js).
    // Anyone else keeps the opaque issuer-and-subject ID exactly as before.
    const { person, org } = this.provisioning.resolveSignIn(identity);
    if (this.isDisabled(person)) throw new Error('person disabled');
    // Claims never change an existing local account. Leadership comes only from an administrator or from a
    // group mapping the operator added on the command line, and every grant is audited.
    try {
      const actor = this.store.actor(person, '');
      if (actor.kind !== 'person') throw new Error('OIDC identity collision');
    } catch (error) {
      if (error.message !== 'unknown actor') throw error;
      if (!this.oidc.autoProvision || person !== identity.id) throw new Error('OIDC person is not provisioned');
      this.store.registerPerson(person, { leader: false });
    }
    this.provisioning.signedIn(person, org, identity.claims);
    this.revokePerson(person);
    return this.newSession(person, 'oidc');
  }

  async login(id, password, ip = 'local') {
    if (!this.take(`login:ip:${ip}`) || typeof id !== 'string' || this.loginBlocked(id, ip)) {
      throw invalid('login unavailable');
    }
    const user = this.db.prepare(`SELECT u.*, coalesce(p.disabled, 0) AS disabled
      FROM users u LEFT JOIN person_state p ON p.id=u.id WHERE u.id=?`).get(id);
    // Every ID, known or not, runs exactly one scrypt at the current cost before any decision.
    const record = user?.password || decoyRecord();
    const valid = await this.matches(password, record);
    const temporaryUsed = user?.must_change === 1 && user?.temp_used === 1;
    if (!user || !valid || user.disabled === 1 || temporaryUsed) {
      // Known and unknown IDs get the same failure row, so lockout and pruning behave the same.
      this.recordFailure(id, ip);
      throw invalid('login unavailable');
    }
    if (!record.startsWith(`scrypt$${SCRYPT_N}$`)) await this.rehash(user, password);
    this.db.prepare('DELETE FROM login_failures WHERE account=? AND ip=?').run(id, ip);
    if (user.must_change === 1) this.db.prepare('UPDATE users SET temp_used=1 WHERE id=?').run(id);
    this.revokePerson(id);
    return this.newSession(id);
  }

  recordFailure(id, ip) {
    this.db.prepare('INSERT INTO login_failures(account,ip,at) VALUES(?,?,?)').run(id, ip, this.clock());
    const { n } = this.db.prepare('SELECT count(*) AS n FROM login_failures').get();
    const excess = n - failureRowCap;
    if (excess > 0) {
      this.db.prepare(`DELETE FROM login_failures WHERE rowid IN
        (SELECT rowid FROM login_failures ORDER BY at ASC LIMIT ?)`).run(excess);
    }
  }

  async rehash(user, password) {
    const next = await this.record(password);
    this.db.prepare('UPDATE users SET password=? WHERE id=? AND password=?').run(next, user.id, user.password);
  }

  session(value) {
    const row = this.db.prepare(`SELECT s.*, coalesce(p.disabled, 0) AS disabled, coalesce(u.must_change, 0) AS must_change
      FROM sessions s LEFT JOIN person_state p ON p.id=s.person LEFT JOIN users u ON u.id=s.person
      WHERE s.digest=?`).get(hash(value));
    if (!row || row.disabled === 1 || row.expires <= this.clock() || row.seen + 30 * minute <= this.clock()) {
      return null;
    }
    this.db.prepare('UPDATE sessions SET seen=? WHERE digest=?').run(this.clock(), row.digest);
    return row;
  }

  isDisabled(person) {
    return this.db.prepare('SELECT disabled FROM person_state WHERE id=?').get(person)?.disabled === 1;
  }

  revoke(value) {
    this.db.prepare('DELETE FROM sessions WHERE digest=?').run(hash(value));
  }

  revokePerson(person) {
    this.db.prepare('DELETE FROM sessions WHERE person=?').run(person);
  }

  // A person changes their own password with a fresh step-up. The step-up is consumed, every
  // session for the person ends, and the caller gets one new session.
  async changePassword(value, password) {
    this.checkPassword(password);
    const session = this.session(value);
    if (!session || !this.useStepup(value)) throw invalid('step-up unavailable');
    const record = await this.record(password);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const changed = this.db.prepare('UPDATE users SET password=?, must_change=0, temp_used=0 WHERE id=?')
        .run(record, session.person).changes;
      if (changed !== 1) throw invalid('step-up unavailable');
      this.revokePerson(session.person);
      const next = this.newSession(session.person);
      this.db.exec('COMMIT');
      return next;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  // Administrator actions. Each one is a CLI command; none is reachable over HTTP.
  listPeople() {
    return this.db.prepare(`SELECT a.id, a.kind, a.leader, coalesce(p.disabled, 0) AS disabled, max(l.at) AS last_sign_in,
      coalesce(u.must_change, 0) AS must_change
      FROM actors a LEFT JOIN person_state p ON p.id=a.id LEFT JOIN users u ON u.id=a.id LEFT JOIN sign_in_log l ON l.person=a.id
      WHERE a.kind='person' GROUP BY a.id,a.kind,a.leader,p.disabled,u.must_change ORDER BY a.id`).all();
  }

  requirePerson(id) {
    const row = this.db.prepare('SELECT kind FROM actors WHERE id=?').get(id);
    if (!row || row.kind !== 'person') throw new Error('unknown person');
  }

  // Refuses the change when it would leave no enabled leader. Called before demoting or disabling.
  guardLeader(id) {
    const actor = this.db.prepare("SELECT leader FROM actors WHERE id=? AND kind='person'").get(id);
    if (!actor || actor.leader !== 1) return;
    const others = this.db.prepare(`SELECT count(*) AS n FROM actors a
      WHERE a.kind='person' AND a.leader=1 AND a.id<>?
      AND NOT EXISTS (SELECT 1 FROM person_state p WHERE p.id=a.id AND p.disabled=1)`).get(id).n;
    if (others < 1) throw new Error('at least one enabled leader must remain');
  }

  setDisabled(id, disabled) {
    this.requirePerson(id);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (disabled) {
        this.guardLeader(id);
        this.revokePerson(id);
      }
      this.db.prepare(`INSERT INTO person_state(id,disabled) VALUES(?,?)
        ON CONFLICT(id) DO UPDATE SET disabled=excluded.disabled`).run(id, disabled ? 1 : 0);
      this.db.exec('COMMIT');
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  disablePerson(id) { this.setDisabled(id, true); }

  enablePerson(id) { this.setDisabled(id, false); }

  setLeader(id, leader) {
    this.requirePerson(id);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (!leader) this.guardLeader(id);
      this.store.registerPerson(id, { leader });
      this.db.prepare('UPDATE users SET leader=? WHERE id=?').run(leader ? 1 : 0, id);
      this.db.exec('COMMIT');
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  // Returns a new temporary password (single-use, forces a change) and ends the person's sessions.
  async resetPerson(id) {
    const user = this.db.prepare('SELECT id FROM users WHERE id=?').get(id);
    if (!user) throw new Error('unknown person');
    const code = `Reset-${randomBytes(18).toString('base64url')}-9a`;
    const record = await this.record(code);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('UPDATE users SET password=?, must_change=1, temp_used=0 WHERE id=?').run(record, id);
      this.db.prepare('DELETE FROM login_failures WHERE account=?').run(id);
      this.revokePerson(id);
      this.db.exec('COMMIT');
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw error;
    }
    return code;
  }

  // Shows a prefix of each invite's digest. The token itself is never stored or listed.
  listInvites() {
    const current = this.clock();
    return this.db.prepare('SELECT digest, role, expires, used, revoked, for_id FROM invites ORDER BY expires, digest').all()
      .map(row => ({ id: row.digest.slice(0, 12), role: row.role, expires: row.expires, ...(row.for_id ? { for: row.for_id } : {}),
        status: row.revoked === 1 ? 'revoked' : row.used === 1 ? 'used'
          : row.expires <= current ? 'expired' : 'open' }));
  }

  revokeInvite(id) {
    if (typeof id !== 'string' || !/^[a-f0-9]{12,64}$/.test(id)) {
      throw new Error('invite id must be at least 12 hex characters');
    }
    const matches = this.db.prepare('SELECT digest, used, revoked FROM invites WHERE substr(digest,1,?)=?').all(id.length, id);
    if (matches.length !== 1) throw new Error('invite id matches no invite or more than one');
    const [invite] = matches;
    if (invite.used === 1 || invite.revoked === 1) throw new Error('invite is not open');
    if (this.db.prepare('UPDATE invites SET revoked=1 WHERE digest=? AND used=0 AND revoked=0').run(invite.digest).changes !== 1) {
      throw new Error('invite is not open');
    }
    return { id: invite.digest.slice(0, 12), status: 'revoked' };
  }

  async stepup(value, password, ip = 'local') {
    const session = this.session(value);
    if (!session || !this.allowed(ip, session.person, 'stepup')) {
      throw invalid('step-up unavailable');
    }
    if (session.auth_method !== 'password') throw invalid('step-up unavailable');
    const user = this.db.prepare('SELECT password FROM users WHERE id=?').get(session.person);
    if (!user || !await this.matches(password, user.password)) throw invalid('step-up unavailable');
    this.db.prepare('UPDATE sessions SET stepup=?,stepup_used=0 WHERE digest=?')
      .run(this.clock(), hash(value));
  }

  // Open demo only: a visitor's click is the step-up. The seats are made-up people in a private cast, so there is no password to
  // prove; the step-up stays single use and five minutes long, and only an open-demo session can ask for it this way.
  demoStepup(value) {
    const session = this.session(value);
    if (!session || session.auth_method !== 'open-demo') throw invalid('step-up unavailable');
    this.db.prepare('UPDATE sessions SET stepup=?,stepup_used=0 WHERE digest=?').run(this.clock(), hash(value));
  }

  // Single sign-on step-up. Approving work needs fresh proof that the person is at the keyboard. For a password session that
  // is the password; for a single-sign-on session it is signing in again at the identity provider. The answer must come
  // back to the same browser and the same session, for the same person, with a sign-in time after we asked.
  beginOidcStepup(value, binder, next, ip = 'local') {
    if (!this.oidc) throw new Error('OIDC unavailable');
    const session = this.session(value);
    if (!session || session.auth_method !== 'oidc' || !this.allowed(ip, session.person, 'stepup')) throw invalid('step-up unavailable');
    return this.oidc.begin(binder, { purpose: 'stepup', sessionDigest: hash(value), next });
  }

  async completeOidcStepup(value, response) {
    if (!this.oidc) throw new Error('OIDC unavailable');
    const session = this.session(value);
    if (!session || session.auth_method !== 'oidc') throw invalid('step-up unavailable');
    const identity = await this.oidc.complete(response);
    if (identity.purpose !== 'stepup' || identity.sessionDigest !== hash(value) || this.provisioning.personFor(identity) !== session.person) throw invalid('step-up unavailable');
    this.db.prepare('UPDATE sessions SET stepup=?,stepup_used=0 WHERE digest=?').run(this.clock(), hash(value));
    return { next: identity.next };
  }

  // Whether a fresh, unused step-up exists right now, so a page can say so. It does not consume it.
  stepupFresh(value) {
    const row = this.session(value);
    return Boolean(row && row.stepup && row.stepup_used === 0 && row.stepup + 5 * minute >= this.clock());
  }

  useStepup(value) {
    const row = this.session(value);
    // Approval needs recent proof and consumes it so a captured session cannot replay approval.
    if (!row || row.stepup + 5 * minute < this.clock()) return false;
    const update = this.db.prepare('UPDATE sessions SET stepup_used=1 WHERE digest=? AND stepup_used=0');
    return update.run(hash(value)).changes === 1;
  }

  hasStepup(value) {
    const row = this.session(value);
    return Boolean(row && row.stepup + 5 * minute >= this.clock() && row.stepup_used === 0);
  }

  reviewApproval(value, item, specHash, seq) {
    const row = this.session(value);
    if (!row) return false;
    return this.db.prepare('UPDATE sessions SET review_item=?,review_spec_hash=?,review_seq=? WHERE digest=?')
      .run(item, specHash, seq, hash(value)).changes === 1;
  }

  approvalReview(value, item) {
    const row = this.session(value);
    if (!row || row.review_item !== item) return null;
    return { specHash: row.review_spec_hash, seq: row.review_seq };
  }

  createToken(kind, item) {
    if (!['gateway', 'run'].includes(kind)) throw new Error('invalid token kind');
    const value = token();
    const insert = this.db.prepare('INSERT INTO api_tokens(digest,kind,item) VALUES(?,?,?)');
    insert.run(hash(value), kind, item);
    this.store.registerToken(hash(value), { kind, item });
    return value;
  }
}
