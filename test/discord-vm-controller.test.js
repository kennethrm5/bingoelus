const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { afterEach, test } = require('node:test');

const {
  COMMAND_DEFINITION,
  verifyDiscordSignature,
  parseBingoelusCommand,
  isAuthorized,
} = require('../infra/discord-vm-controller/src/discord');
const { createApp, loadConfigFromEnv } = require('../infra/discord-vm-controller/src/server');

const REPO_ROOT = path.resolve(__dirname, '..');
const CONTROLLER_DIR = path.join(REPO_ROOT, 'infra', 'discord-vm-controller');
const DEPLOY_SH_PATH = path.join(CONTROLLER_DIR, 'deploy.sh');

const activeServers = new Set();

function makeEd25519Pair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const spkiDer = publicKey.export({ format: 'der', type: 'spki' });
  const publicKeyHex = spkiDer.subarray(-32).toString('hex');
  return { publicKeyHex, privateKey };
}

function signBody(privateKey, timestamp, rawBody) {
  const msg = Buffer.concat([
    Buffer.from(String(timestamp), 'utf8'),
    Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody), 'utf8'),
  ]);
  return crypto.sign(null, msg, privateKey).toString('hex');
}

function findRunnableBash() {
  const candidates = process.platform === 'win32'
    ? ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files (x86)\\Git\\bin\\bash.exe', 'bash']
    : ['bash'];
  for (const candidate of candidates) {
    if (path.isAbsolute(candidate) && !fs.existsSync(candidate)) continue;
    const probe = spawnSync(candidate, ['-c', 'echo ok'], { encoding: 'utf8' });
    if (probe.status === 0 && (probe.stdout || '').trim() === 'ok') {
      return candidate;
    }
  }
  return null;
}

function toBashPath(targetPath) {
  if (process.platform !== 'win32') return targetPath;
  return path.resolve(targetPath)
    .replace(/^([A-Za-z]):/, (_, d) => `/${d.toLowerCase()}`)
    .replace(/\\/g, '/');
}

async function startTestApp({ configOverrides = {}, deps = {} } = {}) {
  const { publicKeyHex, privateKey } = makeEd25519Pair();
  let currentNowSec = 1_750_000_000;
  const enqueued = [];
  const edits = [];
  const starts = [];
  const stops = [];

  const config = {
    ...loadConfigFromEnv({
      DISCORD_APPLICATION_ID: 'app-123',
      DISCORD_PUBLIC_KEY: publicKeyHex,
      DISCORD_GUILD_ID: 'guild-1',
      DISCORD_ALLOWED_CHANNEL_IDS: 'chan-mods',
      DISCORD_ALLOWED_ROLE_IDS: 'role-mod',
      DISCORD_ADMIN_USER_IDS: 'user-admin',
      GCP_PROJECT_ID: 'bingoelus',
      VM_ZONE: 'europe-southwest1-c',
      VM_NAME: 'bingoelus-server',
      TASKS_LOCATION: 'europe-west1',
      TASKS_QUEUE: 'bingoelus-vm-actions',
      SERVICE_URL: 'https://controller.run.app',
      TASK_SECRET: 'super-secret-task-token',
      TASK_SERVICE_ACCOUNT_EMAIL: 'bingoelus-vm-controller@bingoelus.iam.gserviceaccount.com',
      VERIFY_TASK_OIDC: 'false',
      POLL_INTERVAL_MS: '10',
      START_TIMEOUT_MS: '120',
      STOP_TIMEOUT_MS: '120',
      HEALTH_TIMEOUT_MS: '100',
    }),
    ...configOverrides,
  };

  const mergedDeps = {
    nowSec: () => currentNowSec,
    sleep: () => Promise.resolve(),
    tokenProvider: async () => 'fake-gcp-token',
    enqueueVmTask: async arg => {
      enqueued.push(arg);
      return { name: 'task-1' };
    },
    editOriginalInteractionResponse: async arg => {
      edits.push(arg);
      return {};
    },
    getVmStatus: async () => ({ name: 'bingoelus-server', status: 'TERMINATED', natIp: '' }),
    startVm: async arg => {
      starts.push(arg);
      return { status: 'RUNNING' };
    },
    stopVm: async arg => {
      stops.push(arg);
      return { status: 'STOPPING' };
    },
    checkHealthz: async () => ({
      reachable: true,
      ok: true,
      status: 200,
      jugadoresOnline: 0,
      partidaActiva: false,
    }),
    logger: { info() {}, warn() {}, error() {} },
    ...deps,
  };

  const server = createApp({ config, deps: mergedDeps });
  activeServers.add(server);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    publicKeyHex,
    privateKey,
    config,
    enqueued,
    edits,
    starts,
    stops,
    getNowSec: () => currentNowSec,
    setNowSec: val => { currentNowSec = val; },
  };
}

