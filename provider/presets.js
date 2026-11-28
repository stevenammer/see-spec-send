// A catalog of well-known providers. A preset fills in the adapter kind, the URL, the pinned host list
// and the request shape, so an operator only names the model, the credential reference and the prices.
// Presets never carry prices: list prices change, differ by contract and region, and a cap is only as
// honest as the price it was given. A remote preset is refused without reviewed nonzero prices.
// Zero is how an organization declares a local model, so only local presets may be priced at zero.
import { AZURE_API_VERSION } from './azure.js';

const GEMINI_HOST = 'generativelanguage.googleapis.com';
const GEMINI_MODEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const geminiUrl = model => {
  if (typeof model !== 'string' || !GEMINI_MODEL.test(model)) throw Error('invalid Gemini model name');
  return `https://${GEMINI_HOST}/v1beta/models/${model}:generateContent`;
};
const OPENAI_SHAPE = 'OpenAI chat completions, Bearer key';
const remote = (id, label, kind, url, keyEnv, extra = {}) => Object.freeze({ id, label, kind, local: false, url, hosts: Object.freeze([new URL(url).hostname]), keyEnv, shape: OPENAI_SHAPE, ...extra });
const local = (id, label, port) => Object.freeze({ id, label, kind: 'openai', local: true, port, path: '/v1/chat/completions', shape: 'OpenAI chat completions on a local server, no key by default' });

export const PRESETS = Object.freeze([
  remote('openai', 'OpenAI', 'openai', 'https://api.openai.com/v1/chat/completions', 'OPENAI_API_KEY', { maxTokensField: 'max_completion_tokens', shape: 'OpenAI chat completions, Bearer key, max_completion_tokens' }),
  Object.freeze({ id: 'azure-openai', label: 'Azure OpenAI', kind: 'azure', local: false, keyEnv: 'AZURE_OPENAI_API_KEY',
    url: `https://{resource}.openai.azure.com/openai/deployments/{deployment}/chat/completions?api-version=${AZURE_API_VERSION}`, hosts: Object.freeze(['{resource}.openai.azure.com']),
    needs: Object.freeze(['--resource', '--deployment']), shape: 'OpenAI chat completions on a deployment URL with api-version; api-key header, or an Entra client-credentials token' }),
  remote('anthropic', 'Anthropic', 'anthropic', 'https://api.anthropic.com/v1/messages', 'ANTHROPIC_API_KEY', { shape: 'Anthropic Messages, x-api-key' }),
  Object.freeze({ id: 'gemini', label: 'Google Gemini (AI Studio)', kind: 'gemini', local: false, urlFor: geminiUrl, url: `https://${GEMINI_HOST}/v1beta/models/{model}:generateContent`,
    hosts: Object.freeze([GEMINI_HOST]), keyEnv: 'GEMINI_API_KEY', shape: 'Gemini generateContent, x-goog-api-key (text only, no chat proxy)' }),
  Object.freeze({ id: 'vertex', label: 'Google Vertex AI', kind: 'vertex', local: false, url: 'https://{location}-aiplatform.googleapis.com/... (derived)', hosts: Object.freeze(['{location}-aiplatform.googleapis.com']),
    needs: Object.freeze(['--project', '--location', '--service-account-file']), shape: 'OpenAI-compatible endpoint with a service-account token, or generateContent with an express-mode key (--key-env)' }),
  Object.freeze({ id: 'bedrock', label: 'AWS Bedrock', kind: 'bedrock', local: false, url: 'https://bedrock-runtime.{region}.amazonaws.com/model/{model}/converse', hosts: Object.freeze(['bedrock-runtime.{region}.amazonaws.com']),
    needs: Object.freeze(['--region']), shape: 'Bedrock Converse, SigV4 signed from AWS_* environment variables' }),
  remote('mistral', 'Mistral', 'openai', 'https://api.mistral.ai/v1/chat/completions', 'MISTRAL_API_KEY'),
  remote('groq', 'Groq', 'openai', 'https://api.groq.com/openai/v1/chat/completions', 'GROQ_API_KEY'),
  remote('openrouter', 'OpenRouter', 'openai', 'https://openrouter.ai/api/v1/chat/completions', 'OPENROUTER_API_KEY', { note: 'Price the routed model you name; OpenRouter may route to another upstream at a different price.' }),
  remote('together', 'Together AI', 'openai', 'https://api.together.xyz/v1/chat/completions', 'TOGETHER_API_KEY'),
  remote('deepseek', 'DeepSeek', 'openai', 'https://api.deepseek.com/chat/completions', 'DEEPSEEK_API_KEY'),
  remote('xai', 'xAI', 'openai', 'https://api.x.ai/v1/chat/completions', 'XAI_API_KEY'),
  remote('cohere', 'Cohere', 'cohere', 'https://api.cohere.com/v2/chat', 'CO_API_KEY', { shape: 'Cohere v2 chat, Bearer key' }),
  remote('fireworks', 'Fireworks AI', 'openai', 'https://api.fireworks.ai/inference/v1/chat/completions', 'FIREWORKS_API_KEY'),
  remote('perplexity', 'Perplexity', 'openai', 'https://api.perplexity.ai/chat/completions', 'PERPLEXITY_API_KEY', { note: 'Per-request search fees are not tokens; the meter cannot see them.' }),
  local('ollama', 'Ollama', 11434),
  local('vllm', 'vLLM', 8000),
  local('lmstudio', 'LM Studio', 1234),
  local('llamacpp', 'llama.cpp server', 8080),
]);

