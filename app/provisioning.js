import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { appendAudit } from '../core/audit.js';
import { subjectId } from './oidc.js';

// Provisioning from an identity provider (SCIM 2.0), group-to-role mappings, and how a single sign-on subject is
// tied to a provisioned person. The HTTP shape lives in app/scim.js; this module owns every rule and every write.
//
// Rules that hold everywhere in this file:
// - A change and its audit row commit together, or neither does.
// - Deprovisioning disables the person and deletes their sessions. It never deletes an actor, an event or a body.
// - The only role a mapping can grant is `leader`. The operator role is the command line itself and is not a role
//   anyone can be given over HTTP, by a token claim, or by a mapping.
// - A person is tied to a sign-in subject only by issuer and subject, by an Entra object ID inside a pinned tenant,
//   or by a verified email in a domain the operator named. Never by an unverified claim.

const sha = value => createHash('sha256').update(value).digest('hex');
const ORG = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const LINK_MODES = Object.freeze(['subject', 'email', 'entra-oid']);
export const MAPPABLE_ROLES = Object.freeze(['leader']);
const TOKEN = /^scim_[A-Za-z0-9_-]{43}$/;

export class ScimError extends Error {
  constructor(status, scimType, detail) {
    super(detail);
    this.status = status;
    this.scimType = scimType;
  }
}
const conflict = detail => new ScimError(409, 'uniqueness', detail);
const badValue = detail => new ScimError(400, 'invalidValue', detail);
const notFound = () => new ScimError(404, null, 'resource not found');

const cleanIssuer = value => {
  let url;
  try { url = new URL(value); } catch { throw new Error('issuer must be an https URL'); }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) || url.username || url.password || url.search || url.hash) {
    throw new Error('issuer must be a clean https URL');
  }
  // The same normal form OidcLogin uses, so the comparison at sign-in is exact.
  return url.toString().replace(/\/$/, '');
};
const userNameKey = value => value.toLowerCase();
// The address an email link compares against: the primary email, else a work email, else the first one.
const emailKey = resource => {
  const emails = Array.isArray(resource.emails) ? resource.emails.filter(entry => typeof entry?.value === 'string') : [];
  const chosen = emails.find(entry => entry.primary === true) || emails.find(entry => entry.type === 'work') || emails[0];
  return chosen ? chosen.value.toLowerCase() : null;
};

export class Provisioning {
  constructor(store, { clock = () => Date.now() } = {}) {
    this.store = store;
    this.db = store.db;
    this.clock = clock;
  }

  now() { return new Date(this.clock()).toISOString(); }

  tx(work) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  audit(command, detail) {
    appendAudit(this.db, { at: this.now(), command, outcome: 'ok', detail: JSON.stringify(detail) });
  }

  // ---- Organizations, tokens and mappings: command-line only ----

  addOrg({ org, issuer, link, tenant = null, emailDomains = [], groupsClaim = null, rateLimit = 600 }) {
    if (typeof org !== 'string' || !ORG.test(org)) throw new Error('organization name must be lowercase letters, digits, dots, dashes or underscores');
    const normalizedIssuer = cleanIssuer(issuer);
    if (!LINK_MODES.includes(link)) throw new Error(`--link must be one of ${LINK_MODES.join(', ')}`);
    if (tenant !== null && (typeof tenant !== 'string' || !/^[A-Za-z0-9-]{1,64}$/.test(tenant))) throw new Error('tenant ID is invalid');
    if (link === 'entra-oid' && !tenant) throw new Error('--link entra-oid needs --tenant: an object ID is only unique inside one tenant');
    const domains = emailDomains.map(domain => String(domain).toLowerCase());
    if (domains.some(domain => !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(domain))) throw new Error('email domain is invalid');
    if (link === 'email' && !domains.length) throw new Error('--link email needs at least one --email-domain that your identity provider owns');
    if (groupsClaim !== null && (typeof groupsClaim !== 'string' || !/^[A-Za-z][A-Za-z0-9_:.-]{0,63}$/.test(groupsClaim))) throw new Error('groups claim name is invalid');
    if (!Number.isInteger(rateLimit) || rateLimit < 10 || rateLimit > 10_000) throw new Error('rate limit must be 10 to 10000 requests a minute');
    if (this.db.prepare('SELECT 1 FROM scim_orgs WHERE org=? OR issuer=?').get(org, normalizedIssuer)) throw new Error('that organization or issuer is already configured');
    this.db.prepare('INSERT INTO scim_orgs(org,issuer,link,tenant,email_domains,groups_claim,rate_limit,created) VALUES(?,?,?,?,?,?,?,?)')
      .run(org, normalizedIssuer, link, tenant, JSON.stringify(domains), groupsClaim, rateLimit, this.now());
    return this.org(org);
  }

