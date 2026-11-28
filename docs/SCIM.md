# SCIM provisioning and group roles

## Assumptions

These are the choices this build made where the brief or the standards left room. Each one is a place to push back.

1. **One deployment, several organizations.** The app had no organization concept, so SCIM adds one: an organization is a name, one OIDC issuer, a link rule and its own tokens. A token for one organization can't see or change another's users or groups. Two organizations can't share an issuer, so every sign-in belongs to at most one organization.
2. **Linking a SCIM user to a sign-in is never weaker than OIDC already was.** Three rules, chosen per organization:
   - `subject`: the SCIM `externalId` is the OIDC `sub` for that issuer. That's Okta's default (both are the Okta user ID). The person gets the same opaque `oidc-...` ID a direct sign-in would make, so anyone who signed in before provisioning keeps their history. `externalId` can't change afterwards.
   - `entra-oid`: Entra's `sub` is pairwise and SCIM never sees it, so the tie is the `oid` claim, only when `tid` equals the tenant pinned at setup. The Entra app must map `objectId` to `externalId` (the default maps `mailNickname`).
   - `email`: a verified email (`email_verified` exactly `true`) in a domain the operator listed. That's for providers that send one. Entra usually doesn't, so this rule won't link Entra sign-ins, and that's on purpose.
   A tie is made once, is audited (`oidc link`) and is permanent: one subject per person per issuer. A second subject showing the same email is refused.
3. **The operator role is the command line.** Nothing over HTTP, no token claim and no mapping can grant it. The only role a mapping can grant is `leader`. Adding a leader mapping needs `--confirm-leader`, because leaders open the admin page.
4. **Roles managed by mappings.** A grant from a mapping is recorded. When no mapped group is left, it's removed at the next SCIM update or sign-in. A leader promoted by hand is never demoted by a mapping.
5. **Deprovisioning wins over the last-leader guard.** `active=false` or DELETE disables the person and deletes their sessions at once, even when they're the last enabled leader. A removed employee shouldn't keep access because nobody else holds the role. The audit row says `no enabled leader remains; promote one with person promote`. The admin page and `person disable` keep their own guard unchanged.
6. **Provisioning only re-enables what it disabled.** If a leader disabled someone in the app, `active=true` from the provider doesn't undo it.
7. **DELETE keeps history and drops the profile.** The actor and all their events stay. The SCIM resource is marked deleted, its userName, emails and other profile fields are cleared, and the person leaves every provisioned group. Re-creating the same Okta user (same `externalId`) brings back the same person.
8. **What isn't supported:** bulk, sort, ETags, `/Me`, nested groups, roles and entitlements, and filters other than `userName eq`, `externalId eq`, `id eq` (users) and `displayName eq`, `externalId eq`, `id eq` (groups). Unknown attributes in a full POST or PUT are dropped. An unknown path in a PATCH is `invalidPath`. Passwords are never stored.
9. **Rate limits are in memory.** Each organization has a fixed one-minute window (default 600 requests, set with `--rate-limit`), and one address gets 20 failed tokens a minute. They reset when the server restarts and aren't shared between processes.
10. **SCIM groups aren't app groups.** They feed role mappings only. They don't change read scopes (`group create` and friends stay as they are).

## Tested against what

Scripted clients only, with no network: `test/scim-okta.test.mjs` and `test/scim-entra.test.mjs` replay request sequences shaped after Okta's and Microsoft's published SCIM documentation. `test/redteam-scim-refusals.test.mjs` and `test/scim-identity.test.mjs` cover refusals, linking, the CLI and the schema upgrade. **None of it has run against a real Okta or Entra tenant.** Expect to adjust attribute mappings in a test tenant first.

## Setup

```sh
node cli.js scim org add --org acme --issuer https://acme.okta.com --link subject
node cli.js scim token create --org acme            # printed once; only its SHA-256 digest is stored
node cli.js scim map add --org acme --group "Floor Leads" --role leader --confirm-leader
```

Other commands: `scim org list`, `scim token list`, `scim token revoke --id PREFIX`, `scim map list [--org]` and `scim map remove --org --group --role`. Options for `org add`: `--tenant ID` (needed for `entra-oid`), `--email-domain D` (repeatable, needed for `email`), `--groups-claim NAME` (read that ID-token claim for mappings too) and `--rate-limit N`.

The SCIM base URL is `https://YOUR-HOST/scim/v2`. Every state-changing command is a row in the sealed admin audit, and so is every SCIM change: `scim user create|update|delete`, `scim group create|update|delete`, `idp mapping add|remove`, `idp role grant|revoke` and `oidc link`. The details carry IDs and counts, never names or emails.

A mapping matches a group's `displayName`, its `externalId` (Entra's group object ID), or a value in the configured groups claim. Matching is exact and case-sensitive. Entra's group overage (no `groups` claim, only `_claim_names`) counts as no groups, so it can only remove a role.

Keep `autoProvision` off in `oidc.json` when SCIM is the source of truth, so only provisioned people can sign in.
