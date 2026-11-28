import test from 'node:test';
import assert from 'node:assert/strict';
import { CORE_GROUP, CORE_USER, ScimClient, browserSignIn, environment, filter, me, request } from './helpers/scim-client.mjs';
import { normalizeUser } from '../app/scim.js';

// Each test here is an attack or a mistake a provisioning endpoint has to refuse. The SCIM error body shape is checked
// once in detail; after that, status and scimType are what matter.

function setup(t, { rateLimit } = {}) {
  const env = environment(t);
  env.provisioning.addOrg({ org: 'fictional-a', issuer: env.issuer, link: 'subject', ...(rateLimit ? { rateLimit } : {}) });
  env.provisioning.addOrg({ org: 'fictional-b', issuer: 'https://idp-b.example.test', link: 'subject' });
  const a = new ScimClient(env.handler, env.provisioning.createToken('fictional-a'));
  const b = new ScimClient(env.handler, env.provisioning.createToken('fictional-b'), { ip: '192.0.2.20' });
  return { ...env, a, b };
}
const newUser = (client, userName, externalId) => client.post('/Users', { schemas: [CORE_USER], userName, externalId, active: true });
const commands = store => (store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='admin_audit'").get()
  ? store.db.prepare('SELECT command FROM admin_audit ORDER BY seq').all().map(row => row.command) : []);

test('SCIM is off until an organization is configured', async t => {
  const env = environment(t);
  const res = await request(env.handler, 'GET', '/scim/v2/Users', { headers: { authorization: 'Bearer scim_x' } });
  assert.equal(res.status, 404);
  assert.deepEqual(res.json.schemas, ['urn:ietf:params:scim:api:messages:2.0:Error']);
});

test('bad tokens: none, malformed, wrong, revoked, and a signed-in leader cookie are all 401 with a SCIM error body', async t => {
  const env = setup(t);
  const user = (await newUser(env.a, 'iris.chen@example.com', '00u1iris')).json;
  const attempts = [
    {}, { authorization: 'Basic dXNlcjpwYXNz' }, { authorization: 'Bearer' }, { authorization: 'Bearer scim_short' },
    { authorization: `Bearer scim_${'A'.repeat(43)}` }, { authorization: `bearer ${env.a.token}` }, { authorization: `Bearer ${env.a.token} extra` },
  ];
  for (const headers of attempts) {
    const res = await request(env.handler, 'GET', `/scim/v2/Users/${user.id}`, { headers, ip: '198.51.100.1' });
    assert.equal(res.status, 401, JSON.stringify(headers));
    assert.deepEqual(res.json, { schemas: ['urn:ietf:params:scim:api:messages:2.0:Error'], status: '401', detail: 'a valid bearer token is required' });
    assert.equal(res.headers['www-authenticate'], 'Bearer realm="scim"');
  }
  // A leader's browser session does nothing here: there is no cookie path into provisioning.
  await env.auth.createUser('fictional-leader', 'fictional-password-123', true);
  const login = await env.auth.login('fictional-leader', 'fictional-password-123');
  const cookie = await request(env.handler, 'DELETE', `/scim/v2/Users/${user.id}`, { headers: { cookie: `__Host-sss=${login.value}`, 'x-csrf-token': login.csrf, origin: 'https://sss.example.test' }, ip: '198.51.100.2' });
  assert.equal(cookie.status, 401);
  // Revoked tokens stop working at once.
  const [row] = env.provisioning.listTokens().filter(entry => entry.org === 'fictional-a');
  env.provisioning.revokeToken(row.id);
  assert.equal((await env.a.get(`/Users/${user.id}`)).status, 401);
  // The token is stored only as its digest.
  const stored = env.store.db.prepare('SELECT digest FROM scim_tokens').all().map(entry => entry.digest);
  assert.ok(stored.every(digest => /^[0-9a-f]{64}$/.test(digest)));
  assert.ok(!JSON.stringify(stored).includes(env.a.token) && !JSON.stringify(stored).includes(env.b.token));
});

