# Bring your own provider

See / Spec / Send doesn't keep provider keys in its database. It reads a plain
`sss.providers.json` file, in the same directory as the database (`SSS_DB`).
Set `SSS_PROVIDERS_FILE` to use another absolute or relative location. The file
contains provider names, hosts, prices, and references to credentials. It must
not contain a key itself. The CLI writes it with owner-only file permissions.
The file, and any `apiKeyFile` a provider names, is refused when it is group or
world writable or not owned by the user running the service.

Every enabled provider has an explicit table in integer micro-dollars per million
tokens. Zero is valid and is how an organization declares an entirely local
model. There is no unpriced path. Metering reserves the input bound and requested
maximum output before a call, then settles reported usage. If usage is absent or
invalid, the reservation remains held. Prices are estimates, not invoices.

```json
{
  "providers": [{
    "name": "local",
    "kind": "openai",
    "enabled": true,
    "url": "http://127.0.0.1:18084/v1/chat/completions",
    "hosts": ["127.0.0.1"],
    "allowPrivate": true,
    "model": "your-installed-local-model",
    "price": { "inputMicrosPerMillion": 0, "outputMicrosPerMillion": 0 }
  }],
  "defaults": { "your-org-id": "local" }
}
```

This example uses a local server and an explicitly zero-priced local model. Remote
providers require reviewed prices; a free tier is not assumed. Create the JSON
entry in a protected file, then add it. This deliberately keeps
the secret out of shell history too.

```sh
node cli.js provider add --file ./local.provider.json --default-org your-org-id
node cli.js provider default --org your-org-id --name local
node cli.js provider list
node cli.js provider test --name local --max-output 1
node cli.js provider disable --name local
node cli.js provider remove --name local
node cli.js gateway serve-provider --org your-org-id --port 8081
```

`provider test` is the only configuration command that makes a provider call. It makes exactly
one short call after printing its worst-case reservation. It doesn't test during
add, list, disable, or remove. A default is command-line configuration, never a
browser setting. Callers must reject a provider that isn't enabled, including a
stale default.

The container builder resolves the organization's enabled CLI default to its
reviewed model name. Start `gateway serve-provider --org your-org-id` with that
same default. With no enabled default, the builder keeps using the local fixture,
so a new installation cannot spend by accident. The gateway host, not the
container, resolves the provider URL and credential.

The container worker can use a configured provider through a private Unix-socket
gateway. Initialize the persisted policy with `gateway fixture-enable`, then use
`gateway policy set --file policy.json` for a reviewed operator policy. The word
fixture in the initialization command does not choose a provider or authorize paid
calls. The worker uses its fake builder until explicitly started with
`--builder container --gateway-socket PATH`. See [ADMIN.md](ADMIN.md) for the
complete process commands and Docker boundary. Slow or failed calls retain
charged holds; `gateway holds list` and `holds release` support explicit operator
reconciliation with a reason. They never automatically refund unknown work.

## Admin live-smoke checklist

Configured provider calls can charge the organization. Configuration itself makes no call; the commands below must use the reviewed provider, limits and data permissions.

1. Put the key in its protected environment variable or owner-readable key file.
2. Add the reviewed provider entry and set its organization default.
3. Initialize the gateway policy, then set reviewed caps and timeouts with `gateway policy set --file policy.json`.
4. A deliberate `provider test --name NAME --max-output 1` makes one direct diagnostic call. It prints a price estimate; it is not a production ledger reservation.
5. Start the private-socket gateway and container worker as described in ADMIN.md. Start `serve --enable-effort --effort-provider NAME` only when that provider may receive the work discussion.

The builder sends a fixed system instruction plus `must`, `how_we_know`,
`out_of_scope`, OP-adopted instruction strings and the current approved source/audience
scope. It does not send raw discussion, commenter identities, browser data or secrets.
It accepts one HTML document only. Markdown fences and surrounding commentary
are stripped deterministically. A failed validation gets one separately metered
repair request, then the run fails without another retry.

## Presets

A preset fills in the adapter kind, the URL, the pinned host list and the request
shape for a well-known provider. You still name the model, where the key is read
from, and the prices. Presets carry no prices, on purpose: list prices change and
differ by contract and region, and a cap is only as honest as the price it was
given. A remote preset is refused without reviewed prices, and refused at zero;
zero is only for a local model.

