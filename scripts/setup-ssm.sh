#!/usr/bin/env bash
set -euo pipefail

# Stores ONLY sensitive secrets in AWS SSM Parameter Store (Standard SecureString).
# Non-secret config lives directly in Lambda Environment Variables via infra/template.yaml.

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck disable=SC1091
source "$ROOT_DIR/scripts/lib.sh"
load_dotenv "$ROOT_DIR/.env"

AWS_REGION="${AWS_REGION:-ap-south-1}"
SSM_PREFIX="${SSM_PREFIX:-/reminder-bot/}"

put_secret() {
  local name="$1"
  local value="${2:-}"

  if [[ -z "$value" ]]; then
    echo "Skipping empty secret: ${SSM_PREFIX}${name}"
    return 0
  fi

  aws ssm put-parameter \
    --region "$AWS_REGION" \
    --name "${SSM_PREFIX}${name}" \
    --value "$value" \
    --type SecureString \
    --tier Standard \
    --overwrite >/dev/null

  echo "Stored SecureString: ${SSM_PREFIX}${name}"
}

put_secret "LLM_API_KEY" "${LLM_API_KEY:-}"
put_secret "MAILTRAP_API_KEY" "${MAILTRAP_API_KEY:-}"
put_secret "TELEGRAM_SECRET_TOKEN" "${TELEGRAM_SECRET_TOKEN:-}"
put_secret "TELEGRAM_BOT_TOKEN" "${TELEGRAM_BOT_TOKEN:-}"

echo "Done updating secrets in SSM Parameter Store under ${SSM_PREFIX}"
