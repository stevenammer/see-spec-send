import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../core/store.js';
import { SCHEMA_VERSION } from '../core/migrations.js';
import { verifyAudit } from '../core/audit.js';
import { main as cli } from '../cli.js';
import { CORE_USER, ScimClient, browserSignIn, environment, me } from './helpers/scim-client.mjs';

const personOf = (env, id) => env.store.db.prepare('SELECT person FROM scim_users WHERE id=?').get(id).person;

test('email link mode ties a sign-in only by a verified email in a domain the operator named, once, to one subject', async t => {
  const env = environment(t);
  env.provisioning.addOrg({ org: 'fictional-mail', issuer: env.issuer, link: 'email', emailDomains: ['example.org'] });
  const client = new ScimClient(env.handler, env.provisioning.createToken('fictional-mail'));
  const user = (await client.post('/Users', { schemas: [CORE_USER], userName: 'rosa.vidal@example.org', emails: [{ value: 'rosa.vidal@example.org', primary: true }] })).json;
  const person = personOf(env, user.id);
  // Unverified, missing or out-of-domain email does not tie anything. With no auto-provisioning, sign-in is refused.
  assert.equal((await browserSignIn(env, 'sub-rosa', { email: 'rosa.vidal@example.org', email_verified: false })).status, 400);
  assert.equal((await browserSignIn(env, 'sub-rosa', { email: 'rosa.vidal@example.org' })).status, 400);
  assert.equal((await browserSignIn(env, 'sub-rosa', { email: 'rosa.vidal@example.org', email_verified: 'true' })).status, 400, 'a string is not true');
  assert.equal((await browserSignIn(env, 'sub-rosa', {})).status, 400);
  env.provisioning.db.prepare("UPDATE scim_orgs SET email_domains='[\"example.net\"]'").run();
  assert.equal((await browserSignIn(env, 'sub-rosa', { email: 'rosa.vidal@example.org', email_verified: true })).status, 400, 'domain not listed');
  env.provisioning.db.prepare("UPDATE scim_orgs SET email_domains='[\"example.org\"]'").run();
  assert.equal(env.store.db.prepare('SELECT count(*) AS n FROM oidc_links').get().n, 0);
  // Verified, listed domain, matched case-insensitively: tied, and the tie is audited.
  const ok = await browserSignIn(env, 'sub-rosa', { email: 'Rosa.Vidal@example.org', email_verified: true });
  assert.equal((await me(env, ok.cookie)).id, person);
  assert.ok(env.store.db.prepare("SELECT 1 FROM admin_audit WHERE command='oidc link'").get());
  // A different subject presenting the same verified email later cannot take the person over.
  assert.equal((await browserSignIn(env, 'sub-impostor', { email: 'rosa.vidal@example.org', email_verified: true })).status, 400);
  // The tie is by subject from now on; the email claim is no longer needed.
  assert.equal((await me(env, (await browserSignIn(env, 'sub-rosa', {})).cookie)).id, person);
  assert.throws(() => env.provisioning.addOrg({ org: 'no-domain', issuer: 'https://other.example.test', link: 'email' }), /--email-domain/);
});

test('mapping removal takes the role away now, a hand-promoted leader is never demoted by a mapping, and step-up still works', async t => {
  const env = environment(t);
  env.provisioning.addOrg({ org: 'fictional-okta', issuer: env.issuer, link: 'subject', groupsClaim: 'groups' });
  const client = new ScimClient(env.handler, env.provisioning.createToken('fictional-okta'));
  const mapped = (await client.post('/Users', { schemas: [CORE_USER], userName: 'jun.park@example.com', externalId: '00u1jun' })).json;
  const manual = (await client.post('/Users', { schemas: [CORE_USER], userName: 'ada.kim@example.com', externalId: '00u1ada' })).json;
  env.auth.setLeader(personOf(env, manual.id), true);
  const group = (await client.post('/Groups', { schemas: ['urn:ietf:params:scim:schemas:core:2.0:Group'], displayName: 'Fictional Leads', members: [{ value: mapped.id }, { value: manual.id }] })).json;
  assert.ok(group.id);
  assert.equal(env.store.actor(personOf(env, mapped.id), '').leader, false, 'no mapping yet');
  const added = env.provisioning.addMapping('fictional-okta', 'Fictional Leads', 'leader', { confirmLeader: true });
  assert.equal(added.changed, 1, 'only the person who was not already a leader changed');
  assert.equal(env.store.actor(personOf(env, mapped.id), '').leader, true);
  const removed = env.provisioning.removeMapping('fictional-okta', 'Fictional Leads', 'leader');
  assert.equal(removed.changed, 1);
  assert.equal(env.store.actor(personOf(env, mapped.id), '').leader, false);
  assert.equal(env.store.actor(personOf(env, manual.id), '').leader, true, 'the hand promotion stands');
  // The claim path counts too, and a provisioned person's step-up matches their provisioned ID.
  env.provisioning.addMapping('fictional-okta', 'claim-leads', 'leader', { confirmLeader: true });
  const signIn = await browserSignIn(env, '00u1jun', { groups: ['claim-leads'] });
  assert.equal(env.store.actor(personOf(env, mapped.id), '').leader, true);
  const sessionValue = signIn.cookie.split('=')[1];
  const url = new URL(env.auth.beginOidcStepup(sessionValue, 'binder-2', null));
  env.clock.now += 2000;
  const code = env.provider.issue({ codeChallenge: url.searchParams.get('code_challenge'), nonce: url.searchParams.get('nonce'), subject: '00u1jun', authTime: Math.floor(env.clock.now / 1000) });
  await env.auth.completeOidcStepup(sessionValue, { state: url.searchParams.get('state'), code, binder: 'binder-2' });
  assert.equal(env.auth.useStepup(sessionValue), true);
  assert.equal(verifyAudit(env.store.db).ok, true, 'the audit chain verifies after all of it');
});

