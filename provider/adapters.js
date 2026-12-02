import { spawn } from 'node:child_process';
import { jsonRequest, resolvePinned, pinnedFetch } from './safe-http.js';
import { validateCompletion } from './index.js';
import { bedrockConverse } from './bedrock.js';
import { vertexHost, vertexUrl, vertexGenerateContentUrl } from './vertex.js';
import { geminiNative } from './gemini-native.js';
import { azureHost, azureUrl } from './azure.js';
import { cohereChat } from './cohere.js';
import { chatToAnthropicRequest, anthropicToChatResult, anthropicEventsToChunks } from '../gateway/anthropic.js';

const auth = config => config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {};
// A provider whose token is short-lived supplies getAuthorization() instead of a fixed key.
// A provider with its own header scheme (Azure's api-key) supplies headersFor() instead.
const authFor = async config => config.headersFor ? config.headersFor()
  : config.getAuthorization ? { authorization: `Bearer ${await config.getAuthorization()}` } : auth(config);
// Newer OpenAI models take max_completion_tokens and refuse max_tokens; most compatible servers take max_tokens.
const outputLimit = (config, value) => ({ [config.maxTokensField === 'max_completion_tokens' ? 'max_completion_tokens' : 'max_tokens']: value });
const text = value => typeof value === 'string' ? value : value?.map?.(part => part.text || '').join('') || '';
const usage = (value, input = 'prompt_tokens', output = 'completion_tokens') => ({ inputTokens: value?.[input], outputTokens: value?.[output] });
export function openAICompatible(config) { return { async complete(request) {
  const data = await jsonRequest(config.url, { ...config, headers: await authFor(config), body: { model: request.model, messages: [
    ...(request.system ? [{ role: 'system', content: request.system }] : []), ...request.messages], ...outputLimit(config, request.maxOutputTokens) }, signal: request.signal });
  return validateCompletion({ text: text(data.choices?.[0]?.message?.content), usage: usage(data.usage) });
}, async chat(request) {
  const body = { model: request.model, messages: request.messages, tools: request.tools,
    tool_choice: request.tool_choice, functions: request.functions, function_call: request.function_call,
    ...outputLimit(config, request.max_tokens), stream: request.stream,
    // Ask the provider to report usage on the final stream chunk, so the hold can settle.
    ...(request.stream ? { stream_options: { include_usage: true } } : {}) };
  if (!request.stream) return jsonRequest(config.url, { ...config, headers: await authFor(config), body, signal: request.signal });
  const pin = await resolvePinned(config.url, config);
  const encoded = JSON.stringify(body);
  if (Buffer.byteLength(encoded) > (config.requestBytes || 128 * 1024)) throw Error('provider request byte limit');
  const signal = AbortSignal.any([request.signal || new AbortController().signal, AbortSignal.timeout(config.timeoutMs || 10_000)]);
  const response = await (config.connector || pinnedFetch)(pin.url, { address: pin.address, family: pin.family, method: 'POST', signal,
    headers: { accept: 'text/event-stream', 'content-type': 'application/json', ...(await authFor(config)) }, body: encoded });
  if (!response.ok || !response.body) throw Error(`provider HTTP ${response.status}`);
  return (async function* () {
    const reader = response.body.getReader(); const decoder = new TextDecoder(); let pending = ''; let bytes = 0;
    while (true) {
      const { done, value } = await reader.read(); if (done) break;
      bytes += value.length; if (bytes > (config.responseBytes || 128 * 1024)) { await reader.cancel(); throw Error('provider response byte limit'); }
      pending += decoder.decode(value, { stream: true }); let boundary;
      while ((boundary = pending.indexOf('\n\n')) >= 0) {
        const event = pending.slice(0, boundary); pending = pending.slice(boundary + 2);
        const data = event.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trim()).join('');
        if (!data) continue; if (data === '[DONE]') return;
        try { yield JSON.parse(data); } catch { throw Error('provider returned malformed SSE'); }
      }
    }
  })();
} }; }
export function anthropicMessages(config) {
  const headers = { 'x-api-key': config.apiKey, 'anthropic-version': '2023-06-01' };
  return { async complete(request) {
    const data = await jsonRequest(config.url, { ...config, headers, body: { model: request.model, system: request.system, messages: request.messages, max_tokens: request.maxOutputTokens }, signal: request.signal });
    return validateCompletion({ text: text(data.content), usage: usage(data.usage, 'input_tokens', 'output_tokens') });
  }, async chat(request) {
    // Tool-capable chat for agents: the gateway's OpenAI-shaped request is translated to Anthropic's Messages API and back.
    const body = chatToAnthropicRequest(request);
    if (!request.stream) return anthropicToChatResult(await jsonRequest(config.url, { ...config, headers, body, signal: request.signal }));
    const pin = await resolvePinned(config.url, config);
    const encoded = JSON.stringify(body);
    if (Buffer.byteLength(encoded) > (config.requestBytes || 128 * 1024)) throw Error('provider request byte limit');
    const signal = AbortSignal.any([request.signal || new AbortController().signal, AbortSignal.timeout(config.timeoutMs || 10_000)]);
    const response = await pinnedFetch(pin.url, { address: pin.address, family: pin.family, method: 'POST', signal, headers: { accept: 'text/event-stream', 'content-type': 'application/json', ...headers }, body: encoded });
    if (!response.ok || !response.body) throw Error(`provider HTTP ${response.status}`);
    return anthropicEventsToChunks((async function* () {
      const reader = response.body.getReader(); const decoder = new TextDecoder(); let pending = ''; let bytes = 0;
      while (true) {
        const { done, value } = await reader.read(); if (done) break;
        bytes += value.length; if (bytes > (config.responseBytes || 128 * 1024)) { await reader.cancel(); throw Error('provider response byte limit'); }
        pending += decoder.decode(value, { stream: true }); let boundary;
        while ((boundary = pending.indexOf('\n\n')) >= 0) {
          const block = pending.slice(0, boundary); pending = pending.slice(boundary + 2);
          const data = block.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trim()).join('');
          if (!data) continue;
          try { yield JSON.parse(data); } catch { throw Error('provider returned malformed SSE'); }
        }
      }
    })());
  } };
}
// Thinking tokens are billed as output, so they are metered as output. Absent or malformed counts stay invalid.
const geminiUsage = meta => ({ inputTokens: meta?.promptTokenCount,
  outputTokens: meta?.thoughtsTokenCount === undefined || !Number.isSafeInteger(meta?.candidatesTokenCount) ? meta?.candidatesTokenCount
    : Number.isSafeInteger(meta.thoughtsTokenCount) && meta.thoughtsTokenCount >= 0 ? meta.candidatesTokenCount + meta.thoughtsTokenCount : undefined });
