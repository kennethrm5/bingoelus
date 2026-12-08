'use strict';

const DEFAULT_METADATA_TOKEN_URL =
  'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';

function normalizeUrl(url) {
  return String(url || '').trim().replace(/\/+$/, '');
}

function createTokenProvider({
  fetchImpl = fetch,
  metadataUrl = DEFAULT_METADATA_TOKEN_URL,
  nowMs = () => Date.now(),
} = {}) {
  let cachedToken = '';
  let expiresAtMs = 0;

  return async function getAccessToken() {
    if (cachedToken && nowMs() < expiresAtMs) {
      return cachedToken;
    }

    const resp = await fetchImpl(metadataUrl, {
      headers: { 'Metadata-Flavor': 'Google' },
    });
    if (!resp.ok) {
      const body = await resp.text().catch(() => '');
      throw new Error(`Metadata token HTTP ${resp.status}: ${body || 'sin detalle'}`);
    }
    const data = await resp.json();
    if (!data || typeof data.access_token !== 'string' || !data.access_token) {
      throw new Error('Metadata server no devolvió un access_token válido.');
    }
    const expiresInSec = Number(data.expires_in) || 300;
    cachedToken = data.access_token;
    expiresAtMs = nowMs() + Math.max(30, expiresInSec - 60) * 1000;
    return cachedToken;
  };
}

async function computeRequest({
  method,
  projectId,
  zone,
  instanceName,
  suffix = '',
  tokenProvider,
  fetchImpl = fetch,
}) {
  const token = await tokenProvider();
  const base =
    `https://compute.googleapis.com/compute/v1/projects/${encodeURIComponent(projectId)}` +
    `/zones/${encodeURIComponent(zone)}/instances/${encodeURIComponent(instanceName)}${suffix}`;

  const resp = await fetchImpl(base, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
  });

  if (!resp.ok) {
    const body = await resp.text().catch(() => '');
    throw new Error(`Compute API ${method} HTTP ${resp.status}: ${body || 'sin detalle'}`);
  }
  return await resp.json().catch(() => ({}));
}

async function getVmStatus({ projectId, zone, instanceName, tokenProvider, fetchImpl = fetch }) {
  const data = await computeRequest({
    method: 'GET',
    projectId,
    zone,
    instanceName,
    tokenProvider,
    fetchImpl,
  });
  return {
    name: data.name || instanceName,
    status: data.status || 'UNKNOWN',
    natIp: data.networkInterfaces?.[0]?.accessConfigs?.[0]?.natIP || '',
  };
}

async function startVm({ projectId, zone, instanceName, tokenProvider, fetchImpl = fetch }) {
  return computeRequest({
    method: 'POST',
    projectId,
    zone,
    instanceName,
    suffix: '/start',
    tokenProvider,
    fetchImpl,
  });
}

async function stopVm({ projectId, zone, instanceName, tokenProvider, fetchImpl = fetch }) {
  return computeRequest({
    method: 'POST',
    projectId,
    zone,
    instanceName,
    suffix: '/stop',
    tokenProvider,
    fetchImpl,
  });
}

async function enqueueVmTask({
  projectId,
  location,
  queue,
  serviceUrl,
  taskSecret,
  serviceAccountEmail,
  payload,
  tokenProvider,
  fetchImpl = fetch,
}) {
  const cleanUrl = normalizeUrl(serviceUrl);
  if (!cleanUrl) {
    throw new Error('SERVICE_URL no está configurado para encolar en Cloud Tasks.');
  }
  const token = await tokenProvider();
  const targetUrl = `${cleanUrl}/tasks/vm-action`;
  const endpoint =
    `https://cloudtasks.googleapis.com/v2/projects/${encodeURIComponent(projectId)}` +
    `/locations/${encodeURIComponent(location)}/queues/${encodeURIComponent(queue)}/tasks`;

  const body = {
    task: {
      httpRequest: {
        httpMethod: 'POST',
        url: targetUrl,
        headers: {
          'Content-Type': 'application/json',
          'X-Bingoelus-Task-Secret': taskSecret,
        },
        body: Buffer.from(JSON.stringify(payload), 'utf8').toString('base64'),
        oidcToken: {
          serviceAccountEmail,
          audience: cleanUrl,
        },
      },
    },
  };

  const resp = await fetchImpl(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    throw new Error(`Cloud Tasks HTTP ${resp.status}: ${errText || 'sin detalle'}`);
  }
  return await resp.json().catch(() => ({}));
}

async function verifyOidcToken({
  authorizationHeader,
  expectedEmail,
  expectedAudience,
  fetchImpl = fetch,
}) {
  if (typeof authorizationHeader !== 'string') return false;
  const match = authorizationHeader.match(/^Bearer\s+(\S+)$/i);
  if (!match) return false;
  const idToken = match[1];

  try {
    const resp = await fetchImpl(
      `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`
    );
    if (!resp.ok) return false;
    const info = await resp.json();
    const verified = info.email_verified === true || info.email_verified === 'true';
    if (!verified || info.email !== expectedEmail) return false;
    if (expectedAudience && normalizeUrl(info.aud) !== normalizeUrl(expectedAudience)) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function checkHealthz({ url, timeoutMs = 4000, fetchImpl = fetch }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetchImpl(url, {
      method: 'GET',
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });
    if (!resp.ok) {
      return {
        reachable: false,
        ok: false,
        status: resp.status,
        jugadoresOnline: 0,
        partidaActiva: false,
      };
    }
    const data = await resp.json().catch(() => null);
    return {
      reachable: true,
      ok: Boolean(data && data.ok),
      status: resp.status,
      jugadoresOnline: Number(data?.jugadoresOnline) || 0,
      partidaActiva: Boolean(data?.partidaActiva),
    };
  } catch (err) {
    return {
      reachable: false,
      ok: false,
      status: 0,
      jugadoresOnline: 0,
      partidaActiva: false,
      error: err.message,
    };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  createTokenProvider,
  getVmStatus,
  startVm,
  stopVm,
  enqueueVmTask,
  verifyOidcToken,
  checkHealthz,
};
