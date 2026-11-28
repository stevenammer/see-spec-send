# Slack setup

Connects one or more Slack workspaces to See / Spec / Send. People file a problem as a See from Slack with an @mention, a direct message, the `/see` command, or the **See it** message shortcut. Each one shows a private preview first. Nothing is filed until the person presses **File it**.

## NOTES (assumptions and limits)

- **Tested against fakes, not a real workspace.** `test/channel-slack.test.mjs` signs fixture requests the way Slack documents it and answers Web API calls from an injected fake. No test reaches slack.com. Field names I rely on (`user_team`, `is_restricted`, `is_ultra_restricted`, `is_stranger`, `authorizations`, `api_app_id`) come from Slack's public documentation, not from captured traffic. Message shortcut payloads may leave out `api_app_id`, so it's checked only when present there. Run the checklist at the end against a test workspace before you rely on it.
- **One workspace is one channel team.** The shared adapter keys people by tenant and team. For Slack both are the workspace ID (`T...`). Org-wide Enterprise Grid installs are refused.
- **Channels are an allowlist.** The bot answers only in channels listed in `sss.slack.json`. Each listed channel names the audience (groups) a See filed from it gets. Direct messages stay off until `directMessages` is set. An unlisted channel is refused.
- **Guests and outside people are checked with Slack's own record.** After the person mapping passes, the connector calls `users.info` and refuses bots, deactivated accounts, guests (single- and multi-channel) and people from another organization, including people in a shared channel. Answers are cached for five minutes, so a change in Slack can take that long to apply. In an Enterprise Grid org, a member whose home workspace isn't the configured one is treated as an outside person. If Slack doesn't answer, the request is refused. An event gets HTTP 503 in that case so Slack retries it.
- **Retries and replays.** An event is handled once per `event_id` for an hour, so a retry with `X-Slack-Retry-Num` or a replay inside the five-minute signature window is acknowledged and skipped. Slash commands and shortcuts are deduplicated by `trigger_id`. One preview files at most one See, however many times it's clicked.
- **Threads.** The reply goes into a thread only when the source message was in a thread. A top-level source gets a top-level reply in the channel. A later @mention inside a thread whose root was filed, or a thread a message was filed from, becomes a comment on that case. The first case filed from a thread wins.
- **Replies are best effort.** `chat.postMessage` and `chat.postEphemeral` aren't queued or retried. A failed reply is logged without the token and the filed See stays filed.
- **slack.com only.** Every outbound call is a fixed method (`chat.postMessage`, `chat.postEphemeral`, `users.info`) to `https://slack.com/api/`, through `provider/safe-http.js` (pinned DNS, private addresses refused, no redirects). Slack's `response_url` lives on hooks.slack.com and is never called. Previews go through `chat.postEphemeral`, or are the HTTP answer itself for `/see`.
- **Not tracked:** edits and deletions of the Slack source (that would need `channels:history`), file attachments, Block Kit content other than message text, Socket Mode, signing secret overlap during rotation (Slack keeps one secret per app, so rotating means setting the new value and restarting), and a CLI to disconnect a workspace (set `"enabled": false` and restart, or uninstall the app in Slack).
- **Raw bytes matter.** Slack signs the exact request body. A proxy in front must pass the body through unchanged. Bodies over 64 KiB are refused.
- Text is stored as Slack sent it, apart from a leading @mention of the bot, so Slack markup like `<@U...>` stays visible. It's always shown as plain text, never HTML.

## 1. Make the app

```sh
node cli.js slack manifest --url https://sss.example.com > slack-manifest.yaml
# or --format json, --name "Your app name", --command /spot if /see is taken
```

At api.slack.com/apps choose **Create New App**, then **From an app manifest**, and paste the file. It asks for exactly these bot scopes, and the test checks the list against the code:

| Scope | Used for |
| --- | --- |
| `app_mentions:read` | the `app_mention` event |
| `chat:write` | `chat.postMessage` replies and `chat.postEphemeral` previews |
| `commands` | the `/see` command and the **See it** shortcut |
| `im:history` | the `message.im` event (direct messages to the app) |
| `users:read` | `users.info`, to refuse bots, guests and outside people |

The manifest points events at `/api/integrations/slack/events`, the command at `/api/integrations/slack/commands`, and interactivity at `/api/integrations/slack/interactivity`. Slack needs to reach them over public HTTPS. Use `serve --tls-cert/--tls-key`, or `--trusted-proxy` behind a TLS front end.

Install the app to the workspace. Note four values: the **App ID** and **Signing Secret** (Basic Information), the **Bot User OAuth Token** (`xoxb-...`, OAuth & Permissions) and the workspace ID (`T...`).

## 2. Configure the server

Write `sss.slack.json` beside the database, or point `SSS_SLACK_FILE` at it. It must be owned by the service user and not group or world writable, the same rule as `sss.providers.json`. It holds variable names, never secrets. A token or a key named like a secret is refused.

```json
{
  "enabled": true,
  "appId": "A0EXAMPLE1",
  "workspaces": ["T0EXAMPLE1"],
  "signingSecretEnv": "SSS_SLACK_SIGNING_SECRET",
  "botTokenEnv": "SSS_SLACK_BOT_TOKEN",
  "command": "/see",
  "channels": { "C0SUPPORT1": { "audience": ["Support"] }, "C0GENERAL1": { "audience": [] } },
  "directMessages": { "audience": [] }
}
```

```sh
chmod 600 sss.slack.json
```

An empty audience means everyone in the organization can read Sees filed from that channel. Give a private channel a group audience, or leave it out.

## 3. Link people

Only linked Slack users can file. Everyone else is refused.

```sh
node cli.js channel map add --channel slack --tenant T0EXAMPLE1 --team T0EXAMPLE1 --external-user U0EXAMPLE1 --person maria
```

## 4. Start and check

```sh
export SSS_SLACK_SIGNING_SECRET=...   # from your secret store, not typed into history
export SSS_SLACK_BOT_TOKEN=...
node cli.js slack check               # says whether both variables are set; prints no secret
node cli.js serve --host 0.0.0.0 --tls-cert cert.pem --tls-key key.pem --origin https://sss.example.com
```

`serve` logs `Slack connector enabled for N workspace(s).` and refuses to start if a named variable is missing. Then invite the bot to each listed channel (`/invite @See Spec Send`). It can only post where it's a member.

## 5. First-run checklist (in a test workspace)

1. Save the Event Subscriptions URL in Slack. Slack's `url_verification` challenge should pass.
2. `@See Spec Send the handoff queue duplicates tickets` in a listed channel shows you a private preview. **File it** posts a link in the channel.
3. Reply in that message's thread with an @mention. It should be added to the same case.
4. `/see something` and the **See it** shortcut each show a preview.
5. Try from an unlinked account, a guest and an unlisted channel. Each should be refused without a public post.

If any of these fail, the field names in the NOTES above are the first suspects.