afterEach(async () => {
  for (const srv of [...activeServers]) {
    activeServers.delete(srv);
    await new Promise(resolve => srv.close(resolve));
  }
});

test('Ed25519 signature verification validates authentic payloads and rejects tampering or stale timestamps', () => {
  const { publicKeyHex, privateKey } = makeEd25519Pair();
  const ts = '1750000000';
  const rawBody = Buffer.from(JSON.stringify({ type: 1 }), 'utf8');
  const sig = signBody(privateKey, ts, rawBody);

  assert.equal(verifyDiscordSignature({
    publicKeyHex,
    signatureHex: sig,
    timestamp: ts,
    rawBody,
    nowSec: 1750000010,
  }), true);

  // Tampered body
  assert.equal(verifyDiscordSignature({
    publicKeyHex,
    signatureHex: sig,
    timestamp: ts,
    rawBody: Buffer.from(JSON.stringify({ type: 2 }), 'utf8'),
    nowSec: 1750000010,
  }), false);

  // Tampered timestamp
  assert.equal(verifyDiscordSignature({
    publicKeyHex,
    signatureHex: sig,
    timestamp: '1750000001',
    rawBody,
    nowSec: 1750000010,
  }), false);

  // Expired timestamp (> 300s skew)
  assert.equal(verifyDiscordSignature({
    publicKeyHex,
    signatureHex: sig,
    timestamp: ts,
    rawBody,
    nowSec: 1750000500,
  }), false);

  // Missing/malformed headers
  assert.equal(verifyDiscordSignature({
    publicKeyHex,
    signatureHex: 'abc',
    timestamp: ts,
    rawBody,
    nowSec: 1750000010,
  }), false);
});

test('command definition and authorization enforce fail-closed guild, channel, role, and admin checks', () => {
  assert.equal(COMMAND_DEFINITION.name, 'bingoelus');
  assert.deepEqual(COMMAND_DEFINITION.options.map(o => o.name), ['estado', 'encender', 'apagar']);
  assert.equal(COMMAND_DEFINITION.options[2].options[0].name, 'forzar');

  const baseConfig = {
    allowedGuildId: 'guild-1',
    allowedChannelIds: ['chan-mods'],
    allowedRoleIds: ['role-mod'],
    adminUserIds: ['user-admin'],
  };

  const sampleInteraction = {
    application_id: 'app-123',
    token: 'tok-abc',
    guild_id: 'guild-1',
    channel_id: 'chan-mods',
    member: { user: { id: 'user-mod', username: 'ModUno' }, roles: ['role-mod'] },
    data: {
      name: 'bingoelus',
      options: [{ type: 1, name: 'apagar', options: [{ name: 'forzar', type: 5, value: true }] }],
    },
  };
  const parsed = parseBingoelusCommand(sampleInteraction);
  assert.equal(parsed.action, 'apagar');
  assert.equal(parsed.forzar, true);
  assert.equal(isAuthorized(parsed, baseConfig).ok, true);

  assert.equal(isAuthorized({ ...parsed, guildId: 'other-guild' }, baseConfig).ok, false);
  assert.equal(isAuthorized({ ...parsed, channelId: 'chan-general' }, baseConfig).ok, false);
  assert.equal(isAuthorized({ ...parsed, roles: ['role-viewer'] }, baseConfig).ok, false);
  assert.equal(isAuthorized({ ...parsed, userId: 'user-admin', roles: [] }, baseConfig).ok, true);
  assert.equal(
    isAuthorized(parsed, { ...baseConfig, allowedRoleIds: [], adminUserIds: [] }).ok,
    false
  );
});

