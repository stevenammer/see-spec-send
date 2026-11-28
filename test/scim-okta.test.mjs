import test from 'node:test';
import assert from 'node:assert/strict';
import { CORE_GROUP, CORE_USER, ScimClient, browserSignIn, environment, filter, me } from './helpers/scim-client.mjs';

// The request shapes follow Okta's published SCIM 2.0 provisioning reference: a userName lookup before create,
// externalId set to Okta's user ID (which is also the OIDC `sub`), PUT for profile pushes, a no-path PATCH for
// active=false and active=true, and Group Push with add, rename and `members[value eq ...]` removal.
// This is a scripted client, not a real Okta tenant.

const audit = store => store.db.prepare('SELECT command, detail FROM admin_audit ORDER BY seq').all().map(row => ({ command: row.command, detail: JSON.parse(row.detail) }));

test('Okta-style sequence: create, update, deactivate, reactivate, group push, member removal, and sign-in on the same person', async t => {
  const env = environment(t);
  env.provisioning.addOrg({ org: 'fictional-okta', issuer: env.issuer, link: 'subject' });
  const okta = new ScimClient(env.handler, env.provisioning.createToken('fictional-okta'));

  // Discovery, as Okta's "Test API credentials" button does.
  const config = await okta.get('/ServiceProviderConfig');
  assert.equal(config.status, 200);
  assert.equal(config.headers['content-type'], 'application/scim+json; charset=utf-8');
  assert.equal(config.json.patch.supported, true); assert.equal(config.json.bulk.supported, false); assert.equal(config.json.filter.maxResults, 200);
  assert.equal(config.json.authenticationSchemes[0].type, 'oauthbearertoken');
  const types = await okta.get('/ResourceTypes');
  assert.deepEqual(types.json.Resources.map(type => type.id), ['User', 'Group']);
  const schemas = await okta.get('/Schemas');
  assert.equal(schemas.json.totalResults, 3);
  assert.equal((await okta.get(`/Schemas/${CORE_USER}`)).json.attributes.find(entry => entry.name === 'userName').required, true);

  // 1. Does the user exist? Okta asks by userName first.
  const lookup = await okta.get(`/Users?${filter('userName', 'lena.ortiz@example.com')}&startIndex=1&count=100`);
  assert.equal(lookup.status, 200);
  assert.deepEqual({ ...lookup.json, Resources: lookup.json.Resources.length }, { schemas: ['urn:ietf:params:scim:api:messages:2.0:ListResponse'], totalResults: 0, startIndex: 1, itemsPerPage: 0, Resources: 0 });

  // 2. Create. Okta sends its own user ID as externalId, an empty groups list, and (with password push on) a password.
  const created = await okta.post('/Users', { schemas: [CORE_USER], userName: 'lena.ortiz@example.com',
    name: { givenName: 'Lena', familyName: 'Ortiz' }, emails: [{ primary: true, value: 'lena.ortiz@example.com', type: 'work' }],
    displayName: 'Lena Ortiz', locale: 'en-US', externalId: '00u1fictionalLena', groups: [], password: 'never-stored-Fictional-1', active: true });
  assert.equal(created.status, 201, created.text);
  const user = created.json;
  assert.match(user.id, /^[0-9a-f-]{36}$/);
  assert.equal(created.headers.location, `https://sss.example.test/scim/v2/Users/${user.id}`);
  assert.equal(user.meta.location, created.headers.location);
  assert.equal(user.active, true); assert.equal(user.externalId, '00u1fictionalLena'); assert.deepEqual(user.groups, []);
  assert.equal(user.password, undefined, 'a password is never stored or echoed');
  assert.doesNotMatch(env.store.db.prepare('SELECT resource FROM scim_users').get().resource, /never-stored/);
  const person = env.store.db.prepare('SELECT person FROM scim_users WHERE id=?').get(user.id).person;
  assert.match(person, /^oidc-[0-9a-f]{32}$/, 'in subject mode the person is the same opaque ID a direct sign-in would make');
  assert.equal(env.store.actor(person, '').leader, false);

  // Duplicate create is a SCIM uniqueness conflict, case-insensitively on userName.
  const duplicate = await okta.post('/Users', { schemas: [CORE_USER], userName: 'LENA.ORTIZ@example.com', externalId: '00u1other' });
  assert.equal(duplicate.status, 409); assert.equal(duplicate.json.scimType, 'uniqueness');

  // 3. Read back, and find by externalId.
  assert.equal((await okta.get(`/Users/${user.id}`)).json.userName, 'lena.ortiz@example.com');
  assert.equal((await okta.get(`/Users?${filter('externalId', '00u1fictionalLena')}`)).json.totalResults, 1);
  assert.equal((await okta.get(`/Users?${filter('userName', 'Lena.Ortiz@Example.com')}`)).json.totalResults, 1, 'userName is not case-exact');

  // The person signs in through OIDC with the same subject and lands on the provisioned person.
  const first = await browserSignIn(env, '00u1fictionalLena');
  assert.equal(first.status, 302); assert.ok(first.cookie);
  assert.equal((await me(env, first.cookie)).id, person);

  // 4. Profile push: Okta PUTs the whole user, id included.
  const put = await okta.put(`/Users/${user.id}`, { ...user, title: 'Floor Lead', name: { givenName: 'Lena', familyName: 'Ortiz-Vale' } });
  assert.equal(put.status, 200, put.text);
  assert.equal(put.json.title, 'Floor Lead'); assert.equal(put.json.name.familyName, 'Ortiz-Vale'); assert.equal(put.json.meta.version, 'W/"2"');

  // 5. Deactivate: Okta's no-path replace. The session is gone on the very next request.
  const off = await okta.patch(`/Users/${user.id}`, [{ op: 'replace', value: { active: false } }]);
  assert.equal(off.status, 200, off.text); assert.equal(off.json.active, false);
  assert.equal(await me(env, first.cookie), null, 'deprovisioning ends the session immediately');
  assert.equal((await browserSignIn(env, '00u1fictionalLena')).status, 400, 'and sign-in is refused while inactive');
  assert.ok(env.store.db.prepare('SELECT 1 FROM actors WHERE id=?').get(person), 'the person is never deleted');

  // 6. Reactivate.
  const on = await okta.patch(`/Users/${user.id}`, [{ op: 'replace', value: { active: true } }]);
  assert.equal(on.status, 200); assert.equal(on.json.active, true);
  const second = await browserSignIn(env, '00u1fictionalLena');
  assert.equal((await me(env, second.cookie)).id, person);

  // 7. Group Push with a leader mapping the operator added (with the explicit confirmation).
  env.provisioning.addMapping('fictional-okta', 'Fictional Floor Leads', 'leader', { confirmLeader: true });
  const group = await okta.post('/Groups', { schemas: [CORE_GROUP], displayName: 'Fictional Floor Leads', members: [] });
  assert.equal(group.status, 201, group.text);
  const groupId = group.json.id;
  assert.equal((await okta.patch(`/Groups/${groupId}`, [{ op: 'add', path: 'members', value: [{ value: user.id, display: 'lena.ortiz@example.com' }] }])).status, 204);
  assert.equal(env.store.actor(person, '').leader, true, 'a mapped group grants leader on the SCIM update');
  assert.deepEqual((await okta.get(`/Users/${user.id}`)).json.groups.map(entry => entry.display), ['Fictional Floor Leads']);
  assert.deepEqual((await okta.get(`/Groups/${groupId}`)).json.members.map(entry => entry.value), [user.id]);

  // 8. Rename: Okta repeats the group id inside the value. The new name is not mapped, so the role goes.
  assert.equal((await okta.patch(`/Groups/${groupId}`, [{ op: 'replace', value: { id: groupId, displayName: 'Fictional Floor Leads (old)' } }])).status, 204);
  assert.equal(env.store.actor(person, '').leader, false, 'renaming the group out of the mapping removes the role');
  assert.equal((await okta.patch(`/Groups/${groupId}`, [{ op: 'replace', value: { id: groupId, displayName: 'Fictional Floor Leads' } }])).status, 204);
  assert.equal(env.store.actor(person, '').leader, true);

  // 9. Member removal by filter path.
  assert.equal((await okta.patch(`/Groups/${groupId}`, [{ op: 'remove', path: `members[value eq "${user.id}"]` }])).status, 204);
  assert.equal(env.store.actor(person, '').leader, false, 'removal from the group removes the role at the SCIM update');
  assert.deepEqual((await okta.get(`/Groups/${groupId}`)).json.members, []);

  // 10. Delete the group.
  assert.equal((await okta.delete(`/Groups/${groupId}`)).status, 204);
  assert.equal((await okta.get(`/Groups/${groupId}`)).status, 404);

  // Every change is in the sealed admin audit, attributed to the organization's SCIM client, with no profile data.
  const rows = audit(env.store);
  assert.deepEqual(rows.map(row => row.command), ['scim user create', 'scim user update', 'scim user update', 'scim user update',
    'idp mapping add', 'scim group create', 'idp role grant', 'scim group update', 'idp role revoke', 'scim group update', 'idp role grant',
    'scim group update', 'idp role revoke', 'scim group update', 'scim group delete']);
  assert.ok(rows.filter(row => row.command.startsWith('scim ')).every(row => row.detail.actor === 'scim:fictional-okta'));
  assert.doesNotMatch(JSON.stringify(rows), /lena|ortiz/i, 'audit detail carries IDs, never names or emails');
  assert.equal(env.store.db.prepare("SELECT count(*) AS n FROM admin_audit").get().n, rows.length);
  assert.ok(okta.log.length > 20);
});

test('Okta-style PUT with active=false deprovisions too, and an older PUT-only client can reactivate', async t => {
  const env = environment(t);
  env.provisioning.addOrg({ org: 'fictional-okta', issuer: env.issuer, link: 'subject' });
  const okta = new ScimClient(env.handler, env.provisioning.createToken('fictional-okta'));
  const user = (await okta.post('/Users', { schemas: [CORE_USER], userName: 'omar.reyes@example.com', externalId: '00u1fictionalOmar', active: true })).json;
  const session = await browserSignIn(env, '00u1fictionalOmar');
  assert.ok(await me(env, session.cookie));
  assert.equal((await okta.put(`/Users/${user.id}`, { ...user, active: false })).json.active, false);
  assert.equal(await me(env, session.cookie), null);
  assert.equal((await okta.put(`/Users/${user.id}`, { ...user, active: true })).json.active, true);
  assert.ok((await browserSignIn(env, '00u1fictionalOmar')).cookie);
});
