# Control de la VM de Bingoelus desde Discord (`/bingoelus`)

Servicio serverless en **Cloud Run + Cloud Tasks** (Node.js 20 sin dependencias externas) para que los moderadores puedan encender, apagar y consultar la VM `bingoelus-server` desde Discord usando **`/bingoelus`**.

## Arquitectura

1. Un moderador ejecuta `/bingoelus <estado|encender|apagar>` en Discord.
2. Discord envía una petición HTTP firmada (`Ed25519`) a `POST /interactions` en Cloud Run.
3. Cloud Run verifica la firma, comprueba `DISCORD_GUILD_ID`, canal y rol/admin (fallo cerrado), encola la acción en **Cloud Tasks** y responde en `< 300 ms` con estado diferido (`type: 5`, *«Pensando…»*).
4. Cloud Tasks llama a `POST /tasks/vm-action` (validado con `X-Bingoelus-Task-Secret` + token OIDC de la Service Account dedicada), ejecuta la operación sobre Compute Engine (`bingoelus-server`), espera a que `https://bingoelus.online/healthz` responda `200 OK` (al encender) o a que GCP confirme `TERMINATED` (al apagar), y edita el mensaje original en Discord.

## Subcomandos

- `/bingoelus estado` — Estado de la VM en GCE, disponibilidad de `https://bingoelus.online/healthz`, jugadores online y si hay partida activa.
- `/bingoelus encender` — Arranca `bingoelus-server` y avisa en cuanto el servidor web está listo para abrir el gestor.
- `/bingoelus apagar [forzar:True]` — Detiene la VM. Por seguridad, **bloquea** el apagado si detecta `partidaActiva: true` o `jugadoresOnline > 0` salvo que se indique `forzar: True`.

## Pasos de despliegue (una única vez)

1. **Crear aplicación en Discord Developer Portal** (`https://discord.com/developers/applications`):
   - Anota **Application ID** (`DISCORD_APPLICATION_ID`) y **Public Key** (`DISCORD_PUBLIC_KEY`).
   - En **Bot**, genera un token (`DISCORD_BOT_TOKEN`, solo necesario una vez para registrar `/bingoelus`).
   - En **OAuth2 / URL Generator**, marca `applications.commands` e invita la app a tu servidor (`DISCORD_GUILD_ID`).
2. **Desplegar en GCP** (con variables en un `.env` local o exportadas en shell):
   ```bash
   cp infra/discord-vm-controller/.env.example infra/discord-vm-controller/.env
   # Rellena los IDs de Discord en .env y ejecuta:
   bash infra/discord-vm-controller/deploy.sh --env-file infra/discord-vm-controller/.env
   ```
   El script imprime la URL final `https://<servicio>.run.app/interactions`.
3. **Configurar Discord Interactions Endpoint URL**:
   - En Developer Portal → **General Information** → **Interactions Endpoint URL**, pega `https://<servicio>.run.app/interactions` y guarda (Discord enviará un `PING` que el servicio responde automáticamente).
4. **Registrar el comando `/bingoelus`**:
   ```bash
   set -a && source infra/discord-vm-controller/.env && set +a
   node infra/discord-vm-controller/register-commands.js
   ```
5. En Discord → **Configuración del servidor → Integraciones**, comprueba que `/bingoelus` es visible para los roles de moderación elegidos (además del filtro obligatorio en el backend de Cloud Run).