export const presetById = id => {
  const preset = PRESETS.find(entry => entry.id === id);
  if (!preset) throw Error(`unknown provider preset; choose one of: ${PRESETS.map(entry => entry.id).join(', ')}`);
  return preset;
};

// One line per preset for `provider list --presets`. No prices, by design.
export const describePresets = () => PRESETS.map(preset => ({ preset: preset.id, label: preset.label, kind: preset.kind, local: preset.local,
  url: preset.local ? `http://127.0.0.1:${preset.port}${preset.path}` : preset.url, hosts: preset.local ? ['127.0.0.1'] : [...preset.hosts],
  shape: preset.shape, ...(preset.keyEnv ? { keyEnv: preset.keyEnv } : {}), ...(preset.needs ? { needs: [...preset.needs] } : {}),
  ...(preset.local ? { allowPrivate: true } : {}), prices: preset.local ? 'you enter them; zero is allowed' : 'you enter reviewed nonzero prices', ...(preset.note ? { note: preset.note } : {}) }));

const LOCAL_HOST = /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;
const V6 = /^[0-9A-Fa-f:]+$/;
const urlHost = host => V6.test(host) && host.includes(':') ? `[${host}]` : host;
const keyRef = (options, fallback) => options.apiKeyFile ? { apiKeyFile: options.apiKeyFile } : options.apiKeyEnv ? { apiKeyEnv: options.apiKeyEnv } : fallback ? { apiKeyEnv: fallback } : {};

// Options come from the CLI flags. The result still goes through validateProvider before it is saved.
export function buildFromPreset(id, options = {}) {
  const preset = presetById(id);
  if (!options.price) throw Error(`preset ${id} carries no prices: give reviewed --input-price and --output-price in micro-dollars per million tokens${preset.local ? ' (zero is allowed for a local model)' : ''}`);
  if (options.apiKeyEnv && options.apiKeyFile) throw Error('choose one provider credential reference');
  const base = { name: options.name || id, kind: preset.kind, preset: id, enabled: options.enabled !== false, price: options.price };
  if (preset.kind === 'bedrock') return { ...base, region: options.region, modelId: options.model };
  if (preset.kind === 'vertex') {
    return { ...base, model: options.model, ...(options.serviceAccountFile
      ? { project: options.project, location: options.location, serviceAccountFile: options.serviceAccountFile } : keyRef(options, null)) };
  }
  const tokens = options.maxTokensField || preset.maxTokensField;
  const shape = tokens ? { maxTokensField: tokens } : {};
  if (preset.kind === 'azure') {
    if (options.entra && (options.apiKeyEnv || options.apiKeyFile)) throw Error('Azure OpenAI needs exactly one credential: an API key reference or an Entra app');
    return { ...base, model: options.model, resource: options.resource, deployment: options.deployment,
      ...(options.apiVersion ? { apiVersion: options.apiVersion } : {}), ...(options.endpointDomain ? { endpointDomain: options.endpointDomain } : {}),
      ...(options.entra ? { entra: options.entra } : keyRef(options, preset.keyEnv)), ...shape };
  }
  if (preset.local) {
    const host = options.host || '127.0.0.1';
    const port = options.port === undefined ? preset.port : Number(options.port);
    if (!(LOCAL_HOST.test(host) || (V6.test(host) && host.includes(':'))) || !Number.isInteger(port) || port < 1 || port > 65535) throw Error('invalid local host or port');
    return { ...base, model: options.model, url: `http://${urlHost(host)}:${port}${preset.path}`, hosts: [urlHost(host)], allowPrivate: true, ...keyRef(options, null), ...shape };
  }
  return { ...base, model: options.model, url: preset.urlFor ? preset.urlFor(options.model) : preset.url, hosts: [...preset.hosts], ...keyRef(options, preset.keyEnv), ...shape };
}

// Called by validateProvider for every entry that names a preset, so a hand-edited file is held to the same pins.
export function checkPreset(entry) {
  const preset = presetById(entry.preset);
  const mismatch = () => Error(`provider ${entry.name} does not match the ${preset.id} preset's pinned URL and hosts`);
  if (entry.kind !== preset.kind) throw mismatch();
  if (preset.local) {
    if (entry.allowPrivate !== true) throw Error('a local preset requires allowPrivate');
    let url; try { url = new URL(entry.url); } catch { throw mismatch(); }
    if (!['http:', 'https:'].includes(url.protocol) || url.pathname !== preset.path || url.search || url.username || url.password || url.hash
      || !Array.isArray(entry.hosts) || entry.hosts.length !== 1 || entry.hosts[0] !== url.hostname) throw mismatch();
    return entry;
  }
  if (entry.allowPrivate === true) throw Error('a remote preset never reaches private addresses');
  if (entry.price.inputMicrosPerMillion === 0 || entry.price.outputMicrosPerMillion === 0) throw Error(`remote preset ${preset.id} needs reviewed nonzero prices; zero is only for a local model`);
  // These kinds derive their own pinned host from the region, location or resource, so the entry may not name one.
  if (preset.kind === 'azure' || preset.kind === 'vertex' || preset.kind === 'bedrock') {
    if (['url', 'hosts'].some(key => Object.hasOwn(entry, key))) throw mismatch();
    return entry;
  }
  const expected = preset.urlFor ? preset.urlFor(entry.model) : preset.url;
  if (entry.url !== expected || !Array.isArray(entry.hosts) || entry.hosts.length !== preset.hosts.length || entry.hosts.some((host, index) => host !== preset.hosts[index])) throw mismatch();
  if (!entry.apiKeyEnv && !entry.apiKeyFile) throw Error(`preset ${preset.id} needs an API key reference (--key-env or --key-file)`);
  return entry;
}
