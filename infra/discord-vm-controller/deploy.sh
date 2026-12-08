#!/usr/bin/env bash
set -Eeuo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
DRY_RUN=0
ENV_FILE=""

usage() {
  cat <<'EOF'
Uso: deploy.sh [OPCIONES]

Despliega el controlador Discord (/bingoelus) en Cloud Run + Cloud Tasks (Always Free Tier):
1. Habilita APIs necesarias (run, cloudtasks, compute, artifactregistry, cloudbuild)
2. Crea Service Account dedicada y Custom Role acotado solo a bingoelus-server
3. Crea/actualiza cola Cloud Tasks bingoelus-vm-actions (--max-attempts=1)
4. Despliega el servicio Cloud Run (min-instances=0, max-instances=2, 256Mi)
5. Inyecta SERVICE_URL tras el despliegue y configura limpieza en Artifact Registry (keepCount=2)

Opciones:
  --env-file PATH   Carga variables desde un archivo .env antes de desplegar
  --dry-run         Muestra los comandos sin modificar GCP
  -h, --help        Muestra esta ayuda
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --env-file)
      [[ $# -ge 2 ]] || { echo "Error: --env-file requiere una ruta." >&2; exit 2; }
      ENV_FILE="$2"
      shift 2
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Opción no reconocida: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ -n "$ENV_FILE" ]]; then
  [[ -r "$ENV_FILE" ]] || { echo "Error: no se puede leer $ENV_FILE" >&2; exit 1; }
  set -a
  # shellcheck disable=SC1090
  source "$ENV_FILE"
  set +a
fi

PROJECT_ID="${GCP_PROJECT_ID:-bingoelus}"
REGION="${GCP_REGION:-europe-southwest1}"
VM_ZONE="${VM_ZONE:-europe-southwest1-c}"
VM_NAME="${VM_NAME:-bingoelus-server}"
SERVICE_NAME="${CLOUD_RUN_SERVICE:-bingoelus-discord-vm-controller}"
QUEUE_NAME="${TASKS_QUEUE:-bingoelus-vm-actions}"
TASKS_LOCATION="${TASKS_LOCATION:-europe-west1}"
PUBLIC_HEALTH_URL="${PUBLIC_HEALTH_URL:-https://bingoelus.online/healthz}"

SA_NAME="bingoelus-vm-controller"
SA_EMAIL="${SA_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"
ROLE_ID="bingoelusVmController"
AR_REPO="cloud-run-source-deploy"

DISCORD_APPLICATION_ID="${DISCORD_APPLICATION_ID:-}"
DISCORD_PUBLIC_KEY="${DISCORD_PUBLIC_KEY:-}"
DISCORD_GUILD_ID="${DISCORD_GUILD_ID:-}"
DISCORD_ALLOWED_ROLE_IDS="${DISCORD_ALLOWED_ROLE_IDS:-}"
DISCORD_ALLOWED_CHANNEL_IDS="${DISCORD_ALLOWED_CHANNEL_IDS:-}"
DISCORD_ADMIN_USER_IDS="${DISCORD_ADMIN_USER_IDS:-}"
TASK_SECRET="${TASK_SECRET:-}"

if [[ "$DRY_RUN" -eq 0 ]]; then
  command -v gcloud >/dev/null 2>&1 || { echo "Error: falta gcloud CLI." >&2; exit 1; }
  [[ -n "$DISCORD_APPLICATION_ID" ]] || { echo "Error: falta DISCORD_APPLICATION_ID." >&2; exit 1; }
  [[ -n "$DISCORD_PUBLIC_KEY" ]] || { echo "Error: falta DISCORD_PUBLIC_KEY." >&2; exit 1; }
  [[ -n "$DISCORD_GUILD_ID" ]] || { echo "Error: falta DISCORD_GUILD_ID." >&2; exit 1; }
  if [[ -z "$DISCORD_ALLOWED_ROLE_IDS" && -z "$DISCORD_ADMIN_USER_IDS" ]]; then
    echo "Error: define al menos DISCORD_ALLOWED_ROLE_IDS o DISCORD_ADMIN_USER_IDS." >&2
    exit 1
  fi