test('repeated bad tokens from one address are slowed before any lookup; another address is not affected', async t => {
  const env = setup(t);
  for (let index = 0; index < 20; index += 1) {
    assert.equal((await request(env.handler, 'GET', '/scim/v2/Users', { headers: { authorization: `Bearer scim_${'B'.repeat(43)}` }, ip: '203.0.113.9' })).status, 401);
  }
  const blocked = await request(env.handler, 'GET', '/scim/v2/Users', { headers: { authorization: `Bearer ${env.a.token}` }, ip: '203.0.113.9' });
  assert.equal(blocked.status, 429); assert.equal(blocked.headers['retry-after'], '60');
  assert.equal((await env.a.get('/Users')).status, 200, 'the real client at its own address still works');
  env.clock.now += 60_000;
  assert.equal((await request(env.handler, 'GET', '/scim/v2/Users', { headers: { authorization: `Bearer ${env.a.token}` }, ip: '203.0.113.9' })).status, 200, 'the window expires');
});

test('each organization has its own request rate limit', async t => {
  const env = setup(t, { rateLimit: 10 });
  for (let index = 0; index < 10; index += 1) assert.equal((await env.a.get('/Users')).status, 200);
  const limited = await env.a.get('/Users');
  assert.equal(limited.status, 429); assert.equal(limited.headers['retry-after'], '60');
  assert.equal((await env.b.get('/Users')).status, 200, 'another organization is not slowed');
  env.clock.now += 60_000;
  assert.equal((await env.a.get('/Users')).status, 200);
});

test("another organization's token cannot read, find, change, delete or group another organization's people", async t => {
  const env = setup(t);
  const user = (await newUser(env.a, 'iris.chen@example.com', '00u1iris')).json;
  const groupA = (await env.a.post('/Groups', { schemas: [CORE_GROUP], displayName: 'Fictional A Team' })).json;
  const groupB = (await env.b.post('/Groups', { schemas: [CORE_GROUP], displayName: 'Fictional B Team' })).json;
  assert.equal((await env.b.get(`/Users/${user.id}`)).status, 404);
  assert.equal((await env.b.get(`/Users?${filter('userName', 'iris.chen@example.com')}`)).json.totalResults, 0);
  assert.equal((await env.b.get(`/Users?${filter('id', user.id)}`)).json.totalResults, 0);
  assert.equal((await env.b.get('/Users')).json.totalResults, 0);
  assert.equal((await env.b.put(`/Users/${user.id}`, { schemas: [CORE_USER], userName: 'taken@example.com', externalId: '00u1iris' })).status, 404);
  assert.equal((await env.b.patch(`/Users/${user.id}`, [{ op: 'replace', value: { active: false } }])).status, 404);
  assert.equal((await env.b.delete(`/Users/${user.id}`)).status, 404);
  assert.equal((await env.b.get(`/Groups/${groupA.id}`)).status, 404);
  assert.equal((await env.b.delete(`/Groups/${groupA.id}`)).status, 404);
  const steal = await env.b.patch(`/Groups/${groupB.id}`, [{ op: 'add', path: 'members', value: [{ value: user.id }] }]);
  assert.equal(steal.status, 400); assert.equal(steal.json.scimType, 'invalidValue');
  assert.equal((await env.b.post('/Groups', { schemas: [CORE_GROUP], displayName: 'Fictional B Two', members: [{ value: user.id }] })).status, 400);
  assert.equal((await env.a.get(`/Users/${user.id}`)).json.active, true, 'nothing changed');
  // The same userName may exist in two organizations; they are different people.
  const twin = await newUser(env.b, 'iris.chen@example.com', '00u1iris');
  assert.equal(twin.status, 201);
  assert.notEqual(env.store.db.prepare('SELECT person FROM scim_users WHERE id=?').get(twin.json.id).person, env.store.db.prepare('SELECT person FROM scim_users WHERE id=?').get(user.id).person);
});

