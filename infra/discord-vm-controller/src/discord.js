'use strict';

const crypto = require('node:crypto');

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

const COMMAND_DEFINITION = {
  name: 'bingoelus',
  description: 'Controla el servidor de Bingoelus en Google Cloud Platform',
  default_member_permissions: null,
  dm_permission: false,
  options: [
    {
      type: 1,
      name: 'estado',
      description: 'Consulta el estado de la VM y de https://bingoelus.online',
    },
    {
      type: 1,
      name: 'encender',
      description: 'Enciende la VM de Bingoelus y avisa cuando esté lista',
    },
    {
      type: 1,
      name: 'apagar',
      description: 'Apaga la VM de Bingoelus (bloqueado si hay partida o jugadores)',
      options: [
        {
          type: 5,
          name: 'forzar',
          description: 'Forzar el apagado aunque haya partida activa o jugadores online',
          required: false,
        },
      ],
    },
  ],
};

function verifyDiscordSignature({
  publicKeyHex,
  signatureHex,
  timestamp,
  rawBody,
  nowSec = Math.floor(Date.now() / 1000),
  maxSkewSec = 300,
}) {
  if (
    typeof publicKeyHex !== 'string' ||
    typeof signatureHex !== 'string' ||
    typeof timestamp !== 'string' ||
    !/^[0-9a-fA-F]{64}$/.test(publicKeyHex) ||
    !/^[0-9a-fA-F]{128}$/.test(signatureHex) ||
    !/^\d{1,15}$/.test(timestamp)
  ) {
    return false;
  }

  const tsSec = Number(timestamp);
  if (!Number.isFinite(tsSec) || Math.abs(nowSec - tsSec) > maxSkewSec) {
    return false;
  }

  try {
    const pubBytes = Buffer.from(publicKeyHex, 'hex');
    const sigBytes = Buffer.from(signatureHex, 'hex');
    const bodyBytes = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody || ''), 'utf8');
    const spkiDer = Buffer.concat([ED25519_SPKI_PREFIX, pubBytes]);
    const publicKey = crypto.createPublicKey({ key: spkiDer, format: 'der', type: 'spki' });
    const message = Buffer.concat([Buffer.from(timestamp, 'utf8'), bodyBytes]);
    return crypto.verify(null, message, publicKey, sigBytes);
  } catch {
    return false;
  }
}

function parseBingoelusCommand(interaction = {}) {
  const member = interaction.member && typeof interaction.member === 'object' ? interaction.member : {};
  const user = (member.user && typeof member.user === 'object')
    ? member.user
    : (interaction.user && typeof interaction.user === 'object' ? interaction.user : {});
  const data = interaction.data && typeof interaction.data === 'object' ? interaction.data : {};
  const sub = Array.isArray(data.options) && data.options.length > 0 ? data.options[0] : {};
  const subOptions = Array.isArray(sub.options) ? sub.options : [];
  const forzarOpt = subOptions.find(opt => opt && opt.name === 'forzar');

  return {
    commandName: typeof data.name === 'string' ? data.name : '',
    action: typeof sub.name === 'string' ? sub.name : '',
    forzar: Boolean(forzarOpt && forzarOpt.value === true),
    applicationId: typeof interaction.application_id === 'string' ? interaction.application_id : '',
    interactionToken: typeof interaction.token === 'string' ? interaction.token : '',
    guildId: typeof interaction.guild_id === 'string' ? interaction.guild_id : '',
    channelId: typeof interaction.channel_id === 'string' ? interaction.channel_id : '',
    userId: typeof user.id === 'string' ? user.id : '',
    username: typeof user.global_name === 'string' && user.global_name
      ? user.global_name
      : (typeof user.username === 'string' ? user.username : 'desconocido'),
    roles: Array.isArray(member.roles) ? member.roles.filter(r => typeof r === 'string') : [],
  };
}

function isAuthorized(parsed, config) {
  if (!parsed || !parsed.guildId) {
    return { ok: false, reason: '⛔ Este comando solo puede usarse dentro del servidor de Discord.' };
  }
  if (config.allowedGuildId && parsed.guildId !== config.allowedGuildId) {
    return { ok: false, reason: '⛔ Servidor de Discord no autorizado.' };
  }
  if (config.allowedChannelIds.length > 0 && !config.allowedChannelIds.includes(parsed.channelId)) {
    return { ok: false, reason: '⛔ Este canal no está autorizado para controlar la VM.' };
  }
  if (config.allowedRoleIds.length === 0 && config.adminUserIds.length === 0) {
    return { ok: false, reason: '⛔ No hay roles ni administradores autorizados configurados.' };
  }

  const isAdmin = Boolean(parsed.userId) && config.adminUserIds.includes(parsed.userId);
  const hasRole = parsed.roles.some(roleId => config.allowedRoleIds.includes(roleId));
  if (!isAdmin && !hasRole) {
    return { ok: false, reason: '⛔ Solo los moderadores o administradores autorizados pueden usar `/bingoelus`.' };
  }

  return { ok: true };
}

async function editOriginalInteractionResponse({
  applicationId,
  interactionToken,
  content,
  fetchImpl = fetch,
}) {
  if (!applicationId || !interactionToken) {
    throw new Error('Faltan applicationId o interactionToken para editar la respuesta en Discord.');
  }
  const url = `https://discord.com/api/v10/webhooks/${encodeURIComponent(applicationId)}/${encodeURIComponent(interactionToken)}/messages/@original`;
  const resp = await fetchImpl(url, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content }),
  });
  if (!resp.ok) {
    const body = await resp.text().catch(() => '');
    throw new Error(`Discord API HTTP ${resp.status}: ${body || 'sin detalle'}`);
  }
  return await resp.json().catch(() => ({}));
}

module.exports = {
  COMMAND_DEFINITION,
  verifyDiscordSignature,
  parseBingoelusCommand,
  isAuthorized,
  editOriginalInteractionResponse,
};