  org(name) {
    const row = this.db.prepare('SELECT * FROM scim_orgs WHERE org=?').get(name);
    return row ? { ...row, email_domains: JSON.parse(row.email_domains) } : null;
  }

  orgs() { return this.db.prepare('SELECT org FROM scim_orgs ORDER BY org').all().map(row => this.org(row.org)); }

  configured() { return Boolean(this.db.prepare('SELECT 1 FROM scim_orgs LIMIT 1').get()); }

  // The token is printed once and never stored. Only its SHA-256 digest is kept.
  createToken(org) {
    if (!this.org(org)) throw new Error('unknown organization; add it with scim org add first');
    const value = `scim_${randomBytes(32).toString('base64url')}`;
    this.db.prepare('INSERT INTO scim_tokens(digest,org,created) VALUES(?,?,?)').run(sha(value), org, this.now());
    return value;
  }

  listTokens() {
    return this.db.prepare('SELECT digest,org,created,revoked FROM scim_tokens ORDER BY created,digest').all()
      .map(row => ({ id: row.digest.slice(0, 12), org: row.org, created: row.created, status: row.revoked ? 'revoked' : 'active' }));
  }

  revokeToken(id) {
    if (typeof id !== 'string' || !/^[a-f0-9]{12,64}$/.test(id)) throw new Error('token id must be at least 12 hex characters');
    const rows = this.db.prepare('SELECT digest FROM scim_tokens WHERE substr(digest,1,?)=? AND revoked=0').all(id.length, id);
    if (rows.length !== 1) throw new Error('token id matches no active token or more than one');
    this.db.prepare('UPDATE scim_tokens SET revoked=1 WHERE digest=?').run(rows[0].digest);
    return { id: rows[0].digest.slice(0, 12), status: 'revoked' };
  }

  // Bearer token to organization. The lookup is by digest, so no token text is ever compared or kept.
  authenticate(value) {
    if (typeof value !== 'string' || !TOKEN.test(value)) return null;
    const row = this.db.prepare('SELECT org FROM scim_tokens WHERE digest=? AND revoked=0').get(sha(value));
    return row ? this.org(row.org) : null;
  }

  addMapping(org, group, role, { confirmLeader = false, actor = 'cli' } = {}) {
    const config = this.requireOrg(org);
    if (['admin', 'operator', 'administrator', 'owner'].includes(String(role).toLowerCase())) {
      throw new Error('the operator role is the command line itself; no mapping can grant it');
    }
    if (!MAPPABLE_ROLES.includes(role)) throw new Error(`role must be one of ${MAPPABLE_ROLES.join(', ')}`);
    if (typeof group !== 'string' || !group || group.length > 256 || /[\u0000-\u001f\u007f]/.test(group)) throw new Error('group must be 1 to 256 printable characters');
    // A leader can open the admin page, change people and set retention. Saying so out loud is the point.
    if (role === 'leader' && confirmLeader !== true) throw new Error('a leader mapping lets that group open the admin page and change people; pass --confirm-leader to add it');
    return this.tx(() => {
      if (this.db.prepare('SELECT 1 FROM idp_role_mappings WHERE org=? AND idp_group=? AND role=?').get(org, group, role)) throw new Error('mapping already exists');
      this.db.prepare('INSERT INTO idp_role_mappings(org,idp_group,role,created) VALUES(?,?,?,?)').run(org, group, role, this.now());
      this.audit('idp mapping add', { actor, org, group, role });
      return this.recomputeOrg(config);
    });
  }

  removeMapping(org, group, role, { actor = 'cli' } = {}) {
    const config = this.requireOrg(org);
    return this.tx(() => {
      if (this.db.prepare('DELETE FROM idp_role_mappings WHERE org=? AND idp_group=? AND role=?').run(org, group, role).changes !== 1) throw new Error('no such mapping');
      this.audit('idp mapping remove', { actor, org, group, role });
      return this.recomputeOrg(config);
    });
  }

