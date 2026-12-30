#!/usr/bin/env bash
# Creates or updates everything the engine needs on Google Cloud. Safe to
# repeat. Needs `gcloud auth login` first.
#
#   PROJECT=<id> ./scripts/cloud-run/setup.sh base            APIs, accounts, registry, secret
#   PROJECT=<id> ./scripts/cloud-run/setup.sh secret <file>   new version of the settings file
#   PROJECT=<id> ./scripts/cloud-run/setup.sh deploy <tag>    the jobs and the API service
#   PROJECT=<id> ./scripts/cloud-run/setup.sh github <owner/repo>  let v* tags deploy
set -euo pipefail

PROJECT=${PROJECT:?set PROJECT to the Google Cloud project id}
REGION=${REGION:-asia-south1}
OWNER=${OWNER:-jayampathiw}
# A pull-through copy of ghcr.io: Google fetches the public release image
# itself, so nothing is copied from here.
SOURCE="ghcr.io/$OWNER/signal-studio-worker"
IMAGE="$REGION-docker.pkg.dev/$PROJECT/ghcr/$OWNER/signal-studio-worker"
API_SA="ss-api@$PROJECT.iam.gserviceaccount.com"
JOB_SA="ss-job@$PROJECT.iam.gserviceaccount.com"
DEPLOY_SA="ss-deploy@$PROJECT.iam.gserviceaccount.com"
SECRET=engine-env
ENV_FILE=/secrets/engine.env
JOBS=(ss-render ss-render-long ss-publish)

g() { gcloud --project "$PROJECT" --quiet "$@"; }
exists() { "$@" >/dev/null 2>&1; }

account() {
  exists g iam service-accounts describe "$1@$PROJECT.iam.gserviceaccount.com" ||
    g iam service-accounts create "$1" --display-name "$2"
}

base() {
  g services enable run.googleapis.com artifactregistry.googleapis.com \
    secretmanager.googleapis.com iamcredentials.googleapis.com sts.googleapis.com

  exists g artifacts repositories describe ghcr --location "$REGION" ||
    g artifacts repositories create ghcr --location "$REGION" --repository-format docker \
      --mode remote-repository --remote-docker-repo https://ghcr.io
  local policy
  policy=$(mktemp)
  cat >"$policy" <<'JSON'
[
  {"name": "keep-last-3", "action": {"type": "Keep"}, "mostRecentVersions": {"keepCount": 3}},
  {"name": "delete-older", "action": {"type": "Delete"}, "condition": {"tagState": "any", "olderThan": "1d"}}
]
JSON
  g artifacts repositories set-cleanup-policies ghcr --location "$REGION" \
    --policy "$policy" --no-dry-run >/dev/null
  rm "$policy"

  account ss-api "Engine API"
  account ss-job "Engine jobs"
  account ss-deploy "Engine releases from GitHub"

  exists g secrets describe "$SECRET" ||
    g secrets create "$SECRET" --replication-policy user-managed --locations "$REGION"
  for sa in "$API_SA" "$JOB_SA"; do
    g secrets add-iam-policy-binding "$SECRET" --member "serviceAccount:$sa" \
      --role roles/secretmanager.secretAccessor >/dev/null
  done

  # Starting a job with arguments, and nothing else.
  exists g iam roles describe ssJobStarter ||
    g iam roles create ssJobStarter --title "Start engine jobs" \
      --permissions run.jobs.run,run.jobs.runWithOverrides
}

secret() {
  local file=${1:?path to the settings file}
  g secrets versions add "$SECRET" --data-file "$file"
  # Only the newest version is read. Six are free, and disabled ones count.
  g secrets versions list "$SECRET" --filter 'state!=DESTROYED' --sort-by '~createTime' \
    --format 'value(name)' | tail -n +4 | while read -r version; do
    g secrets versions destroy "$version" --secret "$SECRET"
  done
}