test('CLI: org, token printed once and stored only as a digest, mappings need --confirm-leader, and every change is audited', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'sss-scim-cli-')); const file = join(dir, 'sss.db');
  new Store(file).close();
  const env = { SSS_DB: file };
  const out = []; const write = line => out.push(String(line));
  await cli(['scim', 'org', 'add', '--org', 'fictional-co', '--issuer', 'https://idp.example.test/', '--link', 'subject'], env, write);
  assert.match(out.at(-1), /issuer https:\/\/idp\.example\.test, link by subject/);
  await assert.rejects(cli(['scim', 'org', 'add', '--org', 'fictional-co', '--issuer', 'https://other.example.test', '--link', 'subject'], env, write), /already configured/);
  await assert.rejects(cli(['scim', 'org', 'add', '--org', 'Bad Name', '--issuer', 'https://x.example.test', '--link', 'subject'], env, write), /organization name/);
  await assert.rejects(cli(['scim', 'org', 'add', '--org', 'plain', '--issuer', 'http://idp.example.test', '--link', 'subject'], env, write), /https/);
  await cli(['scim', 'token', 'create', '--org', 'fictional-co'], env, write);
  const token = out.at(-2);
  assert.match(token, /^scim_[A-Za-z0-9_-]{43}$/); assert.match(out.at(-1), /Shown once/);
  await assert.rejects(cli(['scim', 'map', 'add', '--org', 'fictional-co', '--group', 'Fictional Leads', '--role', 'leader'], env, write), /--confirm-leader/);
  await assert.rejects(cli(['scim', 'map', 'add', '--org', 'fictional-co', '--group', 'Fictional Leads', '--role', 'admin', '--confirm-leader'], env, write), /operator role/);
  await cli(['scim', 'map', 'add', '--org', 'fictional-co', '--group', 'Fictional Leads', '--role', 'leader', '--confirm-leader'], env, write);
  assert.match(out.at(-1), /opens the admin page/);
  await cli(['scim', 'token', 'list'], env, write);
  const listed = JSON.parse(out.at(-1));
  assert.equal(listed.status, 'active'); assert.equal(listed.org, 'fictional-co');
  await cli(['scim', 'token', 'revoke', '--id', listed.id], env, write);
  await cli(['scim', 'map', 'remove', '--org', 'fictional-co', '--group', 'Fictional Leads', '--role', 'leader'], env, write);
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const rows = db.prepare('SELECT command, outcome, detail FROM admin_audit ORDER BY seq').all();
    const text = JSON.stringify(rows);
    assert.ok(!text.includes(token), 'the token never reaches the audit');
    assert.ok(!JSON.stringify(db.prepare('SELECT * FROM scim_tokens').all()).includes(token), 'only the digest is stored');
    const ok = rows.filter(row => row.outcome === 'ok').map(row => row.command);
    for (const command of ['scim org add', 'scim token create', 'idp mapping add', 'scim map add', 'scim token revoke', 'idp mapping remove', 'scim map remove']) assert.ok(ok.includes(command), command);
    assert.ok(rows.some(row => row.command === 'scim map add' && row.outcome !== 'ok'), 'refused attempts are audited as refused');
    assert.equal(JSON.parse(rows.find(row => row.command === 'scim map add' && row.outcome === 'ok').detail)['--group'], 'Fictional Leads');
    assert.equal(verifyAudit(db).ok, true);
  } finally { db.close(); }
});

test('schema 24 upgrades to 25 with the SCIM tables, keeps people and sessions, and leaves a pre-migration backup', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sss-scim-upgrade-')); const file = join(dir, 'sss.db');
  const old = new Store(file);
  old.registerPerson('fictional-person', { leader: true });
  old.db.prepare("INSERT INTO sessions(digest,person,csrf,created,seen,expires) VALUES('d','fictional-person','c',1,1,2)").run();
  // Put the file back exactly at schema 24: the new tables did not exist then.
  for (const table of ['scim_orgs', 'scim_tokens', 'scim_users', 'scim_groups', 'scim_group_members', 'oidc_links', 'idp_role_mappings', 'idp_role_grants', 'idp_claim_groups']) old.db.exec(`DROP TABLE ${table}`);
  old.db.exec('PRAGMA user_version=24');
  old.close();
  assert.ok(SCHEMA_VERSION >= 25);
  const upgraded = new Store(file);
  try {
    assert.equal(Number(upgraded.db.prepare('PRAGMA user_version').get().user_version), SCHEMA_VERSION);
    const tables = upgraded.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND (name LIKE 'scim_%' OR name LIKE 'idp_%' OR name='oidc_links') ORDER BY name").all().map(row => row.name);
    assert.deepEqual(tables, ['idp_claim_groups', 'idp_role_grants', 'idp_role_mappings', 'oidc_links', 'scim_group_members', 'scim_groups', 'scim_orgs', 'scim_tokens', 'scim_users']);
    assert.equal(upgraded.actor('fictional-person', '').leader, true);
    assert.equal(upgraded.db.prepare('SELECT count(*) AS n FROM sessions').get().n, 1);
  } finally { upgraded.close(); }
  const backups = readdirSync(dir).filter(name => name.endsWith(`.pre-v${SCHEMA_VERSION}.bak`));
  assert.equal(backups.length, 1);
  const copy = new DatabaseSync(join(dir, backups[0]), { readOnly: true });
  try { assert.equal(Number(copy.prepare('PRAGMA user_version').get().user_version), 24); } finally { copy.close(); }
  assert.ok(existsSync(file));
  // Reopening a current database does no schema work.
  new Store(file).close();
});