```sh
node cli.js provider list --presets
node cli.js provider add --preset groq --model llama-3.3-70b-versatile \
  --input-price 590000 --output-price 790000 --default-org your-org-id
node cli.js provider add --preset ollama --name local --model llama3.2 \
  --input-price 0 --output-price 0
```

Prices are whole micro-dollars per million tokens (`590000` is $0.59). The key is
read at call time from the variable the preset names (`GROQ_API_KEY` here), or
from `--key-env NAME` or an owner-only `--key-file /abs/path`. A key itself is
never a flag: `--api-key` and similar are refused. `--disabled` adds the entry
switched off. `--name` defaults to the preset name.

The saved entry records `"preset": "NAME"`. Every time the file is read, an entry
that names a preset must still match that preset's URL and host list exactly, a
remote preset must not set `allowPrivate`, must have nonzero prices and a key
reference, and a local preset must set `allowPrivate`. Hand-editing the file
can't widen a preset. For anything else, write the entry yourself and use
`provider add --file` as before.

| Preset | Kind | URL and pinned host | Key (default variable) | Extra flags | Tested |
| --- | --- | --- | --- | --- | --- |
| `openai` | openai | `https://api.openai.com/v1/chat/completions` | `OPENAI_API_KEY` | sends `max_completion_tokens` | Fake server shape test |
| `azure-openai` | azure | `https://{resource}.openai.azure.com/openai/deployments/{deployment}/chat/completions?api-version=2024-10-21` | `AZURE_OPENAI_API_KEY` as `api-key`, or an Entra app | `--resource`, `--deployment`, optional `--api-version`, `--endpoint-domain cognitiveservices.azure.com`, `--entra-tenant`, `--entra-client`, `--client-secret-env` or `--client-secret-file`, `--max-tokens-field` | Fake server: request, api-key, Entra sign-in, usage, missing usage, metered gateway plain and streamed |
| `anthropic` | anthropic | `https://api.anthropic.com/v1/messages` | `ANTHROPIC_API_KEY` | | Fake server shape test |
| `gemini` | gemini | `https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent` | `GEMINI_API_KEY` | text only, no chat proxy | Fake server shape test, thinking tokens metered |
| `vertex` | vertex | derived from `--location` | service account file, or `--key-env` for express mode | `--project`, `--location`, `--service-account-file` | Config round trip; adapter has its own stand-in tests |
| `bedrock` | bedrock | `bedrock-runtime.{region}.amazonaws.com` | `AWS_*` environment only | `--region`; `--model` is the model ID | Config round trip; adapter has its own stand-in tests |
| `mistral` | openai | `https://api.mistral.ai/v1/chat/completions` | `MISTRAL_API_KEY` | | Fake server shape test |
| `groq` | openai | `https://api.groq.com/openai/v1/chat/completions` | `GROQ_API_KEY` | | Fake server shape test, CLI add |
| `openrouter` | openai | `https://openrouter.ai/api/v1/chat/completions` | `OPENROUTER_API_KEY` | price the model you name | Fake server shape test |
| `together` | openai | `https://api.together.xyz/v1/chat/completions` | `TOGETHER_API_KEY` | | Fake server shape test |
| `deepseek` | openai | `https://api.deepseek.com/chat/completions` | `DEEPSEEK_API_KEY` | | Fake server shape test |
| `xai` | openai | `https://api.x.ai/v1/chat/completions` | `XAI_API_KEY` | | Fake server shape test |
| `cohere` | cohere | `https://api.cohere.com/v2/chat` | `CO_API_KEY` | | Fake server: request, tools, usage, missing usage, metered gateway plain and streamed |
| `fireworks` | openai | `https://api.fireworks.ai/inference/v1/chat/completions` | `FIREWORKS_API_KEY` | | Fake server shape test |
| `perplexity` | openai | `https://api.perplexity.ai/chat/completions` | `PERPLEXITY_API_KEY` | per-request search fees are not metered | Fake server shape test |
| `ollama` | openai | `http://127.0.0.1:11434/v1/chat/completions`, `allowPrivate` | none | `--host`, `--port` | Fake server shape test, CLI add |
| `vllm` | openai | `http://127.0.0.1:8000/v1/chat/completions`, `allowPrivate` | none | `--host`, `--port` | Fake server shape test |
| `lmstudio` | openai | `http://127.0.0.1:1234/v1/chat/completions`, `allowPrivate` | none | `--host`, `--port` | Fake server shape test |
| `llamacpp` | openai | `http://127.0.0.1:8080/v1/chat/completions`, `allowPrivate` | none | `--host`, `--port` | Fake server shape test |