test('filter injection and unsupported filters are refused as invalidFilter, and a hostile value is only ever data', async t => {
  const env = setup(t);
  await newUser(env.a, 'iris.chen@example.com', '00u1iris');
  for (const raw of ['userName eq "x" or userName pr', 'userName eq "x" and externalId eq "y"', 'userName sw "i"', 'userName pr', 'userName co "iris"',
    'not (userName eq "x")', 'meta.created gt "2020-01-01"', 'emails[value eq "iris.chen@example.com"]', 'userName eq iris', 'userName eq "x" ) or ( 1 eq 1',
    'userName eq "unterminated', 'password eq "x"', `userName eq "${'a'.repeat(600)}"`, 'userName eq "a\u0000b"', 'groups.value eq "x"']) {
    const res = await env.a.get(`/Users?filter=${encodeURIComponent(raw)}`);
    assert.equal(res.status, 400, raw); assert.equal(res.json.scimType, 'invalidFilter', raw);
  }
  // Group filters are their own list: a user attribute is not a group filter.
  assert.equal((await env.a.get(`/Groups?${filter('userName', 'x')}`)).json.scimType, 'invalidFilter');
  assert.equal((await env.a.get(`/Users?${filter('userName', 'x')}&${filter('userName', 'y')}`)).status, 400, 'two filters');
  for (const value of ["' OR '1'='1", 'iris.chen@example.com" or "1"="1', '%', '_', '*']) {
    const res = await env.a.get(`/Users?${filter('userName', value)}`);
    assert.equal(res.status, 200, value); assert.equal(res.json.totalResults, 0, value);
  }
  assert.equal((await env.a.get(`/Users?${filter('userName', 'iris.chen@example.com')}`)).json.totalResults, 1);
});