  mappings(org = null) {
    return this.db.prepare('SELECT org,idp_group AS "group",role,created FROM idp_role_mappings WHERE (? IS NULL OR org=?) ORDER BY org,idp_group,role').all(org, org).map(row => ({ ...row }));
  }

  requireOrg(org) {
    const config = this.org(org);
    if (!config) throw new Error('unknown organization');
    return config;
  }

  // ---- People ----

  isDisabled(person) {
    return this.db.prepare('SELECT disabled FROM person_state WHERE id=?').get(person)?.disabled === 1;
  }

  setDisabledRow(person, disabled) {
    this.db.prepare(`INSERT INTO person_state(id,disabled) VALUES(?,?)
      ON CONFLICT(id) DO UPDATE SET disabled=excluded.disabled`).run(person, disabled ? 1 : 0);
  }

  // Deactivation always ends every session now, even for the last enabled leader: a person the company has removed must
  // not keep working because nobody else holds the role. The operator can promote someone with `person promote`.
  // Reactivation only lifts a disable that provisioning itself set; a leader's own disable in the app stays.
  applyActive(person, active, scimDisabled) {
    const disabled = this.isDisabled(person);
    if (!active) {
      this.db.prepare('DELETE FROM sessions WHERE person=?').run(person);
      if (!disabled) { this.setDisabledRow(person, true); return { scimDisabled: 1, changed: 'disabled' }; }
      return { scimDisabled, changed: null };
    }
    if (disabled && scimDisabled === 1) { this.setDisabledRow(person, false); return { scimDisabled: 0, changed: 'enabled' }; }
    return { scimDisabled: disabled ? scimDisabled : 0, changed: null };
  }

  leaderless() {
    return !this.db.prepare(`SELECT 1 FROM actors a WHERE a.kind='person' AND a.leader=1
      AND NOT EXISTS (SELECT 1 FROM person_state p WHERE p.id=a.id AND p.disabled=1) LIMIT 1`).get();
  }

  userRow(org, id) {
    return this.db.prepare('SELECT rowid AS seq, * FROM scim_users WHERE id=? AND org=? AND deleted=0').get(id, org);
  }

  createUser(config, resource) {
    return this.tx(() => {
      const { userName, externalId = null, active } = resource;
      const key = userNameKey(userName);
      if (this.db.prepare('SELECT 1 FROM scim_users WHERE org=? AND user_name_key=? AND deleted=0').get(config.org, key)) throw conflict('userName already exists');
      if (externalId !== null && this.db.prepare('SELECT 1 FROM scim_users WHERE org=? AND external_id=? AND deleted=0').get(config.org, externalId)) throw conflict('externalId already exists');
      let person;
      if (config.link === 'subject') {
        // externalId is the identity provider's own user ID, which is also the OIDC subject. The person is the same
        // opaque ID a direct single sign-on would have made, so someone who signed in before provisioning keeps history.
        if (externalId === null) throw badValue('externalId is required: it is the sign-in subject for this organization');
        person = subjectId(config.issuer, externalId);
        const existing = this.db.prepare('SELECT kind FROM actors WHERE id=?').get(person);
        if (existing && existing.kind !== 'person') throw conflict('identity collision');
        if (this.db.prepare('SELECT 1 FROM scim_users WHERE person=? AND deleted=0').get(person)) throw conflict('externalId already exists');
        const linked = this.db.prepare('SELECT person FROM oidc_links WHERE issuer=? AND subject=?').get(config.issuer, externalId);
        if (linked && linked.person !== person) throw conflict('identity collision');
        const other = this.db.prepare('SELECT subject FROM oidc_links WHERE issuer=? AND person=?').get(config.issuer, person);
        if (other && other.subject !== externalId) throw conflict('identity collision');
        if (!existing) this.store.registerPerson(person, { leader: false });
        if (!linked) this.db.prepare('INSERT INTO oidc_links(issuer,subject,person,via,created) VALUES(?,?,?,?,?)').run(config.issuer, externalId, person, 'subject', this.now());
      } else {
        person = `scim-${randomBytes(16).toString('hex')}`;
        this.store.registerPerson(person, { leader: false });
      }
      // A person provisioning had disabled, then deleted and now re-creates, is provisioning's to re-enable.
      const inherited = this.db.prepare('SELECT 1 FROM scim_users WHERE person=? AND deleted=1 AND scim_disabled=1').get(person) ? 1 : 0;
      const state = this.applyActive(person, active, inherited);
      const id = randomUUID(), at = this.now();
      this.db.prepare(`INSERT INTO scim_users(id,org,person,user_name,user_name_key,email_key,external_id,active,deleted,scim_disabled,resource,version,created,modified)
        VALUES(?,?,?,?,?,?,?,?,0,?,?,1,?,?)`).run(id, config.org, person, userName, key, emailKey(resource), externalId, active ? 1 : 0, state.scimDisabled, JSON.stringify(resource), at, at);
      const roles = this.recompute(person, config, 'scim');
      this.audit('scim user create', { actor: `scim:${config.org}`, org: config.org, id, person, active, ...this.warning(state) , ...(roles ? { role: roles } : {}) });
      return this.userRow(config.org, id);
    });
  }