fi

if [[ -z "$TASK_SECRET" ]]; then
  if [[ "$DRY_RUN" -eq 1 ]]; then
    TASK_SECRET="dry-run-task-secret"
  elif command -v openssl >/dev/null 2>&1; then
    TASK_SECRET="$(openssl rand -hex 32)"
  else
    TASK_SECRET="$(node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))")"
  fi
fi

run_cmd() {
  if [[ "$DRY_RUN" -eq 1 ]]; then
    printf '[DRY-RUN] %s\n' "$*"
  else
    "$@"
  fi
}

echo "=== 1. Habilitar APIs en proyecto ${PROJECT_ID} ==="
run_cmd gcloud services enable \
  run.googleapis.com \
  cloudtasks.googleapis.com \
  compute.googleapis.com \
  artifactregistry.googleapis.com \
  cloudbuild.googleapis.com \
  --project="$PROJECT_ID"

echo "=== 2. Crear Service Account dedicada (${SA_EMAIL}) y Custom Role (${ROLE_ID}) ==="
if [[ "$DRY_RUN" -eq 1 ]] || ! gcloud iam service-accounts describe "$SA_EMAIL" --project="$PROJECT_ID" >/dev/null 2>&1; then
  run_cmd gcloud iam service-accounts create "$SA_NAME" \
    --project="$PROJECT_ID" \
    --display-name="Bingoelus Discord VM Controller"
fi

if [[ "$DRY_RUN" -eq 1 ]] || ! gcloud iam roles describe "$ROLE_ID" --project="$PROJECT_ID" >/dev/null 2>&1; then
  run_cmd gcloud iam roles create "$ROLE_ID" \
    --project="$PROJECT_ID" \
    --title="Bingoelus VM Controller" \
    --description="Permite consultar, encender y apagar únicamente la VM de Bingoelus" \
    --permissions="compute.instances.get,compute.instances.start,compute.instances.stop" \
    --stage="GA"
else
  run_cmd gcloud iam roles update "$ROLE_ID" \
    --project="$PROJECT_ID" \
    --permissions="compute.instances.get,compute.instances.start,compute.instances.stop"
fi

TARGET_INSTANCE="projects/${PROJECT_ID}/zones/${VM_ZONE}/instances/${VM_NAME}"
run_cmd gcloud projects add-iam-policy-binding "$PROJECT_ID" \
  --member="serviceAccount:${SA_EMAIL}" \
  --role="projects/${PROJECT_ID}/roles/${ROLE_ID}" \
  --condition="expression=resource.name == '${TARGET_INSTANCE}',title=bingoelus-vm-only,description=Restringe compute.instances a ${VM_NAME}" \
  --quiet >/dev/null

run_cmd gcloud projects add-iam-policy-binding "$PROJECT_ID" \
  --member="serviceAccount:${SA_EMAIL}" \
  --role="roles/cloudtasks.enqueuer" \
  --condition=None \
  --quiet >/dev/null

run_cmd gcloud iam service-accounts add-iam-policy-binding "$SA_EMAIL" \
  --project="$PROJECT_ID" \
  --member="serviceAccount:${SA_EMAIL}" \
  --role="roles/iam.serviceAccountUser" \
  --quiet >/dev/null

echo "=== 3. Crear o actualizar cola Cloud Tasks (${QUEUE_NAME} @ ${TASKS_LOCATION}) ==="
if [[ "$DRY_RUN" -eq 1 ]] || ! gcloud tasks queues describe "$QUEUE_NAME" --location="$TASKS_LOCATION" --project="$PROJECT_ID" >/dev/null 2>&1; then
  run_cmd gcloud tasks queues create "$QUEUE_NAME" \
    --location="$TASKS_LOCATION" \
    --project="$PROJECT_ID" \
    --max-attempts=1 \
    --max-concurrent-dispatches=1
