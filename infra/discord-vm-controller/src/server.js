'use strict';

const crypto = require('node:crypto');
const http = require('node:http');

const {
  verifyDiscordSignature,
  parseBingoelusCommand,
  isAuthorized,
  editOriginalInteractionResponse,
} = require('./discord');
const {
  createTokenProvider,
  getVmStatus,
  startVm,
  stopVm,
  enqueueVmTask,
  verifyOidcToken,
  checkHealthz,
} = require('./gcp');

const MAX_BODY_BYTES = 128 * 1024;

function parseCsv(value) {
  return String(value || '')
    .split(',')
    .map(item => item.trim())
    .filter(Boolean);
}

function parseIntBounded(value, fallback, min = 1, max = Number.MAX_SAFE_INTEGER) {
  const n = parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function loadConfigFromEnv(env = process.env) {
  const projectId = (env.GCP_PROJECT_ID || 'bingoelus').trim();
  const saEmail = (
    env.TASK_SERVICE_ACCOUNT_EMAIL ||
    `bingoelus-vm-controller@${projectId}.iam.gserviceaccount.com`
  ).trim();

  return {
    port: parseIntBounded(env.PORT, 8080, 1, 65535),
    discordApplicationId: (env.DISCORD_APPLICATION_ID || '').trim(),
    discordPublicKey: (env.DISCORD_PUBLIC_KEY || '').trim(),
    allowedGuildId: (env.DISCORD_GUILD_ID || env.ALLOWED_GUILD_ID || '').trim(),
    allowedChannelIds: parseCsv(env.DISCORD_ALLOWED_CHANNEL_IDS ?? env.ALLOWED_CHANNEL_IDS),
    allowedRoleIds: parseCsv(env.DISCORD_ALLOWED_ROLE_IDS ?? env.ALLOWED_ROLE_IDS),
    adminUserIds: parseCsv(env.DISCORD_ADMIN_USER_IDS ?? env.ADMIN_USER_IDS),
    gcpProjectId: projectId,
    vmZone: (env.VM_ZONE || 'europe-southwest1-c').trim(),
    vmName: (env.VM_NAME || 'bingoelus-server').trim(),
    tasksLocation: (env.TASKS_LOCATION || 'europe-southwest1').trim(),
    tasksQueue: (env.TASKS_QUEUE || 'bingoelus-vm-actions').trim(),
    serviceUrl: (env.SERVICE_URL || '').trim().replace(/\/+$/, ''),
    taskSecret: (env.TASK_SECRET || '').trim(),
    taskServiceAccountEmail: saEmail,
    verifyTaskOidc: env.VERIFY_TASK_OIDC !== 'false',
    publicHealthUrl: (env.PUBLIC_HEALTH_URL || 'https://bingoelus.online/healthz').trim(),
    pollIntervalMs: parseIntBounded(env.POLL_INTERVAL_MS, 4000, 10, 30000),
    startTimeoutMs: parseIntBounded(env.START_TIMEOUT_MS, 120000, 50, 180000),
    stopTimeoutMs: parseIntBounded(env.STOP_TIMEOUT_MS, 120000, 50, 180000),
    healthTimeoutMs: parseIntBounded(env.HEALTH_TIMEOUT_MS, 4000, 50, 15000),
  };
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readRawBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > maxBytes) {
        const err = new Error('Payload demasiado grande');
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function safeCompareSecret(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string' || !expected) {
    return false;
  }
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function defaultSleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function formatActor(payload) {
  return payload.userId ? `<@${payload.userId}>` : (payload.username || 'un moderador');
}

function createApp({ config, deps = {} } = {}) {
  const cfg = { ...loadConfigFromEnv({}), ...config };
  const logger = deps.logger || console;
  const fetchImpl = deps.fetchImpl || fetch;
  const tokenProvider = deps.tokenProvider || createTokenProvider({ fetchImpl });
  const verifySignature = deps.verifyDiscordSignature || verifyDiscordSignature;
  const editResponse = deps.editOriginalInteractionResponse || editOriginalInteractionResponse;
  const vmGetStatus = deps.getVmStatus || getVmStatus;
  const vmStart = deps.startVm || startVm;
  const vmStop = deps.stopVm || stopVm;
  const tasksEnqueue = deps.enqueueVmTask || enqueueVmTask;
  const verifyOidc = deps.verifyOidcToken || verifyOidcToken;
  const probeHealth = deps.checkHealthz || checkHealthz;
  const sleep = deps.sleep || defaultSleep;
  const nowSec = deps.nowSec || (() => Math.floor(Date.now() / 1000));

  async function safeEditDiscord(payload, content) {
    try {
      await editResponse({
        applicationId: payload.applicationId || cfg.discordApplicationId,
        interactionToken: payload.interactionToken,
        content,
        fetchImpl,
      });
    } catch (err) {
      logger.error?.('[Discord] No se pudo editar la respuesta original:', err.message);
    }
  }

  async function runEstadoAction(payload) {
    const vm = await vmGetStatus({
      projectId: cfg.gcpProjectId,
      zone: cfg.vmZone,
      instanceName: cfg.vmName,
      tokenProvider,
      fetchImpl,
    });

    if (vm.status !== 'RUNNING') {
      return [
        `📊 **Estado de \`${vm.name}\`**`,
        `• GCE: \`${vm.status}\``,
        '• Web pública (`bingoelus.online`): apagada',
      ].join('\n');
    }

    const health = await probeHealth({
      url: cfg.publicHealthUrl,
      timeoutMs: cfg.healthTimeoutMs,
      fetchImpl,
    });

    if (health.reachable && health.ok) {
      return [
        `📊 **Estado de \`${vm.name}\`**`,
        `• GCE: \`${vm.status}\`${vm.natIp ? ` (${vm.natIp})` : ''}`,
        `• Web pública: ✅ operativa`,
        `• Jugadores online: **${health.jugadoresOnline}** | Partida activa: **${health.partidaActiva ? 'Sí' : 'No'}**`,
      ].join('\n');
    }

    return [
      `📊 **Estado de \`${vm.name}\`**`,
      `• GCE: \`${vm.status}\`${vm.natIp ? ` (${vm.natIp})` : ''}`,
      '• Web pública: ⏳ arrancando o no responde todavía en `/healthz`',
    ].join('\n');
  }

  async function runEncenderAction(payload) {
    const actor = formatActor(payload);
    const vm = await vmGetStatus({
      projectId: cfg.gcpProjectId,
      zone: cfg.vmZone,
      instanceName: cfg.vmName,
      tokenProvider,
      fetchImpl,
    });

    if (vm.status === 'STOPPING' || vm.status === 'SUSPENDING') {
      return `⏳ La VM \`${vm.name}\` se está deteniendo (\`${vm.status}\`). Espera unos segundos y vuelve a ejecutar \`/bingoelus encender\`.`;
    }

    if (vm.status === 'RUNNING') {
      const healthNow = await probeHealth({
        url: cfg.publicHealthUrl,
        timeoutMs: cfg.healthTimeoutMs,
        fetchImpl,
      });
      if (healthNow.reachable && healthNow.ok) {
        return (
          `✅ \`${vm.name}\` ya estaba encendido y listo.\n` +
          `• Web: **https://bingoelus.online**\n` +
          `• Jugadores online: **${healthNow.jugadoresOnline}** | Partida activa: **${healthNow.partidaActiva ? 'Sí' : 'No'}**`
        );
      }
      await safeEditDiscord(
        payload,
        `🟡 ${actor}: \`${vm.name}\` ya está en \`RUNNING\`. Esperando a que **https://bingoelus.online** responda...`
      );
    } else {
      if (vm.status === 'TERMINATED' || vm.status === 'STOPPED') {
        await vmStart({
          projectId: cfg.gcpProjectId,
          zone: cfg.vmZone,
          instanceName: cfg.vmName,
          tokenProvider,
          fetchImpl,
        });
      }
      await safeEditDiscord(
        payload,
        `🟡 ${actor} ha iniciado el encendido de \`${vm.name}\`. Avisaré aquí en cuanto **https://bingoelus.online** esté listo...`
      );
    }

    const deadline = Date.now() + cfg.startTimeoutMs;
    while (Date.now() < deadline) {
      await sleep(cfg.pollIntervalMs);
      const health = await probeHealth({
        url: cfg.publicHealthUrl,
        timeoutMs: cfg.healthTimeoutMs,
        fetchImpl,
      });
      if (health.reachable && health.ok) {
        return `✅ Servidor **${vm.name}** encendido y listo en **https://bingoelus.online** (solicitado por ${actor}).`;
      }
    }

    const secs = Math.round(cfg.startTimeoutMs / 1000);
    return `⚠️ \`${vm.name}\` se está iniciando (solicitado por ${actor}), pero \`/healthz\` aún no respondió tras ${secs}s. Comprueba con \`/bingoelus estado\`.`;
  }

  async function runApagarAction(payload) {
    const actor = formatActor(payload);
    const forzar = Boolean(payload.forzar);
    const vm = await vmGetStatus({
      projectId: cfg.gcpProjectId,
      zone: cfg.vmZone,
      instanceName: cfg.vmName,
      tokenProvider,
      fetchImpl,
    });

    if (vm.status === 'TERMINATED' || vm.status === 'STOPPED') {
      return `🛑 La VM \`${vm.name}\` ya está apagada (\`${vm.status}\`).`;
    }
    if (vm.status === 'STOPPING' || vm.status === 'SUSPENDING') {
      return `🟠 La VM \`${vm.name}\` ya está apagándose (\`${vm.status}\`).`;
    }

    if (!forzar && vm.status === 'RUNNING') {
      const health = await probeHealth({
        url: cfg.publicHealthUrl,
        timeoutMs: cfg.healthTimeoutMs,
        fetchImpl,
      });
      if (health.reachable && (health.partidaActiva || health.jugadoresOnline > 0)) {
        return (
          `🛡️ **Apagado bloqueado** para evitar cortar una partida en curso:\n` +
          `• Partida activa: **${health.partidaActiva ? 'Sí' : 'No'}** | Jugadores online: **${health.jugadoresOnline}**\n` +
          `Si estás seguro de apagarla igualmente, ejecuta \`/bingoelus apagar forzar:True\`.`
        );
      }
    }

    await vmStop({
      projectId: cfg.gcpProjectId,
      zone: cfg.vmZone,
      instanceName: cfg.vmName,
      tokenProvider,
      fetchImpl,
    });

    await safeEditDiscord(
      payload,
      `🟠 ${actor} ha solicitado apagar \`${vm.name}\`${forzar ? ' **(forzado)**' : ''}. Esperando confirmación de GCP...`
    );

    const deadline = Date.now() + cfg.stopTimeoutMs;
    while (Date.now() < deadline) {
      await sleep(cfg.pollIntervalMs);
      const current = await vmGetStatus({
        projectId: cfg.gcpProjectId,
        zone: cfg.vmZone,
        instanceName: cfg.vmName,
        tokenProvider,
        fetchImpl,
      });
      if (current.status === 'TERMINATED' || current.status === 'STOPPED') {
        return `🛑 VM \`${vm.name}\` apagada correctamente (solicitado por ${actor}).`;
      }
    }

    const secs = Math.round(cfg.stopTimeoutMs / 1000);
    return `⚠️ Apagado solicitado por ${actor}, pero la VM sigue finalizando tras ${secs}s. Comprueba con \`/bingoelus estado\`.`;
  }

  async function handleVmAction(payload) {
    if (payload.action === 'estado') return runEstadoAction(payload);
    if (payload.action === 'encender') return runEncenderAction(payload);
    if (payload.action === 'apagar') return runApagarAction(payload);
    return `❌ Subcomando no soportado: \`${payload.action || 'desconocido'}\`.`;
  }

  return http.createServer(async (req, res) => {
    const pathname = (req.url || '/').split('?')[0];

    if (req.method === 'GET' && pathname === '/healthz') {
      sendJson(res, 200, { ok: true, service: 'bingoelus-discord-vm-controller' });
      return;
    }

    if (req.method === 'POST' && pathname === '/interactions') {
      let rawBody;
      try {
        rawBody = await readRawBody(req);
      } catch (err) {
        sendJson(res, err.statusCode || 400, { error: err.message });
        return;
      }

      const signatureHex = req.headers['x-signature-ed25519'];
      const timestamp = req.headers['x-signature-timestamp'];
      const valid = verifySignature({
        publicKeyHex: cfg.discordPublicKey,
        signatureHex: typeof signatureHex === 'string' ? signatureHex : '',
        timestamp: typeof timestamp === 'string' ? timestamp : '',
        rawBody,
        nowSec: nowSec(),
      });

      if (!valid) {
        sendJson(res, 401, { error: 'Invalid request signature' });
        return;
      }

      let interaction;
      try {
        interaction = JSON.parse(rawBody.toString('utf8'));
      } catch {
        sendJson(res, 400, { error: 'Invalid JSON' });
        return;
      }

      if (interaction.type === 1) {
        sendJson(res, 200, { type: 1 });
        return;
      }

      if (interaction.type !== 2) {
        sendJson(res, 400, { error: 'Unsupported interaction type' });
        return;
      }

      const parsed = parseBingoelusCommand(interaction);
      if (parsed.commandName !== 'bingoelus') {
        sendJson(res, 200, {
          type: 4,
          data: { flags: 64, content: '❌ Comando no reconocido.' },
        });
        return;
      }

      const auth = isAuthorized(parsed, cfg);
      if (!auth.ok) {
        sendJson(res, 200, {
          type: 4,
          data: { flags: 64, content: auth.reason },
        });
        return;
      }

      if (!['estado', 'encender', 'apagar'].includes(parsed.action)) {
        sendJson(res, 200, {
          type: 4,
          data: { flags: 64, content: '❌ Usa `/bingoelus estado`, `/bingoelus encender` o `/bingoelus apagar`.' },
        });
        return;
      }

      try {
        await tasksEnqueue({
          projectId: cfg.gcpProjectId,
          location: cfg.tasksLocation,
          queue: cfg.tasksQueue,
          serviceUrl: cfg.serviceUrl,
          taskSecret: cfg.taskSecret,
          serviceAccountEmail: cfg.taskServiceAccountEmail,
          payload: {
            action: parsed.action,
            forzar: parsed.forzar,
            applicationId: parsed.applicationId || cfg.discordApplicationId,
            interactionToken: parsed.interactionToken,
            userId: parsed.userId,
            username: parsed.username,
            guildId: parsed.guildId,
            channelId: parsed.channelId,
          },
          tokenProvider,
          fetchImpl,
        });
      } catch (err) {
        logger.error?.('[CloudTasks] Error al encolar acción:', err.message);
        sendJson(res, 200, {
          type: 4,
          data: {
            flags: 64,
            content: '❌ No se pudo encolar la acción en Cloud Tasks. Revisa la configuración del controlador.',
          },
        });
        return;
      }

      sendJson(res, 200, { type: 5 });
      return;
    }

    if (req.method === 'POST' && pathname === '/tasks/vm-action') {
      const providedSecret = req.headers['x-bingoelus-task-secret'];
      if (!safeCompareSecret(typeof providedSecret === 'string' ? providedSecret : '', cfg.taskSecret)) {
        sendJson(res, 403, { error: 'Forbidden' });
        return;
      }

      if (cfg.verifyTaskOidc) {
        const oidcOk = await verifyOidc({
          authorizationHeader: req.headers.authorization,
          expectedEmail: cfg.taskServiceAccountEmail,
          expectedAudience: cfg.serviceUrl,
          fetchImpl,
        });
        if (!oidcOk) {
          sendJson(res, 403, { error: 'Invalid OIDC token' });
          return;
        }
      }

      let rawBody;
      let payload;
      try {
        rawBody = await readRawBody(req);
        payload = JSON.parse(rawBody.toString('utf8'));
      } catch (err) {
        sendJson(res, err.statusCode || 400, { error: 'Invalid task payload' });
        return;
      }

      try {
        const finalMessage = await handleVmAction(payload);
        await safeEditDiscord(payload, finalMessage);
      } catch (err) {
        logger.error?.('[Task] Error ejecutando acción sobre VM:', err.message);
        await safeEditDiscord(payload, `❌ Error al ejecutar \`/bingoelus ${payload.action || ''}\`: ${err.message}`);
      }

      sendJson(res, 200, { ok: true });
      return;
    }

    sendJson(res, 404, { error: 'Not found' });
  });
}

if (require.main === module) {
  const config = loadConfigFromEnv(process.env);
  const server = createApp({ config });
  server.listen(config.port, () => {
    console.log(`[DiscordVMController] Escuchando en puerto ${config.port} (${config.vmName} @ ${config.vmZone})`);
  });
}

module.exports = {
  loadConfigFromEnv,
  createApp,
};