  replaceUser(config, id, resource) {
    return this.tx(() => {
      const row = this.userRow(config.org, id);
      if (!row) throw notFound();
      const { userName, externalId = null, active } = resource;
      const key = userNameKey(userName);
      if (this.db.prepare('SELECT 1 FROM scim_users WHERE org=? AND user_name_key=? AND deleted=0 AND id<>?').get(config.org, key, id)) throw conflict('userName already exists');
      if (config.link === 'subject' && externalId !== row.external_id) throw new ScimError(400, 'mutability', 'externalId is the sign-in subject for this organization and cannot change');
      if (externalId !== null && this.db.prepare('SELECT 1 FROM scim_users WHERE org=? AND external_id=? AND deleted=0 AND id<>?').get(config.org, externalId, id)) throw conflict('externalId already exists');
      const state = this.applyActive(row.person, active, row.scim_disabled);
      this.db.prepare(`UPDATE scim_users SET user_name=?,user_name_key=?,email_key=?,external_id=?,active=?,scim_disabled=?,resource=?,version=version+1,modified=? WHERE id=?`)
        .run(userName, key, emailKey(resource), externalId, active ? 1 : 0, state.scimDisabled, JSON.stringify(resource), this.now(), id);
      const roles = this.recompute(row.person, config, 'scim');
      this.audit('scim user update', { actor: `scim:${config.org}`, org: config.org, id, person: row.person, active, ...this.warning(state), ...(roles ? { role: roles } : {}) });
      return this.userRow(config.org, id);
    });
  }

  // DELETE keeps the person and everything they wrote. It disables them, ends their sessions, takes them out of every
  // provisioned group, and clears the profile the provider sent, so a deleted user's name and email are not kept here.
  deleteUser(config, id) {
    return this.tx(() => {
      const row = this.userRow(config.org, id);
      if (!row) throw notFound();
      const state = this.applyActive(row.person, false, row.scim_disabled);
      const groups = this.db.prepare('DELETE FROM scim_group_members WHERE user_id=?').run(id).changes;
      this.db.prepare(`UPDATE scim_users SET deleted=1,active=0,scim_disabled=?,user_name='',user_name_key='',email_key=NULL,external_id=NULL,resource='{}',version=version+1,modified=? WHERE id=?`)
        .run(state.scimDisabled, this.now(), id);
      const roles = this.recompute(row.person, config, 'scim');
      this.audit('scim user delete', { actor: `scim:${config.org}`, org: config.org, id, person: row.person, groups, ...this.warning(state), ...(roles ? { role: roles } : {}) });
    });
  }

  warning(state) {
    if (state.changed !== 'disabled' || !this.leaderless()) return state.changed ? { changed: state.changed } : {};
    return { changed: state.changed, warning: 'no enabled leader remains; promote one with person promote' };
  }

  listUsers(org, filter, offset, limit) {
    if (filter && !['id', 'user_name_key', 'external_id'].includes(filter.column)) throw new ScimError(400, 'invalidFilter', 'unsupported filter');
    const [where, values] = filter ? [`AND ${filter.column}=?`, [filter.value]] : ['', []];
    const total = this.db.prepare(`SELECT count(*) AS n FROM scim_users WHERE org=? AND deleted=0 ${where}`).get(org, ...values).n;
    const rows = limit === 0 ? [] : this.db.prepare(`SELECT rowid AS seq, * FROM scim_users WHERE org=? AND deleted=0 ${where} ORDER BY rowid LIMIT ? OFFSET ?`).all(org, ...values, limit, offset);
    return { total, rows };
  }

