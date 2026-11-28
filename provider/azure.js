// Azure OpenAI: a chat-completions deployment on the organization's own Azure resource.
// The URL and its single allowed host are always derived from the resource and deployment names,
// so a provider file can't point the adapter anywhere else. Two ways to sign in: the resource's
// `api-key`, read from an environment variable or a private file, or a Microsoft Entra app
// (client credentials) whose secret is read the same way and exchanged for a short-lived token.
import { pinnedFetch, redact, resolvePinned } from './safe-http.js';

// Azure's own domains for an Azure OpenAI or AI Services resource. Sovereign clouds are not offered:
// they sign in somewhere else, and that has not been reviewed.
export const AZURE_DOMAINS = Object.freeze(['openai.azure.com', 'cognitiveservices.azure.com']);
// The newest generally available data-plane version this was written against. An operator can pin another.
export const AZURE_API_VERSION = '2024-10-21';
export const ENTRA_HOST = 'login.microsoftonline.com';
export const AZURE_SCOPE = 'https://cognitiveservices.azure.com/.default';

// A resource's custom subdomain: letters, digits and inner hyphens, 2 to 64 characters, lowercase.
export const AZURE_RESOURCE = /^[a-z0-9][a-z0-9-]{0,62}[a-z0-9]$/;
export const AZURE_DEPLOYMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const AZURE_API_VERSION_SHAPE = /^\d{4}-\d{2}-\d{2}(-preview)?$/;
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// A tenant is its GUID or one of its verified domain names.
export const ENTRA_TENANT = value => typeof value === 'string' && (GUID.test(value) || /^(?=.{4,253}$)[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(value));
export const ENTRA_CLIENT = value => typeof value === 'string' && GUID.test(value);

export const azureHost = ({ resource, endpointDomain = AZURE_DOMAINS[0] }) => {
  if (!AZURE_RESOURCE.test(resource || '') || !AZURE_DOMAINS.includes(endpointDomain)) throw Error('invalid Azure OpenAI resource');
  return `${resource}.${endpointDomain}`;
};
export const azureUrl = ({ resource, endpointDomain, deployment, apiVersion = AZURE_API_VERSION }) => {
  if (!AZURE_DEPLOYMENT.test(deployment || '') || !AZURE_API_VERSION_SHAPE.test(apiVersion)) throw Error('invalid Azure OpenAI deployment');
  return `https://${azureHost({ resource, endpointDomain })}/openai/deployments/${deployment}/chat/completions?api-version=${apiVersion}`;
};

// Returns an async function that gives a current Entra access token, asking only when the last one is nearly out.
// The secret stays in this closure. It is never logged, put in an error, or sent anywhere but the pinned sign-in host.
export function entraTokens({ tenantId, clientId, clientSecret, clock = Date.now, resolver, connector = pinnedFetch } = {}) {
  if (!ENTRA_TENANT(tenantId) || !ENTRA_CLIENT(clientId)) throw Error('invalid Entra app');
  if (typeof clientSecret !== 'string' || !clientSecret) throw Error('Entra client secret unavailable');
  const endpoint = `https://${ENTRA_HOST}/${tenantId}/oauth2/v2.0/token`;
  let cached = null; let pending = null;
  const mint = async () => {
    const pin = await resolvePinned(endpoint, { hosts: [ENTRA_HOST], resolver });
    let response;
    try {
      response = await connector(pin.url, { address: pin.address, family: pin.family, method: 'POST', signal: AbortSignal.timeout(10_000),
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: new URLSearchParams({ grant_type: 'client_credentials', client_id: clientId, client_secret: clientSecret, scope: AZURE_SCOPE }).toString() });
    } catch (error) { throw Error(`sign-in request failed: ${redact(error.message)}`); }
    if (!response.ok) throw Error(`sign-in refused (HTTP ${response.status})`);
    const chunks = []; let bytes = 0; const reader = response.body.getReader();
    while (true) { const { done, value } = await reader.read(); if (done) break; bytes += value.length; if (bytes > 16 * 1024) { await reader.cancel(); throw Error('sign-in response too large'); } chunks.push(value); }
    let data; try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw Error('sign-in returned malformed JSON'); }
    if (typeof data.access_token !== 'string' || !data.access_token || !Number.isFinite(Number(data.expires_in))) throw Error('sign-in returned no token');
    cached = { token: data.access_token, until: clock() + Math.max(60, Number(data.expires_in) - 120) * 1000 };
    return cached.token;
  };
  return async () => {
    if (cached && clock() < cached.until) return cached.token;
    pending ??= mint().finally(() => { pending = null; });
    return pending;
  };
}