else
  run_cmd gcloud tasks queues update "$QUEUE_NAME" \
    --location="$TASKS_LOCATION" \
    --project="$PROJECT_ID" \
    --max-attempts=1 \
    --max-concurrent-dispatches=1
fi

echo "=== 4. Desplegar Cloud Run (${SERVICE_NAME} @ ${REGION}) ==="
ENV_PAIRS="^@^DISCORD_APPLICATION_ID=${DISCORD_APPLICATION_ID}@DISCORD_PUBLIC_KEY=${DISCORD_PUBLIC_KEY}@DISCORD_GUILD_ID=${DISCORD_GUILD_ID}@DISCORD_ALLOWED_ROLE_IDS=${DISCORD_ALLOWED_ROLE_IDS}@DISCORD_ALLOWED_CHANNEL_IDS=${DISCORD_ALLOWED_CHANNEL_IDS}@DISCORD_ADMIN_USER_IDS=${DISCORD_ADMIN_USER_IDS}@GCP_PROJECT_ID=${PROJECT_ID}@VM_ZONE=${VM_ZONE}@VM_NAME=${VM_NAME}@TASKS_LOCATION=${TASKS_LOCATION}@TASKS_QUEUE=${QUEUE_NAME}@TASK_SECRET=${TASK_SECRET}@TASK_SERVICE_ACCOUNT_EMAIL=${SA_EMAIL}@PUBLIC_HEALTH_URL=${PUBLIC_HEALTH_URL}"

if [[ "$DRY_RUN" -eq 1 ]]; then
  echo "[DRY-RUN] gcloud run deploy ${SERVICE_NAME} --source ${SCRIPT_DIR} --region=${REGION} --project=${PROJECT_ID} --service-account=${SA_EMAIL} --min-instances=0 --max-instances=2 --memory=256Mi --timeout=180s --allow-unauthenticated --set-env-vars=<ENV_VARS>"
  SERVICE_URL="https://${SERVICE_NAME}-dryrun.${REGION}.run.app"
else
  gcloud run deploy "$SERVICE_NAME" \
    --source="$SCRIPT_DIR" \
    --region="$REGION" \
    --project="$PROJECT_ID" \
    --service-account="$SA_EMAIL" \
    --min-instances=0 \
    --max-instances=2 \
    --memory=256Mi \
    --cpu=1 \
    --timeout=180s \
    --allow-unauthenticated \
    --set-env-vars="$ENV_PAIRS"
  SERVICE_URL="$(gcloud run services describe "$SERVICE_NAME" --region="$REGION" --project="$PROJECT_ID" --format='value(status.url)')"
fi

echo "=== 5. Fijar SERVICE_URL en Cloud Run ==="
run_cmd gcloud run services update "$SERVICE_NAME" \
  --region="$REGION" \
  --project="$PROJECT_ID" \
  --update-env-vars="SERVICE_URL=${SERVICE_URL}"

echo "=== 6. Política de retención en Artifact Registry (conservar últimas 2 versiones) ==="
POLICY_FILE="$(mktemp)"
trap 'rm -f "$POLICY_FILE"' EXIT
cat > "$POLICY_FILE" <<'JSON'
[
  {
    "name": "keep-latest-two",
    "action": { "type": "Keep" },
    "mostRecentVersions": { "keepCount": 2 }
  },
  {
    "name": "delete-older",
    "action": { "type": "Delete" },
    "condition": { "tagState": "ANY", "olderThan": "86400s" }
  }
]
JSON
run_cmd gcloud artifacts repositories set-cleanup-policies "$AR_REPO" \
  --location="$REGION" \
  --project="$PROJECT_ID" \
  --policy="$POLICY_FILE" \
  --no-dry-run || true

echo ""
echo "Despliegue completado."
echo "Interactions Endpoint URL para Discord Developer Portal:"
echo "  ${SERVICE_URL}/interactions"
