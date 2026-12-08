'use strict';

const { COMMAND_DEFINITION } = require('./src/discord');

async function main() {
  const applicationId = (process.env.DISCORD_APPLICATION_ID || '').trim();
  const botToken = (process.env.DISCORD_BOT_TOKEN || '').trim();
  const guildId = (process.env.DISCORD_GUILD_ID || process.env.ALLOWED_GUILD_ID || '').trim();

  if (!applicationId || !botToken || !guildId) {
    console.error(
      'Faltan variables obligatorias: DISCORD_APPLICATION_ID, DISCORD_BOT_TOKEN y DISCORD_GUILD_ID.'
    );
    process.exit(1);
  }

  const url = `https://discord.com/api/v10/applications/${encodeURIComponent(applicationId)}/guilds/${encodeURIComponent(guildId)}/commands`;
  const resp = await fetch(url, {
    method: 'PUT',
    headers: {
      Authorization: `Bot ${botToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify([COMMAND_DEFINITION]),
  });

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    console.error(`Error al registrar /bingoelus en Discord (HTTP ${resp.status}): ${errText}`);
    process.exit(1);
  }

  const data = await resp.json();
  console.log(`Comando /${COMMAND_DEFINITION.name} registrado correctamente en guild ${guildId} (${data.length} comando).`);
}

main().catch(err => {
  console.error('Error inesperado:', err.message);
  process.exit(1);
});
