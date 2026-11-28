# Microsoft Teams setup

## NOTES (assumptions this connector is built on)

These were written down before the connector was built. Each one is a place where a real tenant could prove it wrong.

1. Inbound tokens are the ones Microsoft documents in "Authenticate requests from the Bot Connector service to your bot": OpenID metadata at `https://login.botframework.com/v1/.well-known/openidconfiguration`, issuer `https://api.botframework.com`, RS256, audience equal to the bot's app ID, a 5 minute clock skew, a `serviceurl` claim (Microsoft's page spells it `serviceUrl`; the SDKs read `serviceurl`, so both spellings are read and must agree) equal to the activity's `serviceUrl`, and an `endorsements` list on the signing key that must contain the activity's `channelId`. Single-tenant bots receive these same Bot Framework tokens; only the outbound token comes from the bot's own tenant.
2. The Bot Framework token does not sign the activity body. The only part of the body it binds is `serviceUrl`. A holder of a stolen, unexpired token could send any body for that `serviceUrl`. That is the protocol, not something this code can add; TLS and the short token life are what protect it.
3. Only the public Microsoft cloud. Government clouds (GCC High, DoD) use other metadata URLs, issuers and service URLs and are refused.
4. Only the Bot Connector path. Bot Framework Emulator tokens and skill tokens are refused.
5. Only conversations in a team channel (`conversation.conversationType` is `channel` and `channelData.team.id` is present). Personal chats and group chats are refused, because people and teams are mapped per team.
6. A person is identified by their Entra object ID (`from.aadObjectId`). The team is identified by `channelData.team.id` (the `19:...@thread.tacv2` ID). Those are the values an administrator maps with `channel map add`.
7. Guests are refused twice: they are never mapped unless an administrator maps them, and before any action the bot asks the Bot Connector for the sender's team membership (`GET {serviceUrl}/v3/conversations/{teamId}/members/{userId}`) and refuses anyone whose `userRole` is not `user`, whose tenant is not the configured one, or whose object ID does not match. That lookup is cached for 10 minutes.
8. "See it" is a message action (a messaging-extension action command with `context: ["message"]`). Teams sends it as an `invoke` named `composeExtension/submitAction`; the bot answers with a preview card in a task module, and the card's confirm button comes back as a second `composeExtension/submitAction` carrying `sssAction: "confirmSee"`.
9. A reply in a channel thread that @mentions the bot becomes a contribution to the item whose captured source message is the thread's root (`;messageid=` in the conversation ID). Message edits and deletes are recorded only for messages that were captured.
10. Outbound replies use a client-credentials token from `https://login.microsoftonline.com/{tenantId}/oauth2/v2.0/token` with scope `https://api.botframework.com/.default`, cached until five minutes before it expires. Replies go only to the `serviceUrl` of an activity this process validated, and only to hosts on the configured service URL allowlist (default `smba.trafficmanager.net`).
11. Duplicate deliveries are recognized by the activity ID, through the existing channel receipt table. There is no nonce in the Bot Framework protocol.

## What you need

- An Azure subscription and permission to create an Azure Bot resource and an app registration in your Entra tenant.
- Permission in the Teams admin center to upload a custom app (or an admin who will do it).
- A public HTTPS address for this server. Microsoft must reach `POST https://YOUR-HOST/api/channels/teams/messages`.

## 1. Register the bot in Azure

1. In the Azure portal, create an **Azure Bot** resource.
2. **Type of App: Single Tenant.** Let it create a new Microsoft App ID, or pick an existing single-tenant app registration in your tenant.
3. After it is created, open **Configuration**:
   - **Messaging endpoint:** `https://YOUR-HOST/api/channels/teams/messages`
   - Note the **Microsoft App ID** and the **App Tenant ID**.
4. Open **Manage Password** (the app registration), go to **Certificates & secrets**, and create a client secret. Copy its value once. It goes into an environment variable, never into a file in this repository.
5. Open **Channels** and add **Microsoft Teams**. Accept the terms. Commercial cloud only.

## 2. Write the protected config file

Create `sss.teams.json` owned by the service user with mode `0600`. The server refuses a file another local user can write, exactly as it does for `sss.providers.json`.

```json
{
  "appId": "00000000-0000-4000-8000-000000000001",
  "tenantId": "00000000-0000-4000-8000-000000000002",
  "appSecretEnv": "SSS_TEAMS_APP_SECRET",
  "serviceUrlHosts": ["smba.trafficmanager.net"],
  "manifest": {
    "shortName": "See Spec Send",
    "developerName": "Example Org IT",
    "websiteUrl": "https://sss.example.com",
    "privacyUrl": "https://sss.example.com/privacy",
    "termsOfUseUrl": "https://sss.example.com/terms"
  }
}
```

Every field is checked. An unknown field is refused, and so is anything that looks like an inline secret (`appSecret`, `clientSecret`, `password`). `clockSkewSeconds` is optional (0 to 300, default 300).

## 3. Start the server with Teams on

```sh
chmod 600 sss.teams.json
SSS_TEAMS_APP_SECRET='the client secret value' node cli.js serve --teams-config sss.teams.json --trusted-proxy --origin https://YOUR-HOST
```

Startup fetches the Bot Framework OpenID metadata and keys. If they can't be reached, startup fails instead of the first message failing later.

## 4. Build and upload the Teams app package

```sh
node cli.js teams manifest --config sss.teams.json --out teams-app
cd teams-app && zip ../see-spec-send-teams.zip manifest.json color.png outline.png
```

The folder holds `manifest.json` (bot scoped to `team`, one message action called **See it**) and two plain placeholder icons. Replace the icons with your own if you like; keep the sizes (192x192 color, 32x32 white-on-transparent outline). Upload the zip in the Teams admin center (**Teams apps > Manage apps > Upload**) or in Teams (**Apps > Manage your apps > Upload an app**), then add it to a team.

## 5. Map the team and the people

Nobody can do anything from Teams until an administrator maps them.

- **Team ID:** in Teams, open the team's menu, choose **Get link to team**. The link holds `19%3a...%40thread.tacv2`. URL-decode it to `19:...@thread.tacv2`.
- **Tenant ID:** the same link holds `tenantId=`. It must equal the config's `tenantId`.
- **Person:** the Entra object ID of the person (Entra admin center, **Users**, **Object ID**).

```sh
node cli.js channel map add --channel teams --tenant TENANT-ID --team '19:...@thread.tacv2' --external-user ENTRA-OBJECT-ID --person their-sss-id
```

Do not map guest accounts. Even if one is mapped, the membership lookup refuses them.

## 6. Try it

1. In a mapped team channel, open the **...** menu on a message, choose **See it**, optionally name an audience group, and submit. You get a preview.
2. Press **File this as a See**. The item appears in See / Spec / Send with the original text frozen.
3. Reply in that message's thread with `@See Spec Send` and a comment. It is added to the item, or queued if the item has moved on.

## What has and has not been proven

Built and tested against an in-process fake of the Bot Framework metadata, key set, Bot Connector and Microsoft identity token endpoint. Not yet run against a real Microsoft tenant. The first real tenant install is where assumptions 1, 7 and 8 above get confirmed or corrected.