test('POST /interactions handles PING, signature rejection, authorization, Cloud Tasks enqueueing, and enqueue errors', async () => {
  const ctx = await startTestApp();

  async function postInteraction(bodyObj, { sigOverride, tsOverride } = {}) {
    const ts = tsOverride || String(ctx.getNowSec());
    const raw = JSON.stringify(bodyObj);
    const sig = sigOverride || signBody(ctx.privateKey, ts, raw);
    const resp = await fetch(`${ctx.baseUrl}/interactions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Signature-Ed25519': sig,
        'X-Signature-Timestamp': ts,
      },
      body: raw,
    });
    return { status: resp.status, json: await resp.json() };
  }

  // Healthz
  const healthResp = await fetch(`${ctx.baseUrl}/healthz`);
  assert.equal(healthResp.status, 200);
  assert.equal((await healthResp.json()).ok, true);

  // Bad signature -> 401
  const badSig = await postInteraction({ type: 1 }, { sigOverride: '0'.repeat(128) });
  assert.equal(badSig.status, 401);

  // PING -> type 1
  const ping = await postInteraction({ type: 1 });
  assert.equal(ping.status, 200);
  assert.deepEqual(ping.json, { type: 1 });

  // Unauthorized role -> ephemeral type 4
  const unauth = await postInteraction({
    type: 2,
    application_id: 'app-123',
    token: 'tok-1',
    guild_id: 'guild-1',
    channel_id: 'chan-mods',
    member: { user: { id: 'viewer-1', username: 'Viewer' }, roles: ['role-viewer'] },
    data: { name: 'bingoelus', options: [{ type: 1, name: 'encender' }] },
  });
  assert.equal(unauth.status, 200);
  assert.equal(unauth.json.type, 4);
  assert.equal(unauth.json.data.flags, 64);
  assert.equal(ctx.enqueued.length, 0);

  // Authorized encender -> enqueues Cloud Task and returns type 5 deferred
  const okCmd = await postInteraction({
    type: 2,
    application_id: 'app-123',
    token: 'tok-2',
    guild_id: 'guild-1',
    channel_id: 'chan-mods',
    member: { user: { id: 'mod-1', username: 'ModUno' }, roles: ['role-mod'] },
    data: { name: 'bingoelus', options: [{ type: 1, name: 'encender' }] },
  });
  assert.equal(okCmd.status, 200);
  assert.deepEqual(okCmd.json, { type: 5 });
  assert.equal(ctx.enqueued.length, 1);
  assert.equal(ctx.enqueued[0].payload.action, 'encender');
  assert.equal(ctx.enqueued[0].payload.interactionToken, 'tok-2');

  // Enqueue failure -> returns ephemeral error cleanly
  const failCtx = await startTestApp({
    deps: {
      enqueueVmTask: async () => {
        throw new Error('Queue unavailable');
      },
    },
  });
  const ts = String(failCtx.getNowSec());
  const raw = JSON.stringify({
    type: 2,
    application_id: 'app-123',
    token: 'tok-3',
    guild_id: 'guild-1',
    channel_id: 'chan-mods',
    member: { user: { id: 'mod-1', username: 'ModUno' }, roles: ['role-mod'] },
    data: { name: 'bingoelus', options: [{ type: 1, name: 'estado' }] },
  });
  const failResp = await fetch(`${failCtx.baseUrl}/interactions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Signature-Ed25519': signBody(failCtx.privateKey, ts, raw),
      'X-Signature-Timestamp': ts,
    },
    body: raw,
  });
  const failJson = await failResp.json();
  assert.equal(failResp.status, 200);
  assert.equal(failJson.type, 4);
  assert.equal(failJson.data.flags, 64);
  assert.match(failJson.data.content, /No se pudo encolar/);
});

