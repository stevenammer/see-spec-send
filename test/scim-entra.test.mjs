import test from 'node:test';
import assert from 'node:assert/strict';
import { CORE_GROUP, CORE_USER, ENTERPRISE, ScimClient, browserSignIn, environment, filter, me } from './helpers/scim-client.mjs';

// The request shapes follow Microsoft's documented Entra provisioning behavior: lookups by userName and by group
// displayName with excludedAttributes=members, capitalized ops ("Replace", "Add", "Remove"), booleans sent as the
// strings "True" and "False", filtered paths such as emails[type eq "work"].value, the enterprise extension by URN
// path, a manager sent as a bare ID, and member removal with a value list instead of a filter.
// This is a scripted client, not a real Entra tenant.

const TENANT = '0f1c2d3e-4a5b-4c6d-8e7f-90a1b2c3d4e5';
const ENTRA = 'https://login.microsoftonline.com/0f1c2d3e-4a5b-4c6d-8e7f-90a1b2c3d4e5/v2.0';

function entraEnvironment(t) {
  const env = environment(t);
  // The fake provider is the issuer here; the organization pins Entra-style tenant and object ID claims on top.
  env.provisioning.addOrg({ org: 'fictional-entra', issuer: env.issuer, link: 'entra-oid', tenant: TENANT, groupsClaim: 'groups' });
  return { ...env, entra: new ScimClient(env.handler, env.provisioning.createToken('fictional-entra')) };
}
const entraUser = (userName, objectId, extra = {}) => ({ schemas: [CORE_USER, ENTERPRISE], externalId: objectId, userName, active: true,
  displayName: userName.split('@')[0], emails: [{ primary: true, type: 'work', value: userName }], name: { formatted: 'Fictional Person', familyName: 'Person', givenName: 'Fictional' },
  [ENTERPRISE]: { department: 'Support', employeeNumber: '1001' }, ...extra });