  groupsOfUser(id) {
    return this.db.prepare(`SELECT g.id, g.display_name FROM scim_group_members m JOIN scim_groups g ON g.id=m.group_id
      WHERE m.user_id=? ORDER BY g.display_key`).all(id);
  }

  // ---- Groups ----

  groupRow(org, id) {
    return this.db.prepare('SELECT * FROM scim_groups WHERE id=? AND org=?').get(id, org);
  }

  members(groupId) {
    return this.db.prepare(`SELECT u.id, u.user_name FROM scim_group_members m JOIN scim_users u ON u.id=m.user_id
      WHERE m.group_id=? AND u.deleted=0 ORDER BY u.rowid`).all(groupId);
  }

  // Every member must be a live user of the same organization. Another organization's user ID is unknown here.
  memberRows(org, ids) {
    const unique = [...new Set(ids)];
    const rows = unique.map(id => this.db.prepare('SELECT id, person FROM scim_users WHERE id=? AND org=? AND deleted=0').get(id, org));
    if (rows.some(row => !row)) throw badValue('a member is not a user of this organization');
    return rows;
  }

  createGroup(config, { displayName, externalId = null, members = [] }) {
    return this.tx(() => {
      if (this.db.prepare('SELECT 1 FROM scim_groups WHERE org=? AND display_key=?').get(config.org, displayName.toLowerCase())) throw conflict('displayName already exists');
      const rows = this.memberRows(config.org, members);
      const id = randomUUID(), at = this.now();
      this.db.prepare('INSERT INTO scim_groups(id,org,display_name,display_key,external_id,version,created,modified) VALUES(?,?,?,?,?,1,?,?)')
        .run(id, config.org, displayName, displayName.toLowerCase(), externalId, at, at);
      for (const row of rows) this.db.prepare('INSERT INTO scim_group_members(group_id,user_id) VALUES(?,?)').run(id, row.id);
      const roles = this.recomputeMany(rows.map(row => row.person), config);
      this.audit('scim group create', { actor: `scim:${config.org}`, org: config.org, id, added: rows.length, ...(roles.length ? { role: roles } : {}) });
      return this.groupRow(config.org, id);
    });
  }

  replaceGroup(config, id, { displayName, externalId = null, members = [] }) {
    return this.tx(() => {
      const group = this.groupRow(config.org, id);
      if (!group) throw notFound();
      if (this.db.prepare('SELECT 1 FROM scim_groups WHERE org=? AND display_key=? AND id<>?').get(config.org, displayName.toLowerCase(), id)) throw conflict('displayName already exists');
      const wanted = this.memberRows(config.org, members);
      const current = this.db.prepare(`SELECT u.id, u.person FROM scim_group_members m JOIN scim_users u ON u.id=m.user_id WHERE m.group_id=?`).all(id);
      const wantedIds = new Set(wanted.map(row => row.id)), currentIds = new Set(current.map(row => row.id));
      const added = wanted.filter(row => !currentIds.has(row.id)), removed = current.filter(row => !wantedIds.has(row.id));
      for (const row of added) this.db.prepare('INSERT INTO scim_group_members(group_id,user_id) VALUES(?,?)').run(id, row.id);
      for (const row of removed) this.db.prepare('DELETE FROM scim_group_members WHERE group_id=? AND user_id=?').run(id, row.id);
      const renamed = group.display_name !== displayName || group.external_id !== externalId;
      this.db.prepare('UPDATE scim_groups SET display_name=?,display_key=?,external_id=?,version=version+1,modified=? WHERE id=?')
        .run(displayName, displayName.toLowerCase(), externalId, this.now(), id);
      // A rename can change which mapping applies, so then every member is checked again.
      const affected = renamed ? [...wanted, ...removed] : [...added, ...removed];
      const roles = this.recomputeMany(affected.map(row => row.person), config);
      this.audit('scim group update', { actor: `scim:${config.org}`, org: config.org, id, added: added.length, removed: removed.length, renamed, ...(roles.length ? { role: roles } : {}) });
      return this.groupRow(config.org, id);
    });
  }

