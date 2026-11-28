// Tables for SCIM 2.0 provisioning, identity-provider group to role mappings, and the links between a single
// sign-on subject and a provisioned person. Applied once, by migration 25 in core/migrations.js. Nothing here
// imports another module, so the migration list stays free of import cycles.
//
// None of these tables is part of an item's hash chain. Deprovisioning disables a person; it never deletes an
// actor or an event.
export const SCIM_SCHEMA = `
  CREATE TABLE IF NOT EXISTS scim_orgs(
    org TEXT PRIMARY KEY, issuer TEXT NOT NULL UNIQUE,
    link TEXT NOT NULL CHECK(link IN ('subject','email','entra-oid')),
    tenant TEXT, email_domains TEXT NOT NULL DEFAULT '[]', groups_claim TEXT,
    rate_limit INTEGER NOT NULL DEFAULT 600, created TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS scim_tokens(
    digest TEXT PRIMARY KEY, org TEXT NOT NULL, created TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS scim_users(
    id TEXT PRIMARY KEY, org TEXT NOT NULL, person TEXT NOT NULL,
    user_name TEXT NOT NULL, user_name_key TEXT NOT NULL, email_key TEXT, external_id TEXT,
    active INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, scim_disabled INTEGER NOT NULL DEFAULT 0,
    resource TEXT NOT NULL, version INTEGER NOT NULL, created TEXT NOT NULL, modified TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS scim_users_name ON scim_users(org, user_name_key) WHERE deleted=0;
  CREATE UNIQUE INDEX IF NOT EXISTS scim_users_external ON scim_users(org, external_id) WHERE deleted=0 AND external_id IS NOT NULL;
  CREATE UNIQUE INDEX IF NOT EXISTS scim_users_person ON scim_users(person) WHERE deleted=0;
  CREATE INDEX IF NOT EXISTS scim_users_email ON scim_users(org, email_key) WHERE deleted=0;
  CREATE TABLE IF NOT EXISTS scim_groups(
    id TEXT PRIMARY KEY, org TEXT NOT NULL, display_name TEXT NOT NULL, display_key TEXT NOT NULL,
    external_id TEXT, version INTEGER NOT NULL, created TEXT NOT NULL, modified TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS scim_groups_name ON scim_groups(org, display_key);
  CREATE TABLE IF NOT EXISTS scim_group_members(
    group_id TEXT NOT NULL, user_id TEXT NOT NULL, PRIMARY KEY(group_id, user_id)
  );
  CREATE INDEX IF NOT EXISTS scim_group_members_user ON scim_group_members(user_id);
  CREATE TABLE IF NOT EXISTS oidc_links(
    issuer TEXT NOT NULL, subject TEXT NOT NULL, person TEXT NOT NULL, via TEXT NOT NULL, created TEXT NOT NULL,
    PRIMARY KEY(issuer, subject), UNIQUE(issuer, person)
  );
  CREATE TABLE IF NOT EXISTS idp_role_mappings(
    org TEXT NOT NULL, idp_group TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('leader')), created TEXT NOT NULL,
    PRIMARY KEY(org, idp_group, role)
  );
  CREATE TABLE IF NOT EXISTS idp_role_grants(
    person TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('leader')), org TEXT NOT NULL, PRIMARY KEY(person, role)
  );
  CREATE TABLE IF NOT EXISTS idp_claim_groups(
    person TEXT PRIMARY KEY, org TEXT NOT NULL, groups TEXT NOT NULL, at TEXT NOT NULL
  );`;
