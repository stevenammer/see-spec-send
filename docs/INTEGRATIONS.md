# Integrations

Integrations can report a problem and receive a small event receipt. They cannot approve, name a steward, vote, say a try helps, or edit an existing item.

## Microsoft Teams

There are two Teams pieces. Both hand activities to the same channel contract in `channels/adapter.js`, so the rules are the same either way: a message action creates a preview receipt, a separate confirmation creates a canonical SEE through the same Store path as the native forum, mention replies become anchored contributions, adaptive-card actions go through Store authority and exact packet checks, and channel receipts keep the captured text, source ID/version/hash, audience and later source changes without rewriting frozen content.

### The Bot Framework connector (`channels/teams-bot.js`)

A real Bot Framework messaging endpoint at `POST /api/channels/teams/messages`, turned on with `serve --teams-config FILE`. Setup, Azure registration and the app package are in [TEAMS_SETUP.md](TEAMS_SETUP.md).

**Status: built and tested against fakes, not yet against a real Microsoft tenant.** `test/channel-teams-bot.test.mjs` runs an in-process fake of the Bot Framework OpenID metadata and keys, the Microsoft identity token endpoint and the Bot Connector, with locally generated RSA keys. No test touches the network.

Inbound, every activity must carry a Bot Framework JWT, checked the way Microsoft documents for bots:

- `Authorization: Bearer`, a well-formed JWT, `alg` RS256 (and advertised by the metadata), a `kid`, and no embedded-key headers (`jku`, `x5u`, `jwk`, `crit`).
- Keys from `https://login.botframework.com/v1/.well-known/openidconfiguration` and its `jwks_uri` (issuer must be `https://api.botframework.com`), fetched at startup, refreshed at least once a day, and refetched for an unknown `kid` at most once a minute. RSA keys under 2048 bits are ignored.
- Issuer `https://api.botframework.com`, audience equal to the bot's app ID, `exp` and `nbf` within a configurable skew (default and maximum 300 seconds).
- The token's `serviceurl` claim (or `serviceUrl`; if both are present they must agree) must equal the activity's `serviceUrl`.
- The signing key's `endorsements` must include the activity's `channelId`, and `channelId` must be `msteams`. Failures here answer 403, as Microsoft asks; token failures answer 401.
- The `serviceUrl` must be HTTPS on the configured host allowlist (default `smba.trafficmanager.net`).

After the token, the connector pins one tenant (`channelData.tenant.id` and `conversation.tenantId` must equal the configured tenant), accepts only team channel conversations, identifies the person by `from.aadObjectId`, asks the Bot Connector for the sender's team membership and refuses anyone whose `userRole` is not `user` (guests, anonymous) or whose tenant or object ID differs, and only then calls the adapter, which refuses unmapped people and disabled or revoked teams. Duplicate deliveries are recognized by activity ID.

Outbound, replies and membership lookups use the Bot Connector REST API with a client-credentials token from `https://login.microsoftonline.com/{tenantId}/oauth2/v2.0/token` (scope `https://api.botframework.com/.default`), cached until five minutes before it expires. They go only to the `serviceUrl` captured when an activity was validated (changing the object afterwards changes nothing), through the same pinned, HTTPS-only, private-address-refusing dialer as providers (`provider/safe-http.js`). Replies are plain text.

Config is a protected file in the style of `sss.providers.json` and `oidc.json`: owner-only, unknown fields refused, and the client secret is named by `appSecretEnv` and read from the environment. A field that looks like an inline secret is refused. `node cli.js teams manifest --config FILE --out DIR` writes `manifest.json` and two placeholder icons, ready to zip and upload.

What it does not do, and why:

- **The activity body is not signed.** Bot Framework tokens bind only `serviceUrl`; anyone holding a stolen, unexpired token could send any body for that service URL. That is the protocol. TLS and short token lifetimes are what protect it.
- Public cloud only. Government clouds, the Bot Framework Emulator, skills, personal chats and group chats are refused.
- No proactive messages. The decision-request, freeze and closing-report deliveries in the adapter still only record a receipt; nothing posts them to Teams yet.
- No Microsoft Graph, no Entra sign-in inside Teams (people still sign in to the web app for anything beyond capture and contributions), no automatic mapping of people.

### The synthetic adapter (`channels/teams.js`)

The older test-only seam. It accepts recorded fake activity payloads signed with HMAC-SHA256 over `timestamp + "." + nonce + "." + recorded payload body`, with a five-minute window and durable nonce receipt. It exists so the channel contract can be tested without any Microsoft shapes. It is not a production transport, and nothing serves it over HTTP.

