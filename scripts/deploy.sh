#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck disable=SC1091
source "$ROOT_DIR/scripts/lib.sh"
load_dotenv "$ROOT_DIR/.env"

APP_NAME="${APP_NAME:-reminder-bot}"
STACK_NAME="${STACK_NAME:-$APP_NAME}"
AWS_REGION="${AWS_REGION:-ap-south-1}"

DIST_DIR="$ROOT_DIR/dist"
ZIP_FILE="$DIST_DIR/function.zip"

OVERRIDES=("AppName=$APP_NAME")
[[ -n "${TIMEZONE:-}" ]] && OVERRIDES+=("Timezone=$TIMEZONE")
[[ -n "${LLM_BASE_URL:-}" ]] && OVERRIDES+=("LlmBaseUrl=$LLM_BASE_URL")
[[ -n "${LLM_MODEL:-}" ]] && OVERRIDES+=("LlmModel=$LLM_MODEL")
[[ -n "${LLM_MODELS:-}" ]] && OVERRIDES+=("LlmModels=$LLM_MODELS")
[[ -n "${EMAIL_FROM_NAME:-}" ]] && OVERRIDES+=("EmailFromName=$EMAIL_FROM_NAME")
[[ -n "${EMAIL_FROM:-}" ]] && OVERRIDES+=("EmailFrom=$EMAIL_FROM")
[[ -n "${EMAIL_TO:-}" ]] && OVERRIDES+=("EmailTo=$EMAIL_TO")
[[ -n "${ALLOWED_CHAT_IDS:-}" ]] && OVERRIDES+=("AllowedChatIds=$ALLOWED_CHAT_IDS")
[[ -n "${ALLOWED_TELEGRAM_CIDRS:-}" ]] && OVERRIDES+=("AllowedTelegramCidrs=$ALLOWED_TELEGRAM_CIDRS")
[[ -n "${ENFORCE_TELEGRAM_IP_ALLOWLIST:-}" ]] && OVERRIDES+=("EnforceTelegramIpAllowlist=$ENFORCE_TELEGRAM_IP_ALLOWLIST")
# [[ -n "${DISCORD_PUBLIC_KEY:-}" ]] && OVERRIDES+=("DiscordPublicKey=$DISCORD_PUBLIC_KEY")

echo "1/3 Deploying CloudFormation stack '$STACK_NAME' in region '$AWS_REGION'..."
aws cloudformation deploy \
  --region "$AWS_REGION" \
  --stack-name "$STACK_NAME" \
  --template-file "$ROOT_DIR/infra/template.yaml" \
  --parameter-overrides "${OVERRIDES[@]}" \
  --capabilities CAPABILITY_NAMED_IAM

echo "2/3 Packaging Lambda code..."
rm -rf "$DIST_DIR"
mkdir -p "$DIST_DIR"
(
  cd "$ROOT_DIR"
  zip -rq "$ZIP_FILE" src package.json
)

echo "3/3 Updating Lambda function code..."
aws lambda update-function-code \
  --region "$AWS_REGION" \
  --function-name "$APP_NAME" \
  --zip-file "fileb://$ZIP_FILE" \
  --output text \
  --query 'FunctionArn'

FUNCTION_URL=$(aws cloudformation describe-stacks \
  --region "$AWS_REGION" \
  --stack-name "$STACK_NAME" \
  --query "Stacks[0].Outputs[?OutputKey=='FunctionUrl'].OutputValue" \
  --output text)

echo ""
echo "Deployment complete!"
echo "Function URL: $FUNCTION_URL"
echo "  Telegram webhook: ${FUNCTION_URL}webhook/telegram"
# echo "  Discord endpoint: ${FUNCTION_URL}webhook/discord"