job() {
  local name=$1 cpu=$2 memory=$3 timeout=$4 tabs=$5 image=$6
  # The queue does its own retries, so Cloud Run must not.
  g run jobs deploy "$name" --region "$REGION" --image "$image" \
    --service-account "$JOB_SA" --cpu "$cpu" --memory "$memory" --task-timeout "$timeout" \
    --max-retries 0 --tasks 1 --set-secrets "$ENV_FILE=$SECRET:latest" \
    --set-env-vars "REMOTION_CONCURRENCY=$tabs" \
    --command "node,--env-file=$ENV_FILE,--experimental-strip-types,apps/worker/src/cli.ts" \
    --args test-alert
  g run jobs add-iam-policy-binding "$name" --region "$REGION" \
    --member "serviceAccount:$API_SA" --role "projects/$PROJECT/roles/ssJobStarter" >/dev/null
}

deploy() {
  local tag=${1:?image tag} digest image
  # By digest: the pull-through copy can hold on to an old answer for a tag.
  digest=$(docker buildx imagetools inspect --raw "$SOURCE:$tag" | sha256sum | cut -d' ' -f1)
  image="$IMAGE@sha256:$digest"
  job ss-render 2 8Gi 1h 1 "$image"
  job ss-render-long 4 16Gi 6h 3 "$image"
  job ss-publish 1 2Gi 15m 1 "$image"
  # Public address: every route checks an API key, a login or the tick secret.
  g run deploy ss-api --region "$REGION" --image "$image" --service-account "$API_SA" \
    --cpu 1 --memory 1Gi --min-instances 0 --max-instances 2 --concurrency 20 --timeout 120 \
    --allow-unauthenticated --set-secrets "$ENV_FILE=$SECRET:latest" \
    --set-env-vars "DISPATCH_MODE=cloudrun,CLOUD_RUN_PROJECT=$PROJECT,CLOUD_RUN_REGION=$REGION" \
    --command node "--args=--env-file=$ENV_FILE,--experimental-strip-types,apps/api/src/index.ts"
}

github() {
  local repo=${1:?owner/repo}
  local number pool
  number=$(g projects describe "$PROJECT" --format 'value(projectNumber)')
  pool="projects/$number/locations/global/workloadIdentityPools/github"
  exists g iam workload-identity-pools describe github --location global ||
    g iam workload-identity-pools create github --location global --display-name GitHub
  exists g iam workload-identity-pools providers describe tags --location global \
    --workload-identity-pool github ||
    g iam workload-identity-pools providers create-oidc tags --location global \
      --workload-identity-pool github --issuer-uri https://token.actions.githubusercontent.com \
      --attribute-mapping 'google.subject=assertion.sub,attribute.repository=assertion.repository' \
      --attribute-condition "assertion.repository == '$repo' && assertion.ref.startsWith('refs/tags/v')"

  g iam service-accounts add-iam-policy-binding "$DEPLOY_SA" \
    --role roles/iam.workloadIdentityUser \
    --member "principalSet://iam.googleapis.com/$pool/attribute.repository/$repo" >/dev/null
  g artifacts repositories add-iam-policy-binding ghcr --location "$REGION" \
    --member "serviceAccount:$DEPLOY_SA" --role roles/artifactregistry.reader >/dev/null
  for sa in "$API_SA" "$JOB_SA"; do
    g iam service-accounts add-iam-policy-binding "$sa" \
      --member "serviceAccount:$DEPLOY_SA" --role roles/iam.serviceAccountUser >/dev/null
  done
  for name in "${JOBS[@]}"; do
    g run jobs add-iam-policy-binding "$name" --region "$REGION" \
      --member "serviceAccount:$DEPLOY_SA" --role roles/run.developer >/dev/null
  done
  g run services add-iam-policy-binding ss-api --region "$REGION" \
    --member "serviceAccount:$DEPLOY_SA" --role roles/run.developer >/dev/null

  echo "Set these GitHub Actions secrets:"
  echo "  GCP_PROJECT       $PROJECT"
  echo "  GCP_WIF_PROVIDER  $pool/providers/tags"
}

command=${1:?base | secret | deploy | github}
shift
case $command in
  base | secret | deploy | github) "$command" "$@" ;;
  *) echo "unknown command: $command" >&2; exit 1 ;;
esac
