// Cohere's v2 Chat API behind the same complete() and chat() seams as the other adapters.
// The gateway speaks OpenAI-shaped chat; this translates it to Cohere's request and Cohere's
// answer back, including tool definitions, tool calls and tool results. A streamed request is
// answered by one ordinary request replayed as chunks, so usage always arrives on the last chunk.
import { randomBytes } from 'node:crypto';
import { jsonRequest } from './safe-http.js';
import { validateCompletion } from './index.js';
import { chunksOf } from './gemini-native.js';

const asText = value => typeof value === 'string' ? value : Array.isArray(value) ? value.map(part => typeof part === 'string' ? part : part?.text ?? '').join('') : '';

// Cohere reports two counts: `billed_units` (what it bills) and `tokens` (everything the model saw, including its own
// prompt template). The meter takes the larger of each, so a cap is never settled below what was billed.
// Neither present, or either malformed, is no usage: the caller refuses it or keeps the hold.
export function cohereUsage(usage) {
  const parts = [usage?.billed_units, usage?.tokens].filter(part => part && typeof part === 'object');
  if (!parts.length || !parts.every(part => Number.isSafeInteger(part.input_tokens) && Number.isSafeInteger(part.output_tokens))) return undefined;
  const prompt = Math.max(...parts.map(part => part.input_tokens)); const completion = Math.max(...parts.map(part => part.output_tokens));
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion };
}

// OpenAI chat request -> Cohere v2 chat request.
export function toCohere(request) {
  const messages = [];
  for (const message of request.messages || []) {
    if (message.role === 'system') messages.push({ role: 'system', content: asText(message.content) });
    else if (message.role === 'tool') messages.push({ role: 'tool', tool_call_id: message.tool_call_id, content: asText(message.content) || ' ' });
    else if (message.role === 'assistant') {
      const calls = (message.tool_calls || []).map(call => ({ id: call.id, type: 'function', function: { name: call.function?.name, arguments: call.function?.arguments || '{}' } }));
      const text = asText(message.content);
      messages.push({ role: 'assistant', ...(text ? { content: text } : {}), ...(calls.length ? { tool_calls: calls } : {}) });
    } else messages.push({ role: 'user', content: asText(message.content) || ' ' });
  }
  const legacy = (request.functions || []).map(fn => ({ type: 'function', function: fn }));
  let tools = [...(request.tools || []), ...legacy].filter(tool => tool?.type === 'function' && tool.function?.name)
    .map(tool => ({ type: 'function', function: { name: tool.function.name, description: tool.function.description || tool.function.name, parameters: tool.function.parameters || { type: 'object', properties: {} } } }));
  // Cohere has no "this one function" choice: offer only that function and require a call.
  const choice = request.tool_choice ?? (request.function_call && typeof request.function_call === 'object' ? { type: 'function', function: request.function_call } : request.function_call);
  const named = choice && typeof choice === 'object' ? choice.function?.name : null;
  if (named) tools = tools.filter(tool => tool.function.name === named);
  const mode = choice === 'none' ? 'NONE' : choice === 'required' || named ? 'REQUIRED' : null;
  return { model: request.model, messages, max_tokens: request.max_tokens ?? request.maxOutputTokens, stream: false,
    // "none" offers no tools at all, which is how Cohere is kept from calling one.
    ...(tools.length && mode !== 'NONE' ? { tools } : {}), ...(tools.length && mode === 'REQUIRED' ? { tool_choice: mode } : {}) };
}

// Cohere v2 chat response -> OpenAI chat completion. Missing usage stays missing.
export function fromCohere(data, model) {
  const message = data?.message || {};
  const text = asText(message.content);
  const calls = (message.tool_calls || []).filter(call => call?.function?.name).map(call => ({ id: call.id || `call_${randomBytes(9).toString('base64url')}`, type: 'function',
    function: { name: call.function.name, arguments: typeof call.function.arguments === 'string' ? call.function.arguments : JSON.stringify(call.function.arguments ?? {}) } }));
  const finish = calls.length || data?.finish_reason === 'TOOL_CALL' ? 'tool_calls' : data?.finish_reason === 'MAX_TOKENS' ? 'length' : 'stop';
  const usage = cohereUsage(data?.usage);
  return { id: `chatcmpl-${typeof data?.id === 'string' ? data.id.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 48) : randomBytes(6).toString('hex')}`, object: 'chat.completion', model,
    choices: [{ index: 0, message: { role: 'assistant', content: text || null, ...(calls.length ? { tool_calls: calls } : {}) }, finish_reason: finish }], ...(usage ? { usage } : {}) };
}

export function cohereChat(config) {
  const headers = { authorization: `Bearer ${config.apiKey}` };
  const send = async request => fromCohere(await jsonRequest(config.url, { ...config, headers, body: toCohere(request), signal: request.signal }), request.model);
  return {
    async complete(request) {
      const completion = await send({ model: request.model, messages: [...(request.system ? [{ role: 'system', content: request.system }] : []), ...request.messages], max_tokens: request.maxOutputTokens, signal: request.signal });
      return validateCompletion({ text: completion.choices[0].message.content || '', usage: { inputTokens: completion.usage?.prompt_tokens, outputTokens: completion.usage?.completion_tokens } });
    },
    async chat(request) {
      const completion = await send(request);
      return request.stream ? (async function* () { yield* chunksOf(completion); })() : completion;
    },
  };
}
