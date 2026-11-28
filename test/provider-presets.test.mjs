// Azure OpenAI and Cohere adapters, and the provider preset catalog. No network: every request goes to an
// injected connector shaped like the provider's documented API, and every hostname resolves to a fake answer.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { adapters, azureOpenAI, cohere, geminiGenerateContent, openAICompatible } from '../provider/adapters.js';
import { entraTokens, azureUrl } from '../provider/azure.js';
import { cohereUsage, toCohere, fromCohere } from '../provider/cohere.js';
import { PRESETS, buildFromPreset, checkPreset, describePresets } from '../provider/presets.js';
import { providerFor, readProviders, saveProviders, validateProvider } from '../provider/config.js';
import { ChatGateway } from '../gateway/http.js';
import { main as cli } from '../cli.js';
import { fixture } from './helpers/gateway-fixture.mjs';

const PUBLIC = '20.42.0.1';
const resolver = async () => [{ address: PUBLIC }];
const MODEL = 'fixture:text-v1';
const request = { system: 'Be brief.', messages: [{ role: 'user', content: 'hello' }], maxOutputTokens: 5, model: 'm' };
const collect = async source => { const out = []; for await (const chunk of source) out.push(chunk); return out; };

// A stand-in for pinnedFetch. It records where each request would have gone and answers with `respond(call)`.
function fake(respond) {
  const calls = [];
  const connector = async (url, options) => {
    const raw = typeof options.body === 'string' ? options.body : '';
    let body; try { body = JSON.parse(raw); } catch { body = Object.fromEntries(new URLSearchParams(raw)); }
    const call = { href: url.href, host: url.hostname, address: options.address, headers: options.headers, body };
    calls.push(call);
    const out = respond(call) ?? {};
    const status = out.status ?? 200;
    return { ok: status >= 200 && status < 300, status, body: new Response(typeof out.body === 'string' ? out.body : JSON.stringify(out.body ?? {})).body };
  };
  return { calls, connector };
}
const openAIReply = (usage = { prompt_tokens: 11, completion_tokens: 4, total_tokens: 15 }) => ({ body: {
  id: 'chatcmpl-1', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'hi there' }, finish_reason: 'stop' }], ...(usage ? { usage } : {}) } });

const azureKey = { model: 'gpt-4o-mini', resource: 'acme-ai', deployment: 'chat-mini', apiKey: 'azure-test-key', resolver };
const AZURE_URL = 'https://acme-ai.openai.azure.com/openai/deployments/chat-mini/chat/completions?api-version=2024-10-21';

test('Azure OpenAI builds the deployment URL with api-version, sends api-key and maps usage', async () => {
  const { calls, connector } = fake(() => openAIReply());
  const out = await azureOpenAI({ ...azureKey, connector }).complete(request);
  assert.deepEqual(out, { text: 'hi there', usage: { inputTokens: 11, outputTokens: 4 } });
  assert.equal(calls[0].href, AZURE_URL);
  assert.equal(calls[0].address, PUBLIC, 'dialed the address the pinned host resolved to');
  assert.equal(calls[0].headers['api-key'], 'azure-test-key');
  assert.equal(calls[0].headers.authorization, undefined, 'an Azure key is never sent as a bearer token');
  assert.deepEqual(calls[0].body.messages, [{ role: 'system', content: 'Be brief.' }, { role: 'user', content: 'hello' }]);
  assert.equal(calls[0].body.max_tokens, 5);
  // Reasoning deployments take max_completion_tokens instead.
  await azureOpenAI({ ...azureKey, connector, maxTokensField: 'max_completion_tokens' }).complete(request);
  assert.equal(calls[1].body.max_completion_tokens, 5); assert.equal(calls[1].body.max_tokens, undefined);
  assert.equal(azureUrl({ resource: 'acme-ai', endpointDomain: 'cognitiveservices.azure.com', deployment: 'd1', apiVersion: '2025-04-01-preview' }),
    'https://acme-ai.cognitiveservices.azure.com/openai/deployments/d1/chat/completions?api-version=2025-04-01-preview');
});