test('oversized and malformed pages are cut to 200 or refused; bodies and operation lists are bounded', async t => {
  const env = setup(t);
  const org = env.provisioning.org('fictional-a');
  for (let index = 0; index < 205; index += 1) env.provisioning.createUser(org, normalizeUser({ userName: `fictional${index}@example.com`, externalId: `00u${index}` }));
  const big = await env.a.get('/Users?startIndex=1&count=100000');
  assert.equal(big.status, 200); assert.equal(big.json.itemsPerPage, 200); assert.equal(big.json.Resources.length, 200); assert.equal(big.json.totalResults, 205);
  const rest = await env.a.get('/Users?startIndex=201&count=200');
  assert.equal(rest.json.Resources.length, 5); assert.equal(rest.json.startIndex, 201);
  assert.equal((await env.a.get('/Users')).json.itemsPerPage, 100, 'default page');
  assert.equal((await env.a.get('/Users?count=-5')).json.itemsPerPage, 0);
  assert.equal((await env.a.get('/Users?count=0')).json.totalResults, 205, 'count=0 returns only the total');
  assert.equal((await env.a.get('/Users?startIndex=0&count=1')).json.startIndex, 1);
  assert.equal((await env.a.get('/Users?startIndex=9999999&count=5')).json.Resources.length, 0);
  for (const query of ['count=abc', 'count=1.5', 'startIndex=99999999999', 'count=1&count=2', 'count=1e3']) {
    const res = await env.a.get(`/Users?${query}`);
    assert.equal(res.status, 400, query); assert.equal(res.json.scimType, 'invalidValue', query);
  }
  const user = (await env.a.get('/Users?count=1')).json.Resources[0];
  const huge = await request(env.handler, 'PATCH', `/scim/v2/Users/${user.id}`, { headers: { authorization: `Bearer ${env.a.token}` }, raw: JSON.stringify({ schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'], Operations: [{ op: 'replace', path: 'title', value: 'x'.repeat(300 * 1024) }] }) });
  assert.equal(huge.status, 413);
  const many = await env.a.patch(`/Users/${user.id}`, Array.from({ length: 1001 }, () => ({ op: 'replace', path: 'title', value: 'x' })));
  assert.equal(many.status, 400); assert.equal(many.json.scimType, 'invalidSyntax');
  const wrongType = await request(env.handler, 'POST', '/scim/v2/Users', { headers: { authorization: `Bearer ${env.a.token}`, 'content-type': 'text/plain' }, raw: '{"userName":"a@example.com"}' });
  assert.equal(wrongType.status, 415);
  for (const raw of ['not json', '[]', '"text"', '{"userName":"p@example.com","name":{"__proto__":{"leader":true}}}', '{"__proto__":{"active":false},"userName":"q@example.com"}']) {
    const res = await request(env.handler, 'POST', '/scim/v2/Users', { headers: { authorization: `Bearer ${env.a.token}` }, raw });
    assert.equal(res.status, 400, raw); assert.equal(res.json.scimType, 'invalidSyntax', raw);
  }
});

test('PATCH and PUT cannot change id, meta or group membership on a user', async t => {
  const env = setup(t);
  const user = (await newUser(env.a, 'iris.chen@example.com', '00u1iris')).json;
  const other = (await newUser(env.a, 'noor.haddad@example.com', '00u1noor')).json;
  for (const operations of [
    [{ op: 'replace', path: 'id', value: other.id }], [{ op: 'Replace', path: 'ID', value: 'fictional-id' }], [{ op: 'remove', path: 'id' }],
    [{ op: 'replace', value: { id: other.id } }], [{ op: 'add', path: 'meta', value: { created: '2000-01-01T00:00:00Z' } }],
    [{ op: 'replace', path: 'meta.version', value: 'W/"99"' }], [{ op: 'add', path: 'groups', value: [{ value: 'any' }] }],
    [{ op: 'replace', path: `${CORE_USER}:id`, value: other.id }],
  ]) {
    const res = await env.a.patch(`/Users/${user.id}`, operations);
    assert.equal(res.status, 400, JSON.stringify(operations)); assert.equal(res.json.scimType, 'mutability', JSON.stringify(operations));
  }
  const put = await env.a.put(`/Users/${user.id}`, { schemas: [CORE_USER], id: other.id, userName: 'iris.chen@example.com', externalId: '00u1iris' });
  assert.equal(put.status, 400); assert.equal(put.json.scimType, 'mutability');
  // In subject mode externalId is the sign-in subject: changing it would hand this person to someone else's login.
  const swap = await env.a.patch(`/Users/${user.id}`, [{ op: 'replace', path: 'externalId', value: '00u1attacker' }]);
  assert.equal(swap.status, 400); assert.equal(swap.json.scimType, 'mutability');
  assert.equal((await env.a.patch(`/Users/${user.id}`, [{ op: 'replace', path: 'userName', value: 'NOOR.haddad@example.com' }])).status, 409, 'a taken userName');
  assert.equal((await env.a.patch(`/Users/${user.id}`, [{ op: 'remove', path: 'userName' }])).json.scimType, 'mutability');
  assert.equal((await env.a.patch(`/Users/${user.id}`, [{ op: 'remove', path: 'active' }])).json.scimType, 'mutability');
  assert.equal((await env.a.patch(`/Users/${user.id}`, [{ op: 'remove' }])).json.scimType, 'noTarget');
  assert.equal((await env.a.patch(`/Users/${user.id}`, [{ op: 'replace', path: 'active', value: 'maybe' }])).json.scimType, 'invalidValue');
  assert.equal((await env.a.patch(`/Users/${user.id}`, [{ op: 'move', path: 'title', value: 'x' }])).json.scimType, 'invalidSyntax');
  assert.equal((await env.a.call('PATCH', `/Users/${user.id}`, { Operations: [{ op: 'replace', path: 'title', value: 'x' }] })).json.scimType, 'invalidSyntax', 'the PatchOp schema is required');
  const after = (await env.a.get(`/Users/${user.id}`)).json;
  assert.equal(after.id, user.id); assert.equal(after.externalId, '00u1iris'); assert.equal(after.meta.version, 'W/"1"', 'no refused PATCH changed anything');
});

test('no provisioning request can grant leader or admin: roles, entitlements, extensions and odd paths are refused', async t => {
  const env = setup(t);
  const user = (await newUser(env.a, 'iris.chen@example.com', '00u1iris')).json;
  const person = env.store.db.prepare('SELECT person FROM scim_users WHERE id=?').get(user.id).person;
  for (const operations of [
    [{ op: 'add', path: 'roles', value: [{ value: 'admin', primary: true }] }],
    [{ op: 'replace', value: { roles: [{ value: 'leader' }] } }],
    [{ op: 'add', path: 'entitlements', value: [{ value: 'operator' }] }],
    [{ op: 'add', path: 'roles[value eq "admin"].primary', value: true }],
  ]) {
    const res = await env.a.patch(`/Users/${user.id}`, operations);
    assert.equal(res.status, 400, JSON.stringify(operations)); assert.equal(res.json.scimType, 'mutability', JSON.stringify(operations));
  }
  for (const operations of [
    [{ op: 'add', path: 'urn:fictional:params:scim:schemas:extension:custom:2.0:User:admin', value: true }],
    [{ op: 'replace', value: { 'urn:fictional:params:scim:schemas:extension:custom:2.0:User:leader': true } }],
    [{ op: 'replace', path: 'leader', value: true }], [{ op: 'replace', path: 'isAdmin', value: true }],
    [{ op: 'replace', path: 'name.leader', value: 'true' }], [{ op: 'add', path: 'emails[value eq "x"].leader', value: true }],
  ]) {
    const res = await env.a.patch(`/Users/${user.id}`, operations);
    assert.equal(res.status, 400, JSON.stringify(operations)); assert.equal(res.json.scimType, 'invalidPath', JSON.stringify(operations));
  }
  const post = await env.a.post('/Users', { schemas: [CORE_USER], userName: 'new.person@example.com', externalId: '00u1new', roles: [{ value: 'admin' }] });
  assert.equal(post.status, 400); assert.equal(post.json.scimType, 'mutability');
  // Unknown extensions in a full body are dropped and can carry nothing in.
  const quiet = await env.a.put(`/Users/${user.id}`, { schemas: [CORE_USER], userName: 'iris.chen@example.com', externalId: '00u1iris', leader: true, 'urn:fictional:ext:2.0:User': { admin: true } });
  assert.equal(quiet.status, 200); assert.equal(quiet.json.leader, undefined);
  assert.equal(env.store.actor(person, '').leader, false);
  assert.ok(!commands(env.store).includes('idp role grant'));
  // Nested groups would be a way to reach a mapped group indirectly; members are users only.
  const group = (await env.a.post('/Groups', { schemas: [CORE_GROUP], displayName: 'Fictional Ops' })).json;
  assert.equal((await env.a.patch(`/Groups/${group.id}`, [{ op: 'add', path: 'members', value: [{ value: group.id, type: 'Group' }] }])).status, 400);
  assert.equal((await env.a.patch(`/Groups/${group.id}`, [{ op: 'replace', path: 'id', value: user.id }])).json.scimType, 'mutability');
});

test('mappings: only leader can be mapped, never silently, and the operator role is not a role at all', async t => {
  const env = setup(t);
  for (const role of ['admin', 'operator', 'Administrator', 'owner']) assert.throws(() => env.provisioning.addMapping('fictional-a', 'Fictional Admins', role, { confirmLeader: true }), /operator role is the command line/);
  assert.throws(() => env.provisioning.addMapping('fictional-a', 'Fictional Admins', 'member', { confirmLeader: true }), /role must be one of leader/);
  assert.throws(() => env.provisioning.addMapping('fictional-a', 'Fictional Admins', 'leader'), /--confirm-leader/);
  assert.throws(() => env.provisioning.addMapping('no-such-org', 'Fictional Admins', 'leader', { confirmLeader: true }), /unknown organization/);
  assert.throws(() => env.store.db.prepare("INSERT INTO idp_role_mappings VALUES('fictional-a','x','admin','now')").run(), /CHECK constraint/, 'the table itself refuses any other role');
  assert.deepEqual(env.provisioning.mappings(), []);
  assert.ok(!commands(env.store).includes('idp mapping add'));
});

test("a deprovisioned person's session is refused on the next request, even mid-browsing, and DELETE never deletes history", async t => {
  const env = setup(t);
  const user = (await newUser(env.a, 'iris.chen@example.com', '00u1iris')).json;
  const person = env.store.db.prepare('SELECT person FROM scim_users WHERE id=?').get(user.id).person;
  const one = await browserSignIn(env, '00u1iris');
  assert.equal((await me(env, one.cookie)).id, person);
  const feed = await request(env.handler, 'GET', '/api/items', { headers: { cookie: one.cookie } });
  assert.equal(feed.status, 200);
  assert.equal((await env.a.delete(`/Users/${user.id}`)).status, 204);
  assert.equal((await request(env.handler, 'GET', '/api/items', { headers: { cookie: one.cookie } })).status, 403);
  assert.equal(env.store.db.prepare('SELECT count(*) AS n FROM sessions WHERE person=?').get(person).n, 0);
  assert.equal((await browserSignIn(env, '00u1iris')).status, 400, 'sign-in refused after delete');
  assert.ok(env.store.db.prepare("SELECT 1 FROM actors WHERE id=? AND kind='person'").get(person));
  // Re-creating the same Okta user (same externalId) brings back the same person, enabled, with their history.
  const again = await newUser(env.a, 'iris.chen@example.com', '00u1iris');
  assert.equal(again.status, 201);
  assert.equal(env.store.db.prepare('SELECT person FROM scim_users WHERE id=?').get(again.json.id).person, person);
  assert.ok((await browserSignIn(env, '00u1iris')).cookie);
});

test("provisioning re-enables only what it disabled: a leader's own disable in the app stays", async t => {
  const env = setup(t);
  const user = (await newUser(env.a, 'iris.chen@example.com', '00u1iris')).json;
  const person = env.store.db.prepare('SELECT person FROM scim_users WHERE id=?').get(user.id).person;
  await env.auth.createUser('fictional-leader', 'fictional-password-123', true);
  env.auth.disablePerson(person);
  assert.equal((await env.a.patch(`/Users/${user.id}`, [{ op: 'replace', value: { active: true } }])).status, 200);
  assert.equal(env.auth.isDisabled(person), true, 'the in-app disable is not undone by the provider');
  assert.equal((await env.a.patch(`/Users/${user.id}`, [{ op: 'replace', value: { active: false } }])).status, 200);
  assert.equal((await env.a.patch(`/Users/${user.id}`, [{ op: 'replace', value: { active: true } }])).status, 200);
  assert.equal(env.auth.isDisabled(person), true, 'still the leader\'s decision');
});

test('deprovisioning the last enabled leader still takes effect at once, and the audit says how to recover', async t => {
  const env = setup(t);
  const user = (await newUser(env.a, 'iris.chen@example.com', '00u1iris')).json;
  const person = env.store.db.prepare('SELECT person FROM scim_users WHERE id=?').get(user.id).person;
  env.auth.setLeader(person, true);
  const session = await browserSignIn(env, '00u1iris');
  assert.ok(await me(env, session.cookie));
  assert.equal((await env.a.patch(`/Users/${user.id}`, [{ op: 'replace', value: { active: false } }])).status, 200);
  assert.equal(await me(env, session.cookie), null);
  const last = env.store.db.prepare("SELECT detail FROM admin_audit WHERE command='scim user update' ORDER BY seq DESC LIMIT 1").get();
  assert.match(JSON.parse(last.detail).warning, /no enabled leader remains; promote one with person promote/);
  assert.equal(env.store.actor(person, '').leader, true, 'a hand-promoted leader keeps the flag; only the account is off');
});

test('a password account cannot take a provisioned-looking ID', async t => {
  const env = environment(t);
  await assert.rejects(env.auth.createUser('scim-0123456789abcdef0123456789abcdef', 'fictional-password-123'), /invalid account id/);
  const invite = env.auth.createInvite('member');
  await assert.rejects(env.auth.redeem(invite, 'scim-anything', 'fictional-password-123'), /invalid account id/);
});