External IDs only map to people through `channel map add --channel teams --tenant TENANT --team TEAM --external-user USER --person PERSON` (for the real connector: the tenant GUID, the `19:...@thread.tacv2` team ID and the person's Entra object ID; GUIDs are stored in lower case). Tenant mismatch, guests, unmapped users, exact repeats, and inactive channel teams are refused.

## Slack app connector

`channels/slack.js` is a real Slack app connector, set up with [Slack setup](SLACK_SETUP.md). It has been tested only against a fake Slack Web API and signed fixture requests, not a real workspace.

- **Inbound:** `POST /api/integrations/slack/events`, `/commands` and `/interactivity`. Each request must carry Slack's v0 signature: `X-Slack-Signature: v0=` hex HMAC-SHA256 of `v0:` + `X-Slack-Request-Timestamp` + `:` + the raw body, with the timestamp inside five minutes, compared in constant time before anything is parsed. A bad signature gets 401. `url_verification` is answered only when signed. Each `event_id` is handled once, so Slack retries (`X-Slack-Retry-Num`) and replays are acknowledged and skipped.
- **What it handles:** `app_mention` events, direct `message` events, a **See it** message shortcut and a `/see` command. Each makes a preview receipt through the shared channel adapter, shown only to that person. A **File it** button confirms it into a canonical SEE, the same path as Teams and the native forum. A later @mention in the thread of a filed message becomes an anchored comment.
- **Who can act:** only Slack users mapped with `channel map add --channel slack`, in a configured workspace and app, in a listed channel (or a direct message when allowed). Bots, the app itself, guests, deactivated accounts and people from other organizations (including shared channels) are refused, using the event's own fields and then Slack's `users.info`.
- **Outbound:** `chat.postEphemeral` for previews and `chat.postMessage` for replies, threaded when the source was in a thread. The bot token comes from the environment variable that `sss.slack.json` names. Calls go only to `https://slack.com/api/` for a fixed list of methods, through the pinned, private-address-refusing dialer in `provider/safe-http.js`. Slack's `response_url` is never used.
- **Config:** `sss.slack.json` beside the database (or `SSS_SLACK_FILE`), owner-only, holding variable names and never secrets. `node cli.js slack manifest --url https://your-host` prints the app manifest with exactly the scopes the code uses. `node cli.js slack check` reports whether the named variables are set.

Create secrets at the terminal. The CLI never prints them again.

```sh
SSS_INBOUND_SECRET='at-least-16-random-characters' node cli.js integration source add --name slack-intake --secret-env SSS_INBOUND_SECRET
SSS_HOOK_SECRET='another-random-secret' node cli.js integration destination add --name ops-hook --url https://hooks.example.com/sss --secret-env SSS_HOOK_SECRET
```

`integration source list`, `integration destination list`, and `integration outbox list` show configuration and delivery state without secrets. Run `node cli.js integration outbox deliver` from your scheduler. Failed receipts retry with exponential backoff five times, then show as `dead`.

## Inbound

An example inbound source ships with the repo: [Threat Watch](THREAT_WATCH.md) files a See for each new known vulnerability in your lockfiles.

POST JSON to `/api/integrations/inbound/SOURCE`. Sign the exact UTF-8 bytes and send:

```text
content-type: application/json
x-sss-timestamp: milliseconds since Unix epoch
x-sss-signature: sha256=hex HMAC-SHA256(secret, timestamp + "." + raw body)
idempotency-key: one unique retry key, up to 160 characters
```

The timestamp must be within five minutes. Exact repeats are refused, but changing
the unsigned `idempotency-key` bypasses the current replay receipt. Bodies are capped
at 16 KiB and each source has a default 30 requests per minute. Only this schema is
accepted. Inbound text is never treated as HTML.

```json
{"problem":"The handoff queue duplicates tickets.","source_label":"Slack workflow: #ops","honesty_label":"reported"}
```

`honesty_label` is `observed`, `reported`, or `documented`. An inbound receipt stays in the Seen stage. A signed-in person must check it before it moves forward.

```js
import { createHmac, timingSafeEqual } from 'node:crypto';
const expected = createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest('hex');
if (!timingSafeEqual(Buffer.from(expected), Buffer.from(signature.replace(/^sha256=/, '')))) throw Error('bad signature');
```

**Slack workflow:** use a webhook step or tiny internal relay that stores and uses the signing secret. For a Slack app people talk to directly, use the [Slack app connector](#slack-app-connector) instead. **Teams flow:** use an Azure Function or another internal signing step before its HTTP action. **Generic script:** serialize once, sign those same bytes, and retry only with the same idempotency key.

## Outbound

Each accepted event makes a durable outbox row in the same database transaction. Destinations must be HTTPS. `--allow-loopback` permits local HTTP only for an offline test receiver. Redirects are refused and DNS targets use the provider URL checks against private-address SSRF.

Outbound uses the same timestamp and `sha256=` HMAC headers. Its default body is:

```json
{"item_id":"...","stage":"CHECKED","event_type":"checked","link":"/items/..."}
```

No problem text leaves by default. An administrator can opt one destination in with `--include-text` when its receiver is permitted to have it. The link is relative, so the receiver does not learn a deployment origin from the event.