test('Azure OpenAI refuses a response without usage, and never sends outside its derived host', async () => {
  const missing = fake(() => openAIReply(null));
  await assert.rejects(azureOpenAI({ ...azureKey, connector: missing.connector }).complete(request), /invalid provider completion/);
  const partial = fake(() => openAIReply({ prompt_tokens: 3 }));
  await assert.rejects(azureOpenAI({ ...azureKey, connector: partial.connector }).complete(request), /invalid provider completion/);
  // A url, host list or private-address switch passed in is ignored: the request still goes only to the resource's host.
  const { calls, connector } = fake(() => openAIReply());
  await azureOpenAI({ ...azureKey, connector, url: 'https://attacker.example/v1/chat/completions', hosts: ['attacker.example'], allowPrivate: true }).complete(request);
  assert.deepEqual(calls.map(call => call.host), ['acme-ai.openai.azure.com']);
  // A resource name that resolves privately is refused before anything is sent, even when the config asks to allow it.
  const quiet = fake(() => openAIReply());
  await assert.rejects(azureOpenAI({ ...azureKey, connector: quiet.connector, allowPrivate: true, resolver: async () => [{ address: '10.0.0.4' }] }).complete(request), /private provider address refused/);
  assert.equal(quiet.calls.length, 0);
  assert.throws(() => azureOpenAI({ ...azureKey, resource: 'evil.example/x' }), /invalid Azure OpenAI resource/);
  assert.throws(() => azureOpenAI({ ...azureKey, apiKey: undefined }), /credential unavailable/);
});

test('Azure OpenAI through the metered gateway: usage settles, missing usage keeps the hold, plain and streaming', async t => {
  const settled = fixture(); t.after(() => settled.store.close());
  const good = fake(() => openAIReply());
  const provider = azureOpenAI({ ...azureKey, connector: good.connector });
  const chat = { model: MODEL, messages: [{ role: 'user', content: 'hi' }], max_tokens: 8, stream: false };
  const result = await new ChatGateway(settled.ledger, provider).call(settled.token, 'azure-1', chat);
  assert.equal(result.status, 200);
  assert.equal(settled.ledger.receipts()[0].state, 'settled');
  assert.deepEqual(JSON.parse(settled.ledger.receipts()[0].usage), { input_tokens: 11, output_tokens: 4 });

  const held = fixture(); t.after(() => held.store.close());
  const bad = fake(() => openAIReply(null));
  const outcome = await new ChatGateway(held.ledger, azureOpenAI({ ...azureKey, connector: bad.connector })).call(held.token, 'azure-2', chat);
  assert.equal(outcome.status, 202, 'no usage is not zero usage');
  assert.equal(held.ledger.receipts()[0].state, 'dispatched');

  const sse = events => ({ body: events.map(event => `data: ${typeof event === 'string' ? event : JSON.stringify(event)}\n\n`).join('') });
  const streamed = fixture(); t.after(() => streamed.store.close());
  const stream = fake(call => { assert.equal(call.body.stream_options.include_usage, true); return sse([
    { choices: [{ index: 0, delta: { role: 'assistant', content: 'hi' } }] },
    { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
    { choices: [], usage: { prompt_tokens: 9, completion_tokens: 2 } }, '[DONE]']); });
  const sent = [];
  await new ChatGateway(streamed.ledger, azureOpenAI({ ...azureKey, connector: stream.connector })).stream(streamed.token, 'azure-3', { ...chat, stream: true }, chunk => sent.push(chunk));
  assert.equal(stream.calls[0].href, AZURE_URL); assert.equal(stream.calls[0].headers['api-key'], 'azure-test-key');
  assert.equal(sent.at(-1), '[DONE]'); assert.equal(streamed.ledger.receipts()[0].state, 'settled');

  const unmetered = fixture(); t.after(() => unmetered.store.close());
  const silent = fake(() => sse([{ choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: 'stop' }] }, '[DONE]']));
  const quiet = [];
  await new ChatGateway(unmetered.ledger, azureOpenAI({ ...azureKey, connector: silent.connector })).stream(unmetered.token, 'azure-4', { ...chat, stream: true }, chunk => quiet.push(chunk));
  assert.equal(quiet.at(-2).error.type, 'gateway_refusal'); assert.equal(unmetered.ledger.receipts()[0].state, 'dispatched');
});