test('Entra-style sequence: create, update, deactivate with "False", reactivate, group push, member removal by value list, delete', async t => {
  const env = entraEnvironment(t); const { entra } = env;
  assert.equal((await entra.get('/ServiceProviderConfig')).status, 200);

  // Entra checks for a match first.
  assert.equal((await entra.get(`/Users?${filter('userName', 'priya.nair@example.org')}`)).json.totalResults, 0);
  const created = await entra.post('/Users', entraUser('priya.nair@example.org', '11111111-2222-4333-8444-555555555555'));
  assert.equal(created.status, 201, created.text);
  const priya = created.json;
  assert.deepEqual(priya.schemas, [CORE_USER, ENTERPRISE]);
  assert.equal(priya[ENTERPRISE].department, 'Support');
  const manager = (await entra.post('/Users', entraUser('tomas.berg@example.org', '66666666-7777-4888-9999-000000000000'))).json;
  const person = env.store.db.prepare('SELECT person FROM scim_users WHERE id=?').get(priya.id).person;
  assert.match(person, /^scim-[0-9a-f]{32}$/);

  // Attribute updates the way Entra batches them.
  const updated = await entra.patch(`/Users/${priya.id}`, [
    { op: 'Replace', path: 'displayName', value: 'Priya N.' },
    { op: 'Replace', path: 'emails[type eq "work"].value', value: 'priya.nair2@example.org' },
    { op: 'Add', path: 'phoneNumbers[type eq "work"].value', value: '+1 555 0100' },
    { op: 'Replace', path: 'name.givenName', value: 'Priya' },
    { op: 'Add', path: `${ENTERPRISE}:department`, value: 'Operations' },
    { op: 'Add', path: `${ENTERPRISE}:manager`, value: manager.id },
    { op: 'Replace', path: 'title', value: 'Team Lead' },
  ]);
  assert.equal(updated.status, 200, updated.text);
  const u = updated.json;
  assert.equal(u.displayName, 'Priya N.'); assert.equal(u.title, 'Team Lead'); assert.equal(u.name.givenName, 'Priya'); assert.equal(u.name.familyName, 'Person');
  assert.deepEqual(u.emails, [{ primary: true, type: 'work', value: 'priya.nair2@example.org' }]);
  assert.deepEqual(u.phoneNumbers, [{ type: 'work', value: '+1 555 0100' }]);
  assert.deepEqual(u[ENTERPRISE], { department: 'Operations', employeeNumber: '1001', manager: { value: manager.id } });
  assert.equal(u.userName, 'priya.nair@example.org');

  // Sign-in: Entra's `sub` is pairwise and unknown to SCIM; the object ID (`oid`) inside the pinned tenant ties it.
  const claims = { tid: TENANT, oid: '11111111-2222-4333-8444-555555555555' };
  const signIn = await browserSignIn(env, 'pairwise-sub-priya', claims);
  assert.equal((await me(env, signIn.cookie)).id, person);
  assert.equal(env.store.db.prepare('SELECT via FROM oidc_links WHERE person=?').get(person).via, 'entra-oid');

  // Deactivate with the string "False" Entra has been known to send.
  const off = await entra.patch(`/Users/${priya.id}`, [{ op: 'Replace', path: 'active', value: 'False' }]);
  assert.equal(off.status, 200, off.text); assert.equal(off.json.active, false);
  assert.equal(await me(env, signIn.cookie), null, 'the session is refused on the next request');
  assert.equal((await browserSignIn(env, 'pairwise-sub-priya', claims)).status, 400);
  const on = await entra.patch(`/Users/${priya.id}`, [{ op: 'Replace', path: 'active', value: 'True' }]);
  assert.equal(on.json.active, true);

  // Groups: lookup without members, create with the object ID as externalId, then add and remove.
  assert.equal((await entra.get(`/Groups?excludedAttributes=members&${filter('displayName', 'Fictional Support Leads')}`)).json.totalResults, 0);
  const group = await entra.post('/Groups', { schemas: [CORE_GROUP], displayName: 'Fictional Support Leads', externalId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', members: [] });
  assert.equal(group.status, 201, group.text);
  env.provisioning.addMapping('fictional-entra', 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', 'leader', { confirmLeader: true });
  assert.equal((await entra.patch(`/Groups/${group.json.id}`, [{ op: 'Add', path: 'members', value: [{ value: priya.id }, { value: manager.id }] }])).status, 204);
  assert.equal(env.store.actor(person, '').leader, true, 'a mapping on the group object ID grants leader');
  const listed = await entra.get(`/Groups?excludedAttributes=members&${filter('displayName', 'fictional support leads')}`);
  assert.equal(listed.json.totalResults, 1); assert.equal(listed.json.Resources[0].members, undefined, 'excludedAttributes=members is honored');
  assert.equal((await entra.get(`/Groups/${group.json.id}?excludedAttributes=members`)).json.members, undefined);
  assert.equal((await entra.get(`/Groups/${group.json.id}`)).json.members.length, 2);

  assert.equal((await entra.patch(`/Groups/${group.json.id}`, [{ op: 'Remove', path: 'members', value: [{ value: priya.id }] }])).status, 204);
  assert.equal(env.store.actor(person, '').leader, false);
  assert.deepEqual((await entra.get(`/Groups/${group.json.id}`)).json.members.map(member => member.value), [manager.id]);

  // Hard delete: the resource is gone, the person stays disabled with their history, and the profile is cleared.
  const item = env.store.append('fictional-item', { type: 'posted', actor: person, rules: 3, original: 'A fictional handoff gap Priya saw.', at: new Date(env.clock.now).toISOString() }, { idem: 'fictional-1' });
  assert.ok(item);
  assert.equal((await entra.delete(`/Users/${priya.id}`)).status, 204);
  assert.equal((await entra.get(`/Users/${priya.id}`)).status, 404);
  assert.equal((await entra.get(`/Users?${filter('userName', 'priya.nair@example.org')}`)).json.totalResults, 0);
  assert.equal(env.auth.isDisabled(person), true);
  assert.equal(env.store.db.prepare("SELECT count(*) AS n FROM events WHERE item='fictional-item' AND actor=?").get(person).n, 1, 'history is untouched');
  assert.deepEqual(env.store.verifyAll().filter(row => !row.ok), []);
  const row = env.store.db.prepare('SELECT user_name, resource, deleted FROM scim_users WHERE id=?').get(priya.id);
  assert.deepEqual({ ...row }, { user_name: '', resource: '{}', deleted: 1 });
  assert.equal((await entra.delete(`/Users/${priya.id}`)).status, 404, 'a second delete is a 404');
});

test('Entra groups claim maps roles at sign-in, and losing the group removes the role at the next sign-in', async t => {
  const env = entraEnvironment(t); const { entra } = env;
  const user = (await entra.post('/Users', entraUser('ana.silva@example.org', '22222222-3333-4444-8555-666666666666'))).json;
  const person = env.store.db.prepare('SELECT person FROM scim_users WHERE id=?').get(user.id).person;
  env.provisioning.addMapping('fictional-entra', 'cccccccc-dddd-4eee-8fff-000000000000', 'leader', { confirmLeader: true });
  const base = { tid: TENANT, oid: '22222222-3333-4444-8555-666666666666' };
  await browserSignIn(env, 'pairwise-ana', { ...base, groups: ['cccccccc-dddd-4eee-8fff-000000000000'] });
  assert.equal(env.store.actor(person, '').leader, true);
  await browserSignIn(env, 'pairwise-ana', { ...base, groups: [] });
  assert.equal(env.store.actor(person, '').leader, false, 'removed at the next sign-in');
  await browserSignIn(env, 'pairwise-ana', { ...base, groups: ['cccccccc-dddd-4eee-8fff-000000000000'] });
  assert.equal(env.store.actor(person, '').leader, true);
  // Entra's group overage replaces the claim with a pointer; that counts as no groups, so the role can only be lost.
  await browserSignIn(env, 'pairwise-ana', { ...base, _claim_names: { groups: 'src1' } });
  assert.equal(env.store.actor(person, '').leader, false);
});

test('an Entra object ID from another tenant never links, and the tie needs the tenant pinned at setup', async t => {
  const env = entraEnvironment(t); const { entra } = env;
  const user = (await entra.post('/Users', entraUser('kai.moreau@example.org', '33333333-4444-4555-8666-777777777777'))).json;
  const person = env.store.db.prepare('SELECT person FROM scim_users WHERE id=?').get(user.id).person;
  const wrong = await browserSignIn(env, 'pairwise-kai', { tid: 'ffffffff-ffff-4fff-8fff-ffffffffffff', oid: '33333333-4444-4555-8666-777777777777' });
  assert.equal(wrong.status, 400, 'not provisioned and no auto-provisioning: refused');
  assert.equal(env.store.db.prepare('SELECT count(*) AS n FROM oidc_links WHERE person=?').get(person).n, 0);
  assert.throws(() => env.provisioning.addOrg({ org: 'no-tenant', issuer: ENTRA, link: 'entra-oid' }), /needs --tenant/);
});