  deleteGroup(config, id) {
    return this.tx(() => {
      const group = this.groupRow(config.org, id);
      if (!group) throw notFound();
      const current = this.db.prepare(`SELECT u.person FROM scim_group_members m JOIN scim_users u ON u.id=m.user_id WHERE m.group_id=?`).all(id);
      this.db.prepare('DELETE FROM scim_group_members WHERE group_id=?').run(id);
      this.db.prepare('DELETE FROM scim_groups WHERE id=?').run(id);
      const roles = this.recomputeMany(current.map(row => row.person), config);
      this.audit('scim group delete', { actor: `scim:${config.org}`, org: config.org, id, removed: current.length, ...(roles.length ? { role: roles } : {}) });
    });
  }

  listGroups(org, filter, offset, limit) {
    if (filter && !['id', 'display_key', 'external_id'].includes(filter.column)) throw new ScimError(400, 'invalidFilter', 'unsupported filter');
    const [where, values] = filter ? [`AND ${filter.column}=?`, [filter.value]] : ['', []];
    const total = this.db.prepare(`SELECT count(*) AS n FROM scim_groups WHERE org=? ${where}`).get(org, ...values).n;
    const rows = limit === 0 ? [] : this.db.prepare(`SELECT * FROM scim_groups WHERE org=? ${where} ORDER BY rowid LIMIT ? OFFSET ?`).all(org, ...values, limit, offset);
    return { total, rows };
  }

  // ---- Roles from groups ----

  // The groups that count for one person: provisioned group names and external IDs while their account is active, plus
  // the groups claim from their last sign-in when the organization reads one. A disabled person counts no groups.
  groupNames(person, config) {
    const names = new Set();
    if (this.isDisabled(person)) return names;
    for (const row of this.db.prepare(`SELECT g.display_name, g.external_id FROM scim_group_members m
      JOIN scim_users u ON u.id=m.user_id JOIN scim_groups g ON g.id=m.group_id
      WHERE u.person=? AND u.org=? AND u.deleted=0 AND u.active=1`).all(person, config.org)) {
      names.add(row.display_name); if (row.external_id) names.add(row.external_id);
    }
    if (config.groups_claim) {
      const claim = this.db.prepare('SELECT groups FROM idp_claim_groups WHERE person=? AND org=?').get(person, config.org);
      for (const name of claim ? JSON.parse(claim.groups) : []) names.add(name);
    }
    return names;
  }

  // Grants or removes the leader role that mappings control. A leader promoted by hand (no grant row) is never demoted
  // here, and a role a mapping granted is removed as soon as no mapped group remains. Each change is an audit row.
  recompute(person, config, via) {
    const names = this.groupNames(person, config);
    const matched = this.db.prepare('SELECT idp_group, role FROM idp_role_mappings WHERE org=? ORDER BY idp_group').all(config.org)
      .filter(row => names.has(row.idp_group));
    const shouldLead = matched.some(row => row.role === 'leader');
    const actor = this.db.prepare("SELECT leader FROM actors WHERE id=? AND kind='person'").get(person);
    if (!actor) return null;
    const granted = Boolean(this.db.prepare("SELECT 1 FROM idp_role_grants WHERE person=? AND role='leader'").get(person));
    const setLeader = leader => {
      this.store.registerPerson(person, { leader });
      this.db.prepare('UPDATE users SET leader=? WHERE id=?').run(leader ? 1 : 0, person);
    };
    if (shouldLead && actor.leader !== 1) {
      setLeader(true);
      this.db.prepare("INSERT OR REPLACE INTO idp_role_grants(person,role,org) VALUES(?, 'leader', ?)").run(person, config.org);
      this.audit('idp role grant', { actor: via === 'oidc' ? 'oidc' : `scim:${config.org}`, org: config.org, person, role: 'leader', groups: matched.map(row => row.idp_group).slice(0, 20) });
      return 'granted leader';
    }
    if (!shouldLead && granted) {
      this.db.prepare("DELETE FROM idp_role_grants WHERE person=? AND role='leader'").run(person);
      if (actor.leader === 1) setLeader(false);
      const detail = { actor: via === 'oidc' ? 'oidc' : `scim:${config.org}`, org: config.org, person, role: 'leader' };
      if (this.leaderless()) detail.warning = 'no enabled leader remains; promote one with person promote';
      this.audit('idp role revoke', detail);
      return 'removed leader';
    }
    return null;
  }