test('Azure OpenAI with an Entra app: client-credentials sign-in at the pinned host, bearer token reused until it nearly expires', async () => {
  let now = 1_800_000_000_000;
  const { calls, connector } = fake(call => call.host === 'login.microsoftonline.com'
    ? { body: { token_type: 'Bearer', expires_in: 3599, access_token: `entra-${calls.length}` } } : openAIReply());
  const tokens = entraTokens({ tenantId: '11111111-2222-3333-4444-555555555555', clientId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', clientSecret: 'entra-test-secret', resolver, connector, clock: () => now });
  const provider = azureOpenAI({ ...azureKey, apiKey: undefined, tokens, connector });
  await provider.complete(request); await provider.complete(request);
  const signIns = calls.filter(call => call.host === 'login.microsoftonline.com');
  assert.equal(signIns.length, 1, 'two calls, one sign-in');
  assert.equal(signIns[0].href, 'https://login.microsoftonline.com/11111111-2222-3333-4444-555555555555/oauth2/v2.0/token');
  assert.deepEqual(signIns[0].body, { grant_type: 'client_credentials', client_id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', client_secret: 'entra-test-secret', scope: 'https://cognitiveservices.azure.com/.default' });
  const chats = calls.filter(call => call.host === 'acme-ai.openai.azure.com');
  assert.deepEqual(chats.map(call => call.headers.authorization), ['Bearer entra-1', 'Bearer entra-1']);
  assert.ok(chats.every(call => call.headers['api-key'] === undefined));
  now += 3_600_000; await provider.complete(request);
  assert.equal(calls.filter(call => call.host === 'login.microsoftonline.com').length, 2, 'a new token once the old one ran out');

  const refused = fake(() => ({ status: 401, body: { error: 'invalid_client', error_description: 'entra-test-secret is wrong' } }));
  const bad = entraTokens({ tenantId: 'contoso.example.com', clientId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', clientSecret: 'entra-test-secret', resolver, connector: refused.connector });
  await assert.rejects(bad, error => { assert.match(error.message, /sign-in refused \(HTTP 401\)/); assert.ok(!error.message.includes('entra-test-secret')); return true; });
  assert.throws(() => entraTokens({ tenantId: 'x', clientId: 'y', clientSecret: 's' }), /invalid Entra app/);
});

const azureEntry = { name: 'azure', kind: 'azure', enabled: true, model: 'gpt-4o-mini', resource: 'acme-ai', deployment: 'chat-mini', apiKeyEnv: 'AZURE_OPENAI_API_KEY',
  price: { inputMicrosPerMillion: 150000, outputMicrosPerMillion: 600000 } };
const entra = { tenantId: '11111111-2222-3333-4444-555555555555', clientId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', clientSecretEnv: 'AZURE_CLIENT_SECRET' };

test('an Azure provider file names a resource, a deployment and one credential reference, never a URL, host or secret', t => {
  assert.doesNotThrow(() => validateProvider(azureEntry));
  const { apiKeyEnv, ...withoutKey } = azureEntry;
  assert.doesNotThrow(() => validateProvider({ ...withoutKey, entra }));
  assert.doesNotThrow(() => validateProvider({ ...azureEntry, apiVersion: '2025-04-01-preview', endpointDomain: 'cognitiveservices.azure.com', maxTokensField: 'max_completion_tokens' }));
  for (const [bad, pattern] of [
    [{ ...azureEntry, url: AZURE_URL }, /come from the resource/], [{ ...azureEntry, hosts: ['acme-ai.openai.azure.com'] }, /come from the resource/],
    [{ ...azureEntry, allowPrivate: true }, /come from the resource/], [{ ...azureEntry, apiKey: 'inline' }, /not a secret/],
    [{ ...withoutKey, entra: { ...entra, clientSecret: 'inline' } }, /not a secret/], [{ ...azureEntry, entra }, /exactly one credential/],
    [withoutKey, /exactly one credential/], [{ ...azureEntry, apiKeyFile: '/etc/key' }, /choose one/], [{ ...azureEntry, apiKeyEnv: 'lower' }, /environment name/],
    [{ ...withoutKey, apiKeyFile: 'relative' }, /absolute/], [{ ...withoutKey, entra: { ...entra, clientSecretFile: '/etc/s' } }, /choose one Entra/],
    [{ ...withoutKey, entra: { ...entra, tenantId: 'not a tenant' } }, /invalid Entra app/], [{ ...azureEntry, resource: 'Acme.evil' }, /invalid Azure/],
    [{ ...azureEntry, deployment: '../x' }, /invalid Azure/], [{ ...azureEntry, apiVersion: 'latest' }, /invalid Azure/], [{ ...azureEntry, endpointDomain: 'evil.example' }, /invalid Azure/],
    [{ ...azureEntry, maxTokensField: 'tokens' }, /output token field/], [{ ...azureEntry, price: undefined }, /priced/],
  ]) assert.throws(() => validateProvider(bad), pattern, JSON.stringify(bad));

  const dir = mkdtempSync(join(tmpdir(), 'sss-azure-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { SSS_PROVIDERS_FILE: join(dir, 'providers.json') };
  saveProviders({ providers: [azureEntry, { ...withoutKey, name: 'azure-entra', entra }], defaults: {} }, env);
  assert.throws(() => providerFor('azure', env), /credential unavailable/);
  assert.equal(typeof providerFor('azure', { ...env, AZURE_OPENAI_API_KEY: 'k' }).chat, 'function');
  assert.throws(() => providerFor('azure-entra', env), /credential unavailable/);
  assert.equal(typeof providerFor('azure-entra', { ...env, AZURE_CLIENT_SECRET: 's' }).complete, 'function');
  assert.doesNotMatch(readFileSync(env.SSS_PROVIDERS_FILE, 'utf8'), /"k"|"s"/);
});

const cohereReply = (usage = { billed_units: { input_tokens: 10, output_tokens: 6 }, tokens: { input_tokens: 30, output_tokens: 6 } }) => ({ body: {
  id: 'c0ffee-1', finish_reason: 'COMPLETE', message: { role: 'assistant', content: [{ type: 'text', text: 'hola' }] }, ...(usage ? { usage } : {}) } });
const cohereConfig = { url: 'https://api.cohere.com/v2/chat', hosts: ['api.cohere.com'], apiKey: 'cohere-test-key', resolver };

test('Cohere v2 chat: request shape, bearer key, pinned host and usage mapped from billed and counted tokens', async () => {
  const { calls, connector } = fake(() => cohereReply());
  const out = await cohere({ ...cohereConfig, connector }).complete(request);
  assert.deepEqual(out, { text: 'hola', usage: { inputTokens: 30, outputTokens: 6 } }, 'the larger of billed and counted tokens');
  assert.equal(calls[0].href, 'https://api.cohere.com/v2/chat'); assert.equal(calls[0].address, PUBLIC);
  assert.equal(calls[0].headers.authorization, 'Bearer cohere-test-key');
  assert.deepEqual(calls[0].body, { model: 'm', messages: [{ role: 'system', content: 'Be brief.' }, { role: 'user', content: 'hello' }], max_tokens: 5, stream: false });
  assert.deepEqual(cohereUsage({ billed_units: { input_tokens: 3, output_tokens: 2 } }), { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 });
  assert.equal(cohereUsage(undefined), undefined);
  assert.equal(cohereUsage({ billed_units: { input_tokens: 3 } }), undefined);
  assert.equal(cohereUsage({ billed_units: { input_tokens: 3, output_tokens: 2 }, tokens: { input_tokens: 'x', output_tokens: 2 } }), undefined, 'one malformed count spoils the usage');
  // The host allowlist is checked before anything is sent.
  const quiet = fake(() => cohereReply());
  await assert.rejects(cohere({ ...cohereConfig, url: 'https://api.cohere.example/v2/chat', connector: quiet.connector }).complete(request), /not allowlisted/);
  assert.equal(quiet.calls.length, 0);
});

test('Cohere refuses a response without usage, and the gateway keeps the hold, plain and streaming', async t => {
  for (const usage of [null, {}, { billed_units: { input_tokens: 1 } }]) {
    const { connector } = fake(() => cohereReply(usage));
    await assert.rejects(cohere({ ...cohereConfig, connector }).complete(request), /invalid provider completion/, JSON.stringify(usage));
  }
  const chat = { model: MODEL, messages: [{ role: 'user', content: 'hi' }], max_tokens: 8, stream: false };
  const held = fixture(); t.after(() => held.store.close());
  const bad = fake(() => cohereReply(null));
  assert.equal((await new ChatGateway(held.ledger, cohere({ ...cohereConfig, connector: bad.connector })).call(held.token, 'co-1', chat)).status, 202);
  assert.equal(held.ledger.receipts()[0].state, 'dispatched');
  const unmetered = fixture(); t.after(() => unmetered.store.close());
  const sent = [];
  await new ChatGateway(unmetered.ledger, cohere({ ...cohereConfig, connector: bad.connector })).stream(unmetered.token, 'co-2', { ...chat, stream: true }, chunk => sent.push(chunk));
  assert.equal(sent.at(-2).error.type, 'gateway_refusal'); assert.equal(unmetered.ledger.receipts()[0].state, 'dispatched');

  const settled = fixture(); t.after(() => settled.store.close());
  const good = fake(call => { assert.equal(call.body.stream, false, 'a stream is one ordinary request, replayed'); return cohereReply(); });
  const chunks = [];
  await new ChatGateway(settled.ledger, cohere({ ...cohereConfig, connector: good.connector })).stream(settled.token, 'co-3', { ...chat, stream: true }, chunk => chunks.push(chunk));
  assert.equal(chunks.at(-1), '[DONE]'); assert.equal(chunks[0].choices[0].delta.content, 'hola');
  assert.equal(settled.ledger.receipts()[0].state, 'settled');
  assert.deepEqual(JSON.parse(settled.ledger.receipts()[0].usage), { input_tokens: 30, output_tokens: 6 });
});

test('Cohere tool calls translate both ways: tools, tool choice, tool results and finish reasons', () => {
  const tools = [{ type: 'function', function: { name: 'write_file', description: 'write a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } } },
    { type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }];
  const body = toCohere({ model: 'command-a', max_tokens: 64, tools, tool_choice: 'required', messages: [
    { role: 'system', content: 'Be brief.' }, { role: 'user', content: 'make a page' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'write_file', arguments: '{"path":"a.html"}' } }] },
    { role: 'tool', tool_call_id: 'call_1', content: 'done' }] });
  assert.deepEqual(body.messages, [{ role: 'system', content: 'Be brief.' }, { role: 'user', content: 'make a page' },
    { role: 'assistant', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'write_file', arguments: '{"path":"a.html"}' } }] },
    { role: 'tool', tool_call_id: 'call_1', content: 'done' }]);
  assert.equal(body.tool_choice, 'REQUIRED'); assert.equal(body.tools.length, 2); assert.equal(body.tools[1].function.description, 'read_file');
  const named = toCohere({ model: 'c', messages: [{ role: 'user', content: 'x' }], tools, tool_choice: { type: 'function', function: { name: 'read_file' } } });
  assert.deepEqual(named.tools.map(tool => tool.function.name), ['read_file']); assert.equal(named.tool_choice, 'REQUIRED');
  const none = toCohere({ model: 'c', messages: [{ role: 'user', content: 'x' }], tools, tool_choice: 'none' });
  assert.equal(none.tools, undefined); assert.equal(none.tool_choice, undefined);
  assert.equal(toCohere({ model: 'c', messages: [{ role: 'user', content: 'x' }], tools }).tool_choice, undefined, 'auto is Cohere\'s default');
  assert.equal(toCohere({ model: 'c', messages: [{ role: 'user', content: 'x' }], functions: [{ name: 'f', parameters: { type: 'object' } }] }).tools[0].function.name, 'f');

  const reply = fromCohere({ id: 'r1', finish_reason: 'TOOL_CALL', message: { role: 'assistant', tool_plan: 'I will write it.',
    tool_calls: [{ id: 'tc_1', type: 'function', function: { name: 'write_file', arguments: '{"path":"b.html"}' } }] }, usage: { billed_units: { input_tokens: 5, output_tokens: 7 } } }, 'command-a');
  assert.equal(reply.choices[0].finish_reason, 'tool_calls'); assert.equal(reply.choices[0].message.content, null);
  assert.deepEqual(reply.choices[0].message.tool_calls, [{ id: 'tc_1', type: 'function', function: { name: 'write_file', arguments: '{"path":"b.html"}' } }]);
  assert.deepEqual(reply.usage, { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 });
  assert.equal(fromCohere({ finish_reason: 'MAX_TOKENS', message: { content: [{ type: 'text', text: 'cut' }] } }, 'c').choices[0].finish_reason, 'length');
  assert.equal(fromCohere({ finish_reason: 'MAX_TOKENS', message: {} }, 'c').usage, undefined);
});

test('Gemini meters thinking tokens as output, and a malformed thinking count is no usage', async () => {
  const reply = meta => fake(() => ({ body: { candidates: [{ content: { parts: [{ text: 'g' }] } }], usageMetadata: meta } }));
  const config = { url: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent', hosts: ['generativelanguage.googleapis.com'], apiKey: 'k', resolver };
  const thinking = reply({ promptTokenCount: 4, candidatesTokenCount: 3, thoughtsTokenCount: 20 });
  assert.deepEqual((await geminiGenerateContent({ ...config, connector: thinking.connector }).complete(request)).usage, { inputTokens: 4, outputTokens: 23 });
  assert.equal(thinking.calls[0].headers['x-goog-api-key'], 'k');
  assert.deepEqual((await geminiGenerateContent({ ...config, connector: reply({ promptTokenCount: 4, candidatesTokenCount: 3 }).connector }).complete(request)).usage, { inputTokens: 4, outputTokens: 3 });
  await assert.rejects(geminiGenerateContent({ ...config, connector: reply({ promptTokenCount: 4, candidatesTokenCount: 3, thoughtsTokenCount: -1 }).connector }).complete(request), /invalid provider completion/);
});

const NAMES = ['openai', 'azure-openai', 'anthropic', 'gemini', 'vertex', 'bedrock', 'mistral', 'groq', 'openrouter', 'together', 'deepseek', 'xai', 'cohere', 'fireworks', 'perplexity', 'ollama', 'vllm', 'lmstudio', 'llamacpp'];
const price = { inputMicrosPerMillion: 1000, outputMicrosPerMillion: 2000 };
const optionsFor = id => ({ model: id === 'gemini' ? 'gemini-2.5-flash' : `${id}-model`, price,
  ...(id === 'azure-openai' ? { resource: 'acme-ai', deployment: 'chat-mini' } : {}),
  ...(id === 'vertex' ? { project: 'example-project', location: 'us-central1', serviceAccountFile: '/etc/sss/sa.json' } : {}),
  ...(id === 'bedrock' ? { region: 'us-east-1', model: 'amazon.nova-lite-v1:0' } : {}) });

test('every preset round-trips through config validation, the providers file and back', t => {
  assert.deepEqual(PRESETS.map(preset => preset.id), NAMES);
  const dir = mkdtempSync(join(tmpdir(), 'sss-presets-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { SSS_PROVIDERS_FILE: join(dir, 'providers.json') };
  const entries = NAMES.map(id => validateProvider(buildFromPreset(id, optionsFor(id))));
  saveProviders({ providers: entries, defaults: {} }, env);
  assert.deepEqual(readProviders(env).providers, entries);
  for (const entry of entries) {
    const preset = PRESETS.find(item => item.id === entry.preset);
    assert.equal(entry.kind, preset.kind); assert.equal(entry.enabled, true); assert.deepEqual(entry.price, price, 'the price is the one the operator gave');
    if (preset.local) { assert.equal(entry.allowPrivate, true); assert.deepEqual(entry.hosts, ['127.0.0.1']); assert.equal(entry.url, `http://127.0.0.1:${preset.port}/v1/chat/completions`); }
    else if (entry.url) {
      assert.equal(entry.allowPrivate, undefined); assert.equal(new URL(entry.url).protocol, 'https:');
      assert.deepEqual(entry.hosts, [new URL(entry.url).hostname], `${entry.name} pins exactly its URL's host`);
      assert.ok(entry.apiKeyEnv, `${entry.name} reads its key from a named variable by default`);
    }
  }
  // No preset carries a price, anywhere.
  for (const preset of PRESETS) assert.doesNotMatch(JSON.stringify(preset), /"price"|Micros|\d+\s*(micro|\$)/i);
  for (const line of describePresets()) assert.doesNotMatch(JSON.stringify(line), /\d+\s*(micro|\$)/i);
  assert.equal(buildFromPreset('ollama', { model: 'llama3', price, host: '::1', port: 9000 }).url, 'http://[::1]:9000/v1/chat/completions');
  assert.doesNotThrow(() => validateProvider(buildFromPreset('ollama', { model: 'llama3', price, host: '::1', port: 9000 })));
  assert.doesNotThrow(() => validateProvider(buildFromPreset('vertex', { model: 'gemini-2.5-flash', price, apiKeyEnv: 'VERTEX_API_KEY' })));
  assert.doesNotThrow(() => validateProvider(buildFromPreset('azure-openai', { ...optionsFor('azure-openai'), entra })));
  assert.throws(() => buildFromPreset('azure-openai', { ...optionsFor('azure-openai'), entra, apiKeyEnv: 'AZURE_OPENAI_API_KEY' }), /exactly one credential/);
});

test('a remote preset is refused without reviewed nonzero prices, and only a local preset may be priced at zero', () => {
  for (const id of NAMES) {
    assert.throws(() => buildFromPreset(id, { ...optionsFor(id), price: undefined }), /carries no prices/, id);
    const zero = { ...optionsFor(id), price: { inputMicrosPerMillion: 0, outputMicrosPerMillion: 0 } };
    const local = PRESETS.find(preset => preset.id === id).local;
    if (local) assert.doesNotThrow(() => validateProvider(buildFromPreset(id, zero)), id);
    else {
      assert.throws(() => validateProvider(buildFromPreset(id, zero)), /nonzero prices/, id);
      assert.throws(() => validateProvider(buildFromPreset(id, { ...optionsFor(id), price: { inputMicrosPerMillion: 5, outputMicrosPerMillion: 0 } })), /nonzero prices/, id);
    }
  }
});

test('a preset entry is held to its pinned URL and hosts, and a local preset needs allowPrivate', () => {
  const groq = validateProvider(buildFromPreset('groq', optionsFor('groq')));
  for (const [bad, pattern] of [
    [{ ...groq, url: 'https://api.groq.com.evil.example/openai/v1/chat/completions', hosts: ['api.groq.com.evil.example'] }, /does not match/],
    [{ ...groq, hosts: ['api.groq.com', 'evil.example'] }, /does not match/], [{ ...groq, url: 'https://api.groq.com/other' }, /does not match/],
    [{ ...groq, allowPrivate: true }, /never reaches private/], [{ ...groq, kind: 'webhook' }, /does not match/],
    [{ ...groq, preset: 'nope' }, /unknown provider preset/], [{ ...groq, apiKeyEnv: undefined }, /API key reference/],
  ]) assert.throws(() => validateProvider(bad), pattern, JSON.stringify(bad));
  const gemini = validateProvider(buildFromPreset('gemini', optionsFor('gemini')));
  assert.throws(() => validateProvider({ ...gemini, model: 'gemini-2.5-pro' }), /does not match/, 'the URL follows the model');
  assert.throws(() => buildFromPreset('gemini', { ...optionsFor('gemini'), model: '../evil' }), /invalid Gemini model/);
  const ollama = validateProvider(buildFromPreset('ollama', optionsFor('ollama')));
  assert.throws(() => validateProvider({ ...ollama, allowPrivate: undefined }), /requires allowPrivate/);
  assert.throws(() => validateProvider({ ...ollama, hosts: ['127.0.0.1', 'evil.example'] }), /does not match/);
  assert.throws(() => validateProvider({ ...ollama, url: 'http://127.0.0.1:11434/api/chat' }), /does not match/);
  assert.throws(() => buildFromPreset('ollama', { ...optionsFor('ollama'), host: 'a b' }), /invalid local host/);
  const vertexEntry = validateProvider(buildFromPreset('vertex', optionsFor('vertex')));
  assert.throws(() => validateProvider({ ...vertexEntry, url: 'https://evil.example/v1/chat/completions', hosts: ['evil.example'] }), /does not match/);
  assert.throws(() => checkPreset({ ...validateProvider(buildFromPreset('bedrock', optionsFor('bedrock'))), hosts: ['evil.example'] }), /does not match/);
});

test('every HTTP preset sends its documented request shape only to its pinned host', async () => {
  const replies = { openai: openAIReply(), azure: openAIReply(), cohere: cohereReply(),
    anthropic: { body: { content: [{ type: 'text', text: 'a' }], usage: { input_tokens: 2, output_tokens: 1 } } },
    gemini: { body: { candidates: [{ content: { parts: [{ text: 'g' }] } }], usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1 } } } };
  for (const id of NAMES.filter(name => !['vertex', 'bedrock'].includes(name))) {
    const entry = validateProvider(buildFromPreset(id, optionsFor(id)));
    const { calls, connector } = fake(() => replies[entry.kind]);
    const out = await adapters[entry.kind]({ ...entry, apiKey: 'preset-test-key', resolver, connector }).complete({ ...request, model: entry.model });
    assert.ok(Number.isSafeInteger(out.usage.inputTokens) && Number.isSafeInteger(out.usage.outputTokens), id);
    assert.equal(calls.length, 1, id);
    const expected = entry.kind === 'azure' ? 'acme-ai.openai.azure.com' : entry.hosts[0];
    assert.equal(calls[0].host, expected, `${id} dialed only its pinned host`);
    assert.equal(calls[0].address, PRESETS.find(preset => preset.id === id).local ? '127.0.0.1' : PUBLIC, id);
    const headers = calls[0].headers;
    if (entry.kind === 'openai' || entry.kind === 'cohere') assert.equal(headers.authorization, 'Bearer preset-test-key', id);
    if (entry.kind === 'azure') assert.equal(headers['api-key'], 'preset-test-key');
    if (entry.kind === 'anthropic') { assert.equal(headers['x-api-key'], 'preset-test-key'); assert.equal(headers['anthropic-version'], '2023-06-01'); }
    if (entry.kind === 'gemini') assert.equal(headers['x-goog-api-key'], 'preset-test-key');
    if (entry.kind === 'openai') assert.equal(calls[0].body[id === 'openai' ? 'max_completion_tokens' : 'max_tokens'], 5, id);
  }
  // A remote preset whose host resolves to a private address is refused before sending.
  const entry = validateProvider(buildFromPreset('mistral', optionsFor('mistral')));
  const quiet = fake(() => openAIReply());
  await assert.rejects(openAICompatible({ ...entry, apiKey: 'k', resolver: async () => [{ address: '169.254.169.254' }], connector: quiet.connector }).complete(request), /private provider address refused/);
  assert.equal(quiet.calls.length, 0);
});

test('provider add --preset fills the entry, refuses missing or zero remote prices and a key on the command line', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'sss-preset-cli-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { SSS_PROVIDERS_FILE: join(dir, 'providers.json'), SSS_DB: join(dir, 'db.sqlite') };
  await cli(['init', '--id', 'admin'], env, () => {});
  const lines = [];
  const add = (...flags) => cli(['provider', 'add', ...flags], env, line => lines.push(line));
  await assert.rejects(add('--preset', 'groq', '--model', 'llama-3.3-70b-versatile'), /carries no prices/);
  await assert.rejects(add('--preset', 'groq', '--model', 'llama-3.3-70b-versatile', '--input-price', '0', '--output-price', '0'), /nonzero prices/);
  await assert.rejects(add('--preset', 'groq', '--model', 'm', '--input-price', '590000'), /both --input-price and --output-price/);
  await assert.rejects(add('--preset', 'groq', '--model', 'm', '--input-price', '1.5', '--output-price', '2'), /whole micro-dollars/);
  await assert.rejects(add('--preset', 'groq', '--model', 'm', '--input-price', '1', '--output-price', '2', '--api-key', 'gsk-secret'), /command line/);
  await assert.rejects(add('--preset', 'nope', '--model', 'm', '--input-price', '1', '--output-price', '2'), /unknown provider preset/);
  await assert.rejects(add('--preset', 'groq', '--file', '/dev/null'), /not both/);
  await add('--preset', 'groq', '--model', 'llama-3.3-70b-versatile', '--input-price', '590000', '--output-price', '790000', '--default-org', 'acme');
  await add('--preset', 'ollama', '--name', 'local', '--model', 'llama3.2', '--input-price', '0', '--output-price', '0');
  await add('--preset', 'azure-openai', '--model', 'gpt-4o-mini', '--resource', 'acme-ai', '--deployment', 'chat-mini', '--input-price', '150000', '--output-price', '600000',
    '--entra-tenant', entra.tenantId, '--entra-client', entra.clientId, '--client-secret-env', 'AZURE_CLIENT_SECRET', '--disabled');
  await assert.rejects(add('--preset', 'azure-openai', '--name', 'az2', '--model', 'g', '--resource', 'acme-ai', '--deployment', 'd', '--input-price', '1', '--output-price', '1',
    '--entra-tenant', entra.tenantId, '--entra-client', entra.clientId), /choose one Entra client secret/);
  const saved = readProviders(env);
  assert.deepEqual(saved.providers[0], { name: 'groq', kind: 'openai', preset: 'groq', enabled: true, price: { inputMicrosPerMillion: 590000, outputMicrosPerMillion: 790000 },
    model: 'llama-3.3-70b-versatile', url: 'https://api.groq.com/openai/v1/chat/completions', hosts: ['api.groq.com'], apiKeyEnv: 'GROQ_API_KEY' });
  assert.equal(saved.providers[1].allowPrivate, true); assert.equal(saved.providers[1].url, 'http://127.0.0.1:11434/v1/chat/completions');
  assert.deepEqual(saved.providers[2].entra, entra); assert.equal(saved.providers[2].enabled, false);
  assert.equal(saved.defaults.acme, 'groq');
  assert.equal(saved.providers.length, 3);
  const listed = [];
  await cli(['provider', 'list', '--presets'], {}, line => listed.push(JSON.parse(line)));
  assert.deepEqual(listed.map(line => line.preset), NAMES);
  assert.ok(listed.filter(line => line.local).every(line => line.allowPrivate === true && line.prices.includes('zero is allowed')));
  chmodSync(env.SSS_PROVIDERS_FILE, 0o600);
});