"Fake server shape test" means `test/provider-presets.test.mjs` builds the entry
from the preset, validates it, and sends one completion through an injected
connector shaped like that provider's documented API. It checks the host that
would have been dialed, the auth header, the output-limit field and the usage
mapping. No preset has been called live from this repository. Each vendor's
current API may differ from its documentation; run one deliberate
`provider test --name NAME --max-output 1` before relying on it.

Things the meter doesn't see: Perplexity's per-request search fees, OpenRouter
routing to an upstream with another price, and any provider that bills reasoning
tokens outside `completion_tokens`. Stream usage depends on the server honoring
`stream_options.include_usage`; one that ignores it leaves the hold in place
rather than settling at zero.

## Azure OpenAI

`"kind": "azure"` names the resource and the deployment. The URL and its one
allowed host are derived from them, so the file can't contain `url`, `hosts` or
`allowPrivate`. `endpointDomain` may be `openai.azure.com` (the default) or
`cognitiveservices.azure.com`. `apiVersion` defaults to `2024-10-21`; reasoning
deployments may need a newer one and `"maxTokensField": "max_completion_tokens"`.

```json
{
  "name": "azure-mini",
  "kind": "azure",
  "enabled": false,
  "model": "gpt-4o-mini",
  "resource": "your-resource",
  "deployment": "your-deployment",
  "apiKeyEnv": "AZURE_OPENAI_API_KEY",
  "price": { "inputMicrosPerMillion": 150000, "outputMicrosPerMillion": 600000 }
}
```

The key goes in the `api-key` header, never as a bearer token. To sign in with a
Microsoft Entra app instead, replace `apiKeyEnv` with
`"entra": { "tenantId": "...", "clientId": "...", "clientSecretEnv": "AZURE_CLIENT_SECRET" }`
(or `clientSecretFile`, an absolute owner-only path). The adapter exchanges the
client secret at `login.microsoftonline.com` for a token scoped to
`https://cognitiveservices.azure.com/.default`, reuses it until two minutes
before it expires, and sends it as a bearer token. Give the app only the
Cognitive Services OpenAI User role on that one resource. Sovereign clouds aren't
supported. The example price is illustrative; enter the one on your agreement.
Usage comes from the response's `prompt_tokens` and `completion_tokens`, and the
existing reserve-then-settle rules apply unchanged: a response without usage is
refused by `provider test` and the text lanes, and leaves the full hold in the
chat proxy.

## Cohere

`"kind": "cohere"` speaks the v2 Chat API with a bearer key, using the usual
`url`, `hosts` and key reference (the `cohere` preset fills them in). Tool
definitions, tool calls and tool results are translated both ways. Cohere has no
"call this one function" choice, so a named tool choice offers only that tool and
requires a call. A streamed request is answered by one ordinary request replayed
as chunks, so usage always arrives on the last chunk. Cohere reports both
`billed_units` and `tokens`; the meter settles at the larger of each, so it can
read slightly above the bill but never below. Neither present, or either
malformed, counts as no usage.

## Recipes

Most company gateways, LiteLLM and other OpenAI-compatible servers use
`"kind": "openai"`. Use their chat-completions URL and list only the exact DNS
host in `hosts`. Azure OpenAI has its own kind, above, because it needs the
`api-key` header. A local server needs `"allowPrivate": true`; use its exact
loopback hostname in `hosts` and its local model may legally be priced at zero.
`"maxTokensField": "max_completion_tokens"` sends that field instead of
`max_tokens`, for servers that require it.

Anthropic uses `"kind": "anthropic"` and the Messages endpoint. Gemini uses
`"kind": "gemini"` and a generateContent endpoint; its thinking tokens are
metered as output, because they are billed. Both use the same fields
above. Put the key's environment-variable name in `apiKeyEnv`, or an absolute
owner-readable key file in `apiKeyFile`, never both.

For a custom HTTPS service, use `"kind": "webhook"`. It receives this JSON:

```json
{"system":"...","messages":[{"role":"user","content":"..."}],"maxOutputTokens":64,"model":"your-model"}
```

It must return:

```json
{"text":"untrusted model text","usage":{"inputTokens":12,"outputTokens":8}}
```