test('POST /tasks/vm-action validates secret/OIDC and handles estado, encender, and apagar safety rules', async () => {
  // 1) OIDC + Secret enforcement
  const oidcCtx = await startTestApp({
    configOverrides: { verifyTaskOidc: true },
    deps: {
      verifyOidcToken: async ({ authorizationHeader }) => authorizationHeader === 'Bearer valid-oidc',
      getVmStatus: async () => ({ name: 'bingoelus-server', status: 'RUNNING', natIp: '34.175.155.97' }),
      checkHealthz: async () => ({
        reachable: true,
        ok: true,
        status: 200,
        jugadoresOnline: 12,
        partidaActiva: true,
      }),
    },
  });

  const badSecret = await fetch(`${oidcCtx.baseUrl}/tasks/vm-action`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Bingoelus-Task-Secret': 'wrong',
      Authorization: 'Bearer valid-oidc',
    },
    body: JSON.stringify({ action: 'estado', interactionToken: 'tok' }),
  });
  assert.equal(badSecret.status, 403);

  const badOidc = await fetch(`${oidcCtx.baseUrl}/tasks/vm-action`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Bingoelus-Task-Secret': oidcCtx.config.taskSecret,
      Authorization: 'Bearer bad-oidc',
    },
    body: JSON.stringify({ action: 'estado', interactionToken: 'tok' }),
  });
  assert.equal(badOidc.status, 403);

  const okEstado = await fetch(`${oidcCtx.baseUrl}/tasks/vm-action`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Bingoelus-Task-Secret': oidcCtx.config.taskSecret,
      Authorization: 'Bearer valid-oidc',
    },
    body: JSON.stringify({ action: 'estado', interactionToken: 'tok-estado', userId: 'mod-1' }),
  });
  assert.equal(okEstado.status, 200);
  assert.match(oidcCtx.edits.at(-1).content, /RUNNING/);
  assert.match(oidcCtx.edits.at(-1).content, /Jugadores online: \*\*12\*\*/);

  // 2) encender from TERMINATED polls until healthz is ready
  let healthCalls = 0;
  const startCtx = await startTestApp({
    deps: {
      getVmStatus: async () => ({ name: 'bingoelus-server', status: 'TERMINATED', natIp: '' }),
      checkHealthz: async () => {
        healthCalls += 1;
        return healthCalls >= 2
          ? { reachable: true, ok: true, status: 200, jugadoresOnline: 0, partidaActiva: false }
          : { reachable: false, ok: false, status: 0, jugadoresOnline: 0, partidaActiva: false };
      },
    },
  });
  const startResp = await fetch(`${startCtx.baseUrl}/tasks/vm-action`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Bingoelus-Task-Secret': startCtx.config.taskSecret,
    },
    body: JSON.stringify({ action: 'encender', interactionToken: 'tok-start', userId: 'mod-1' }),
  });
  assert.equal(startResp.status, 200);
  assert.equal(startCtx.starts.length, 1);
  assert.equal(startCtx.edits.length, 2);
  assert.match(startCtx.edits[0].content, /ha iniciado el encendido/);
  assert.match(startCtx.edits[1].content, /encendido y listo/);

  // 3) apagar blocks when partidaActiva=true without forzar, and proceeds with forzar=true
  let statusPolls = 0;
  const stopCtx = await startTestApp({
    deps: {
      getVmStatus: async () => {
        statusPolls += 1;
        // Calls: 1 = blocked check, 2 = forced initial check, 3 = polling check
        if (statusPolls >= 3) {
          return { name: 'bingoelus-server', status: 'TERMINATED', natIp: '' };
        }
        return { name: 'bingoelus-server', status: 'RUNNING', natIp: '34.175.155.97' };
      },
      checkHealthz: async () => ({
        reachable: true,
        ok: true,
        status: 200,
        jugadoresOnline: 45,
        partidaActiva: true,
      }),
    },
  });

  const blockedStop = await fetch(`${stopCtx.baseUrl}/tasks/vm-action`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Bingoelus-Task-Secret': stopCtx.config.taskSecret,
    },
    body: JSON.stringify({ action: 'apagar', forzar: false, interactionToken: 'tok-stop-1', userId: 'mod-1' }),
  });
  assert.equal(blockedStop.status, 200);
  assert.equal(stopCtx.stops.length, 0, 'stopVm must NOT run when partidaActiva is true and forzar=false');
  assert.match(stopCtx.edits.at(-1).content, /Apagado bloqueado/);
  assert.match(stopCtx.edits.at(-1).content, /forzar:True/);

  const forcedStop = await fetch(`${stopCtx.baseUrl}/tasks/vm-action`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Bingoelus-Task-Secret': stopCtx.config.taskSecret,
    },
    body: JSON.stringify({ action: 'apagar', forzar: true, interactionToken: 'tok-stop-2', userId: 'mod-1' }),
  });
  assert.equal(forcedStop.status, 200);
  assert.equal(stopCtx.stops.length, 1);
  assert.match(stopCtx.edits.at(-1).content, /apagada correctamente/);
});

test('deploy.sh enforces bash strict mode, passes bash -n, and supports --dry-run', (t) => {
  const src = fs.readFileSync(DEPLOY_SH_PATH, 'utf8');
  assert.match(src, /^#!\/usr\/bin\/env bash\r?\n/);
  assert.match(src, /^set -Eeuo pipefail\r?$/m);

  const bashExe = findRunnableBash();
  if (!bashExe) {
    t.skip('Runnable bash not available in this environment');
    return;
  }

  const normalized = src.replace(/\r\n/g, '\n');
  const syntaxCheck = spawnSync(bashExe, ['-n'], { input: normalized, encoding: 'utf8' });
  assert.equal(syntaxCheck.status, 0, `bash -n failed: ${syntaxCheck.stderr}`);

  const dryRun = spawnSync(bashExe, [toBashPath(DEPLOY_SH_PATH), '--dry-run'], { encoding: 'utf8' });
  assert.equal(dryRun.status, 0, `deploy.sh --dry-run failed: ${dryRun.stderr}`);
  assert.match(dryRun.stdout, /--location=europe-west1/);
  assert.match(dryRun.stdout, /\[DRY-RUN\] gcloud run deploy bingoelus-discord-vm-controller/);
  assert.match(dryRun.stdout, /\/interactions/);
});