export function geminiGenerateContent(config) { return { async complete(request) {
  const data = await jsonRequest(config.url, { ...config, headers: config.apiKey ? { 'x-goog-api-key': config.apiKey } : {}, body: { system_instruction: request.system ? { parts: [{ text: request.system }] } : undefined, contents: request.messages.map(message => ({ role: message.role === 'assistant' ? 'model' : 'user', parts: [{ text: message.content }] })), generationConfig: { maxOutputTokens: request.maxOutputTokens } }, signal: request.signal });
  return validateCompletion({ text: text(data.candidates?.[0]?.content?.parts), usage: geminiUsage(data.usageMetadata) });
} }; }
export function webhook(config) { return { async complete(request) {
  const data = await jsonRequest(config.url, { ...config, headers: auth(config), body: request, signal: request.signal });
  return validateCompletion(data);
} }; }
export function localCommand(config) { return { async complete(request) {
  if (!Array.isArray(config.command) || !config.command.length || !config.command.every(part => typeof part === 'string' && part)) throw Error('local command required');
  const cap = config.responseBytes || 128 * 1024; const timeout = config.timeoutMs || 10_000;
  if (request.signal?.aborted) throw Error('local command aborted');
  return await new Promise((resolve, reject) => {
    let done = false; let output = Buffer.alloc(0); let stderr = Buffer.alloc(0);
    const finish = (error, value) => { if (done) return; done = true; clearTimeout(timer); request.signal?.removeEventListener('abort', abort); error ? reject(error) : resolve(value); };
    const child = spawn(config.command[0], config.command.slice(1), { stdio: ['pipe', 'pipe', 'pipe'], shell: false,
      // An org's executable gets a minimal environment, never the server's API keys or other secrets.
      env: { PATH: process.env.PATH || '/usr/bin:/bin' } });
    const abort = () => { child.kill('SIGKILL'); finish(Error('local command aborted')); };
    const timer = setTimeout(() => { child.kill('SIGKILL'); finish(Error('local command timeout')); }, timeout);
    const collect = (chunk, stream) => {
      const next = Buffer.concat([stream, chunk]);
      if (next.length > cap) { child.kill('SIGKILL'); finish(Error('local command output limit')); return stream; }
      return next;
    };
    request.signal?.addEventListener('abort', abort, { once: true });
    child.stdout.on('data', chunk => { output = collect(chunk, output); });
    child.stderr.on('data', chunk => { stderr = collect(chunk, stderr); });
    child.on('error', () => finish(Error('local command failed')));
    child.on('close', code => {
      if (code !== 0) return finish(Error('local command failed'));
      try { finish(null, validateCompletion(JSON.parse(output.toString('utf8')))); }
      catch { finish(Error('local command returned malformed JSON')); }
    });
    child.stdin.end(JSON.stringify(request));
  });
} }; }
export function bedrock(config) {
  const adapter = bedrockConverse({ region: config.region, modelId: config.modelId, credentials: config.credentials });
  return { async complete(request) {
    const response = await adapter.chat({ model: request.model, messages: [
      ...(request.system ? [{ role: 'system', content: request.system }] : []), ...request.messages],
    max_tokens: request.maxOutputTokens, signal: request.signal });
    return validateCompletion({ text: text(response.choices?.[0]?.message?.content), usage: usage(response.usage) });
  }, chat: adapter.chat };
}
// Vertex with an API key (express mode) uses the native endpoint. Vertex with a service account uses the OpenAI-compatible one.
export function vertex(config) {
  if (config.apiKey && !config.tokens) {
    if (config.project && config.location) return geminiNative({ ...config, host: vertexHost(config), hostForModel: model => {
      const location = /^gemini-4(?:\.|-)/.test(String(model).replace(/^(google|vertex)\//, '')) ? 'global' : config.location;
      return vertexHost({ location });
    }, urlForModel: model => {
      // Gemini 4 express mode is global even when a provider's older model used a regional location.
      const location = /^gemini-4(?:\.|-)/.test(String(model).replace(/^(google|vertex)\//, '')) ? 'global' : config.location;
      return vertexGenerateContentUrl({ ...config, location, model });
    } });
    return geminiNative(config);
  }
  return openAICompatible({ ...config, url: config.url || vertexUrl(config), hosts: config.hosts || [vertexHost(config)], getAuthorization: config.tokens });
}
// Azure OpenAI is OpenAI's chat format on a deployment URL. The URL and its one host are always derived from the
// resource and deployment, never taken from the config. It signs in with the resource's api-key, or with an Entra
// token from `tokens()` when an Entra app is configured.
export function azureOpenAI(config) {
  const url = azureUrl(config); const hosts = [azureHost(config)];
  if (typeof config.tokens !== 'function' && (typeof config.apiKey !== 'string' || !config.apiKey)) throw Error('Azure OpenAI credential unavailable');
  const headersFor = typeof config.tokens === 'function' ? async () => ({ authorization: `Bearer ${await config.tokens()}` }) : async () => ({ 'api-key': config.apiKey });
  const { getAuthorization: _ignored, ...rest } = config;
  return openAICompatible({ ...rest, url, hosts, allowPrivate: false, headersFor });
}
export const cohere = cohereChat;
export const adapters = Object.freeze({ vertex, openai: openAICompatible, anthropic: anthropicMessages, gemini: geminiGenerateContent, webhook, command: localCommand, bedrock, azure: azureOpenAI, cohere: cohereChat });