`"kind": "command"` runs an organization-owned executable from a configured
argument array. It receives the same request JSON on standard input and writes
exactly that response JSON on standard output. It has a wall-clock timeout and
output cap. It receives no database credential, worker credential, browser data,
or provider key unless the organization itself gives its process one.

## Amazon Bedrock

Amazon Bedrock uses `"kind": "bedrock"`. Its file has no URL, host list, or
credential field. At call time it reads `AWS_ACCESS_KEY_ID`,
`AWS_SECRET_ACCESS_KEY`, and optionally `AWS_SESSION_TOKEN` from the service
environment. Nova Lite's reviewed list-price table is 60000 input and 240000
output micro-dollars per million tokens:

```json
{
  "name": "nova-lite",
  "kind": "bedrock",
  "enabled": true,
  "region": "us-east-1",
  "modelId": "amazon.nova-lite-v1:0",
  "price": { "inputMicrosPerMillion": 60000, "outputMicrosPerMillion": 240000 }
}
```

Add it with `node cli.js provider add --file nova-lite.provider.json`. The file
cannot contain AWS credentials. `serve --analysis-provider nova-lite` is an
explicit opt-in for organizational analysis. Without that flag, analysis stays
sources-only and makes no model call. The configured gateway policy must be
enabled and keeps its existing daily cap. `reanalysis run --verify
--analysis-provider nova-lite` enables the same metered advisory check for that
manual run. It can only hold a match or add uncertainty to its annex.

## Google Vertex AI

Vertex uses `"kind": "vertex"` and signs in with a service account, not an API key. The provider file names the project, the location, the model and an absolute path to the service account JSON. It can't contain a key. The JSON file must be readable by its owner only, and the service account should have just the Vertex AI User role, in a project of its own with a budget alert.

```json
{
  "name": "vertex-flash",
  "kind": "vertex",
  "enabled": false,
  "project": "your-project-id",
  "location": "global",
  "model": "google/gemini-3.5-flash-lite",
  "serviceAccountFile": "/etc/see-spec-send/vertex-sa.json",
  "price": { "inputMicrosPerMillion": 300000, "outputMicrosPerMillion": 2500000 }
}
```

The service-account adapter uses Vertex's OpenAI-compatible Chat Completions endpoint. The global endpoint uses `aiplatform.googleapis.com`. Regional endpoints use the location-prefixed hostname. The adapter exchanges a signed assertion for a short-lived access token and refreshes it when needed.

The disabled example prices standard global Gemini 3.5 Flash-Lite at the November 22, 2026 list rates. Check the actual project, region and pricing tier before enabling it. The adapter has stand-in tests and the repository has prior Gemini builder results. The model in this example has yet to be tried live in this setup. [Google Cloud pricing](https://cloud.google.com/model-garden/pricing), [hosted setup and evidence](HOSTED_DEMO.md#optional-later-a-real-model-lane-through-vertex-ai-documentation-only-nothing-here-is-enabled-or-has-been-run).

## Network boundary

HTTPS is required. Plain HTTP is only available to an explicitly private-enabled
local provider. URLs can't carry credentials or fragments. The only accepted
query is Azure's single non-secret `api-version` parameter. Each
request checks the configured host allowlist, resolves it, and refuses private,
link-local, loopback, and metadata-style addresses unless `allowPrivate` is
true. Redirects are refused. Requests and responses are capped and timed out.
Errors redact keyed credentials and Bearer/Basic token shapes. This is a bounded
redactor, not permission to put arbitrary secrets into prompts or command output.

Model output is untrusted text. It is labeled as model output and can never
approve work, alter the ledger, change a spec, or act as instructions.

Vision Quest model routes are off unless `serve` includes `--enable-quest-model`.
The configured service uses `QuestGateway`, shared ledger caps, per-person limits
and the kill latch. This metered service is the HTTP path; the lower-level
`draftQuestModel` helper is not exposed as an unmetered route. Effort uses its own
metered service with first-reply and mention allowances; structured SPEC drafts
remain suggestions for the steward to edit and publish.

Organizational investigation currently prepares a reviewed packet for a person's
chosen AI and checks a pasted answer. It does not call a configured provider.

The offline tests use only loopback mock servers and local commands. They prove
wire parsing and the controls described here. They do not make live vendor calls,
verify a vendor's current API behavior, certify a production network deployment, or certify a provider bill.
