import { existsSync, readFileSync, writeFileSync, chmodSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { adapters } from './adapters.js';
import { serviceAccountTokens } from './vertex.js';
import { AZURE_API_VERSION_SHAPE, AZURE_DEPLOYMENT, AZURE_DOMAINS, AZURE_RESOURCE, ENTRA_CLIENT, ENTRA_TENANT, entraTokens } from './azure.js';
import { checkPreset } from './presets.js';
import { priceRate } from '../gateway/ledger.js';
import { guardProvider, screenFromEnv } from './privacy.js';

const kinds = Object.keys(adapters);
const integer = value => Number.isSafeInteger(value) && value >= 0;
const VERTEX_PROJECT = /^(?:[a-z][a-z0-9-]{4,28}[a-z0-9]|\d{6,20})$/;
// Defaults to the directory of the database, so the file doesn't depend on where the CLI was started.
export const configPath = env => env.SSS_PROVIDERS_FILE
  ? resolve(env.SSS_PROVIDERS_FILE)
  : join(dirname(resolve(env.SSS_DB || 'sss.db')), 'sss.providers.json');
// A file another local user can write could swap in a provider or a key, so it must be owner-only.
export function assertOwnerOnly(stat, uid = process.getuid()) {
  if (stat.mode & 0o022) throw Error('file is group or world writable; refusing to use it');
  if (stat.uid !== uid) throw Error('file is not owned by the service user; refusing to use it');
  return stat;
}
const readKeyFile = path => { assertOwnerOnly(statSync(path)); return readFileSync(path, 'utf8').trim(); };
const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;
const absolute = value => typeof value === 'string' && value.startsWith('/');
// The Azure branch of validateProvider. URLs and hosts are derived from the resource, so a file can't name either.
function validateAzure(provider) {
  if (typeof provider.model !== 'string' || !provider.model || typeof provider.resource !== 'string' || !AZURE_RESOURCE.test(provider.resource)
    || typeof provider.deployment !== 'string' || !AZURE_DEPLOYMENT.test(provider.deployment)
    || (provider.apiVersion !== undefined && (typeof provider.apiVersion !== 'string' || !AZURE_API_VERSION_SHAPE.test(provider.apiVersion)))
    || (provider.endpointDomain !== undefined && !AZURE_DOMAINS.includes(provider.endpointDomain))) throw Error('invalid Azure OpenAI provider');
  if (['url', 'hosts', 'allowPrivate'].some(key => Object.hasOwn(provider, key))) throw Error('Azure OpenAI URLs and hosts come from the resource name, not the file');
  if (['apiKey', 'clientSecret', 'client_secret', 'credentials', 'access_token', 'accessToken'].some(key => Object.hasOwn(provider, key))
    || (provider.entra && ['clientSecret', 'client_secret'].some(key => Object.hasOwn(provider.entra, key)))) throw Error('Azure OpenAI providers name a credential variable or file, not a secret');
  const viaKey = Object.hasOwn(provider, 'apiKeyEnv') || Object.hasOwn(provider, 'apiKeyFile');
  const viaEntra = Object.hasOwn(provider, 'entra');
  if (viaKey === viaEntra) throw Error('Azure OpenAI needs exactly one credential: an API key reference or an Entra app');
  if (viaKey) {
    if (provider.apiKeyEnv !== undefined && provider.apiKeyFile !== undefined) throw Error('choose one provider credential reference');
    if (provider.apiKeyEnv !== undefined && (typeof provider.apiKeyEnv !== 'string' || !ENV_NAME.test(provider.apiKeyEnv))) throw Error('invalid API key environment name');
    if (provider.apiKeyFile !== undefined && !absolute(provider.apiKeyFile)) throw Error('API key file must be absolute');
    return;
  }
  const entra = provider.entra;
  if (!entra || typeof entra !== 'object' || Array.isArray(entra) || !ENTRA_TENANT(entra.tenantId) || !ENTRA_CLIENT(entra.clientId)
    || Object.keys(entra).some(key => !['tenantId', 'clientId', 'clientSecretEnv', 'clientSecretFile'].includes(key))) throw Error('invalid Entra app');
  if ((entra.clientSecretEnv === undefined) === (entra.clientSecretFile === undefined)) throw Error('choose one Entra client secret reference');
  if (entra.clientSecretEnv !== undefined && (typeof entra.clientSecretEnv !== 'string' || !ENV_NAME.test(entra.clientSecretEnv))) throw Error('invalid client secret environment name');
  if (entra.clientSecretFile !== undefined && !absolute(entra.clientSecretFile)) throw Error('client secret file must be absolute');
}
export function readProviders(env = process.env) {
  const file = configPath(env); if (!existsSync(file)) return { providers: [], defaults: {} };
  assertOwnerOnly(statSync(file));
  let parsed; try { parsed = JSON.parse(readFileSync(file, 'utf8')); } catch { throw Error('invalid provider config'); }
  if (!parsed || !Array.isArray(parsed.providers) || !parsed.defaults || typeof parsed.defaults !== 'object') throw Error('invalid provider config');
  for (const provider of parsed.providers) validateProvider(provider);
  return parsed;
}
export function validateProvider(provider) {
  if (!provider || typeof provider.name !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(provider.name) || !kinds.includes(provider.kind) || provider.enabled !== true && provider.enabled !== false) throw Error('invalid provider');
  if (provider.kind === 'bedrock') {
    if (typeof provider.region !== 'string' || !/^[a-z]{2}-[a-z]+-\d+$/.test(provider.region) || typeof provider.modelId !== 'string' || !provider.modelId) throw Error('invalid Bedrock provider');
    if (['apiKey', 'apiKeyEnv', 'apiKeyFile', 'credentials', 'accessKeyId', 'secretAccessKey', 'sessionToken', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN'].some(key => Object.hasOwn(provider, key))) throw Error('Bedrock credentials belong only in the environment');
  } else if (provider.kind === 'vertex') {
    // Two ways in. A service account file (with a project and location) uses the OpenAI-compatible endpoint. An API key
    // read from the environment or a private file (Vertex express mode) uses the native endpoint. Never an inline key.
    const viaAccount = typeof provider.serviceAccountFile === 'string';
    const viaKey = Boolean(provider.apiKeyEnv || provider.apiKeyFile);
    if (typeof provider.model !== 'string' || !provider.model || viaAccount === viaKey) throw Error('invalid Vertex provider');
    if (viaAccount && (!provider.serviceAccountFile.startsWith('/') || typeof provider.project !== 'string' || !VERTEX_PROJECT.test(provider.project)
      || typeof provider.location !== 'string' || !/^([a-z]+-[a-z]+\d+|global)$/.test(provider.location))) throw Error('invalid Vertex provider');
    if (viaKey && provider.apiKeyEnv && provider.apiKeyFile) throw Error('choose one provider credential reference');
    if (viaKey && (provider.project !== undefined || provider.location !== undefined)
      && (typeof provider.project !== 'string' || !VERTEX_PROJECT.test(provider.project)
        || typeof provider.location !== 'string' || !/^([a-z]+-[a-z]+\d+|global)$/.test(provider.location))) throw Error('invalid Vertex provider');
    if (viaKey && provider.apiKeyEnv && !/^[A-Z_][A-Z0-9_]*$/.test(provider.apiKeyEnv)) throw Error('invalid API key environment name');
    if (viaKey && provider.apiKeyFile && (typeof provider.apiKeyFile !== 'string' || !provider.apiKeyFile.startsWith('/'))) throw Error('API key file must be absolute');
    if (['apiKey', 'private_key', 'privateKey', 'credentials', 'access_token'].some(key => Object.hasOwn(provider, key))) throw Error('Vertex providers name a credential file or variable, not a key');
  } else if (provider.kind === 'azure') validateAzure(provider);
  else if (typeof provider.model !== 'string' || !provider.model) throw Error('invalid provider');
  if (!provider.price || !integer(provider.price.inputMicrosPerMillion) || !integer(provider.price.outputMicrosPerMillion)
    || (provider.price.cachedInputMicrosPerMillion !== undefined && (!integer(provider.price.cachedInputMicrosPerMillion) || provider.price.cachedInputMicrosPerMillion > provider.price.inputMicrosPerMillion))) throw Error('priced provider required');
  if (provider.maxTokensField !== undefined && (!['openai', 'azure'].includes(provider.kind) || !['max_tokens', 'max_completion_tokens'].includes(provider.maxTokensField))) throw Error('invalid output token field');
  // An entry made from a preset must still match that preset's pinned URL, hosts and price rules.
  if (provider.preset !== undefined) checkPreset(provider);
  if (provider.kind === 'bedrock' || provider.kind === 'vertex' || provider.kind === 'azure') return provider;
  if (provider.kind === 'command') return provider;
  if (typeof provider.url !== 'string' || !Array.isArray(provider.hosts) || !provider.hosts.length || !provider.hosts.every(host => typeof host === 'string' && host)) throw Error('provider URL and host allowlist required');
  if (provider.apiKeyEnv && provider.apiKeyFile) throw Error('choose one provider credential reference');
  if (provider.apiKeyEnv && !/^[A-Z_][A-Z0-9_]*$/.test(provider.apiKeyEnv)) throw Error('invalid API key environment name');
  if (provider.apiKeyFile && (typeof provider.apiKeyFile !== 'string' || !provider.apiKeyFile.startsWith('/'))) throw Error('API key file must be absolute');
  return provider;
}
export function saveProviders(data, env = process.env) { const file = configPath(env); writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 }); chmodSync(file, 0o600); }
// Every provider handed out is wrapped by the local privacy screen when it is on (see provider/privacy.js).
export function providerFor(name, env = process.env) { return guardProvider(rawProviderFor(name, env), screenFromEnv(env)); }
function rawProviderFor(name, env = process.env) {
  const provider = readProviders(env).providers.find(entry => entry.name === name && entry.enabled); if (!provider) throw Error('provider is not enabled');
  if (provider.kind === 'bedrock') {
    const { AWS_ACCESS_KEY_ID: accessKeyId, AWS_SECRET_ACCESS_KEY: secretAccessKey, AWS_SESSION_TOKEN: sessionToken } = env;
    if (!accessKeyId || !secretAccessKey) throw Error('Bedrock credentials unavailable from environment');
    return adapters.bedrock({ ...provider, credentials: { accessKeyId, secretAccessKey, ...(sessionToken ? { sessionToken } : {}) } });
  }
  if (provider.kind === 'vertex' && provider.serviceAccountFile) return adapters.vertex({ ...provider, tokens: serviceAccountTokens({ keyFile: provider.serviceAccountFile }) });
  if (provider.kind === 'azure' && provider.entra) {
    const { clientSecretEnv, clientSecretFile, tenantId, clientId } = provider.entra;
    const clientSecret = clientSecretEnv ? env[clientSecretEnv] : readKeyFile(clientSecretFile);
    if (!clientSecret) throw Error('provider credential unavailable');
    return adapters.azure({ ...provider, tokens: entraTokens({ tenantId, clientId, clientSecret }) });
  }
  const apiKey = provider.apiKeyEnv ? env[provider.apiKeyEnv] : provider.apiKeyFile ? readKeyFile(provider.apiKeyFile) : undefined;
  if ((provider.apiKeyEnv || provider.apiKeyFile) && !apiKey) throw Error('provider credential unavailable');
  return adapters[provider.kind]({ ...provider, apiKey });
}
export function meteredProviderFor(name, env = process.env) {
  const config = readProviders(env);
  const entry = config.providers.find(provider => provider.name === name && provider.enabled);
  if (!entry) throw Error('provider is not enabled');
  return { provider: providerFor(name, env), rate: priceRate({ model: entry.kind === 'bedrock' ? entry.modelId : entry.model, ...entry.price }) };
}
export function defaultProviderFor(org, env = process.env) {
  const name = readProviders(env).defaults[org];
  if (typeof name !== 'string') throw Error('organization has no default provider');
  return meteredProviderFor(name, env);
}