  recomputeMany(people, config) {
    return [...new Set(people)].map(person => this.recompute(person, config, 'scim')).filter(Boolean);
  }

  recomputeOrg(config) {
    const people = this.db.prepare(`SELECT person FROM scim_users WHERE org=? AND deleted=0
      UNION SELECT person FROM idp_claim_groups WHERE org=? UNION SELECT person FROM idp_role_grants WHERE org=?`).all(config.org, config.org, config.org)
      .map(row => row.person);
    return { changed: this.recomputeMany(people, config).length };
  }

  // ---- Single sign-on ----

  // Read-only: which person a verified sign-in subject already belongs to.
  personFor(identity) {
    return this.db.prepare('SELECT person FROM oidc_links WHERE issuer=? AND subject=?').get(identity.issuer, identity.subject)?.person || identity.id;
  }

  // Which person this sign-in is. An existing link wins. Otherwise, for an issuer an organization provisions, the
  // organization's link rule may tie the subject to exactly one live provisioned user, once, and that tie is permanent.
  resolveSignIn(identity) {
    const config = this.db.prepare('SELECT org FROM scim_orgs WHERE issuer=?').get(identity.issuer);
    const org = config ? this.org(config.org) : null;
    const linked = this.db.prepare('SELECT person FROM oidc_links WHERE issuer=? AND subject=?').get(identity.issuer, identity.subject);
    if (linked || !org) return { person: linked?.person || identity.id, org };
    const claims = identity.claims || {};
    let candidates = [];
    if (org.link === 'subject') {
      candidates = this.db.prepare('SELECT person FROM scim_users WHERE org=? AND external_id=? AND deleted=0').all(org.org, identity.subject);
    } else if (org.link === 'entra-oid') {
      if (org.tenant && claims.tid === org.tenant && typeof claims.oid === 'string' && claims.oid) {
        candidates = this.db.prepare('SELECT person FROM scim_users WHERE org=? AND external_id=? AND deleted=0').all(org.org, claims.oid);
      }
    } else if (org.link === 'email') {
      const email = typeof claims.email === 'string' && claims.email.length <= 320 && claims.email_verified === true ? claims.email.toLowerCase() : null;
      const domain = email?.split('@').at(-1);
      if (email && email.split('@').length === 2 && org.email_domains.includes(domain)) {
        candidates = this.db.prepare('SELECT person FROM scim_users WHERE org=? AND deleted=0 AND (user_name_key=? OR email_key=?)').all(org.org, email, email);
      }
    }
    const people = [...new Set(candidates.map(row => row.person))];
    if (people.length > 1) throw new Error('OIDC identity collision');
    if (!people.length) return { person: identity.id, org };
    const [person] = people;
    return this.tx(() => {
      const other = this.db.prepare('SELECT subject FROM oidc_links WHERE issuer=? AND person=?').get(identity.issuer, person);
      if (other && other.subject !== identity.subject) throw new Error('OIDC identity collision');
      this.db.prepare('INSERT INTO oidc_links(issuer,subject,person,via,created) VALUES(?,?,?,?,?)').run(identity.issuer, identity.subject, person, org.link, this.now());
      this.audit('oidc link', { actor: 'oidc', org: org.org, person, via: org.link });
      return { person, org };
    });
  }

  // After a sign-in is accepted: record the groups claim (when the organization reads one) and apply the mappings.
  // A missing or malformed claim counts as no groups, so a role can only be lost by it, never gained.
  signedIn(person, org, claims = {}) {
    if (!org) return;
    this.tx(() => {
      if (org.groups_claim) {
        const raw = claims[org.groups_claim];
        const groups = Array.isArray(raw) && raw.length <= 500 && raw.every(name => typeof name === 'string' && name.length > 0 && name.length <= 256) ? [...new Set(raw)] : [];
        this.db.prepare(`INSERT INTO idp_claim_groups(person,org,groups,at) VALUES(?,?,?,?)
          ON CONFLICT(person) DO UPDATE SET org=excluded.org, groups=excluded.groups, at=excluded.at`).run(person, org.org, JSON.stringify(groups), this.now());
      }
      this.recompute(person, org, 'oidc');
    });
  }
}
