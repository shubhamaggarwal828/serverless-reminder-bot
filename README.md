# Omnichannel Serverless Reminder Bot (AWS Always Free Edition)

AI-powered reminder bot accepting natural-language messages from **Telegram** and **Discord**, storing reminders in **DynamoDB**, parsing dates/tasks in **`Asia/Kolkata`**, and sending a daily 8:00 AM IST email digest via **Mailtrap**.

## Architecture (AWS Always Free)

```mermaid
flowchart LR
  TG["Telegram User"] -->|"POST /webhook/telegram"| FN["AWS Lambda + Function URL (nodejs22.x, arm64)"]
  EB["EventBridge Scheduler (08:00 IST daily)"] -->|"action: daily-digest"| FN

  FN -->|"Cached secrets"| SSM["AWS SSM Parameter Store (SecureString)"]
  FN -->|"NL parse + model fallback"| LLM["Groq / OpenAI-Compatible API"]
  FN -->|"GSI queries & O(1) keys"| DDB["Amazon DynamoDB (+ gsi_status_date)"]

  FN -->|"HTML + text digest"| MT["Mailtrap Sending API"]
  FN -->|"Interactive cards (IPv4 + retries)"| TGAPI["Telegram Bot API"]
  MT --> INBOX["Email Inbox"]
  TGAPI --> TG
```

- **AWS Lambda + Lambda Function URL (`arm64`, `nodejs22.x`)**: Webhook receiver & daily digest runner (1M req/mo, 400k GB-s/mo Always Free; avoids API Gateway costs).
- **Amazon DynamoDB**: Provisioned `5 RCU / 5 WCU` on table + `gsi_status_date` GSI (`10 RCU / 10 WCU` total, well within 25 RCU / 25 WCU & 25 GB Always Free).
- **Amazon EventBridge Scheduler**: Triggers `cron(0 8 * * ? *)` in `Asia/Kolkata` (14M invocations/mo Always Free).
- **AWS SSM Parameter Store**: Standard parameters + `SecureString` with default `aws/ssm` KMS key (cached in Lambda memory to stay well under the 20k/mo KMS Always Free limit).
- **LLM API**: OpenAI-compatible chat completions with automatic fallback across **Groq** models (`qwen/qwen3.8-27b` → `openai/gpt-oss-120b` → `openai/gpt-oss-20b`, standing free tier) and configurable for **xAI Grok** (`https://api.x.ai/v1`).
- **Email**: **Mailtrap** Email Sending API (`https://send.api.mailtrap.io/api/send`, Free tier includes 1 verified sending domain).

## Request & Daily Digest Flow

```mermaid
sequenceDiagram
  autonumber
  participant User as Telegram User
  participant EB as EventBridge (08:00 IST)
  participant Lambda as Reminder Bot Lambda
  participant AI as LLM API (Groq)
  participant DB as DynamoDB
  participant Email as Mailtrap API

  Note over User,DB: Interactive Webhook Flow
  User->>Lambda: Message or inline button callback
  Lambda->>Lambda: Verify Telegram CIDR + secret token + chat ID
  alt Fast command (today, list, week, done #1, ...)
    Lambda->>DB: Query / update task(s)
  else Natural language / Hinglish
    Lambda->>AI: Parse intent, dates & advance alerts
    AI-->>Lambda: Structured JSON tasks/actions
    Lambda->>DB: Store / update reminder(s)
  end
  Lambda-->>User: Reply or interactive task cards

  Note over EB,Email: 8:00 AM IST Morning Digest
  EB->>Lambda: Trigger daily-digest
  Lambda->>DB: Collect overdue + today + 7d/15d alerts
  opt Reminders found
    Lambda->>Email: Send styled HTML digest
    Lambda->>User: Push morning interactive cards
  end
```

## Commands & Safe Completion

Every saved reminder gets a short numeric key (`#1`, `#2`, ...).
- **Add tasks (natural language / Hinglish / multi-day ranges)**: e.g. `"kutte ko doodh pilana hai for 10 days from 10 dec"` expands into 10 daily reminders. Renewal/expiry tasks (insurance, PUCC, DL, passport, EMI, etc.) automatically email **15 days before, 7 days before, and on the due day**.
- **Tasks for today (interactive cards)**: `today` (or `list tasks for the day`) shows overdue, due-today, and 7d/15d alerts with inline **Done**, **Move Date**, **Delete**, and (for renewals) **Done & +6M / +1Y** buttons under each task.
- **Upcoming lookahead**: `week` (`/week`, next 7 days) or `month` (`/month`, next 30 days) with interactive action buttons.
- **8:00 AM IST Daily Push**: EventBridge sends both the styled Mailtrap email AND interactive Telegram cards for overdue/today/7d/15d tasks.
- **List open reminders (interactive cards)**: `list` or `pending` (sorted by due date, then key) with inline action buttons beneath each task.
- **Complete**: Tap **Done** or reply `done 2` / `done 1, 2` / `done creta`.
- **Delete**: Tap **Delete**, reply `delete 12` / `delete creta`, or send `delete all` to wipe all tasks and reset keys back to `#1`.
- **Clear completed**: `clear completed` deletes all completed tasks.
- **Edit / Reschedule**: Tap **Move Date** on any task card (Today, Tomorrow, +7 Days, +1 Month, or Custom Date), or send `move #7 to 25 oct 2027` / `rename #10 to Renew Creta PUCC`.
- **Email on demand**: `email` (or `digest`) sends today's due reminders right now; `email all` emails all pending reminders.
- **History / Help**: `history` (or `completed`) and `help`.

## Prerequisites

- **Node.js `>=20`** (for local testing; AWS Lambda runs `nodejs22.x`)
- **AWS CLI v2** configured (`aws configure`) with permissions for CloudFormation, Lambda, DynamoDB, IAM, SSM Parameter Store, EventBridge Scheduler, and CloudWatch Logs
- **`zip`** CLI (used by `scripts/deploy.sh` to package the Lambda bundle)
- Accounts / API keys for:
  - **Telegram** (bot token via `@BotFather`)
  - **Groq** (`https://console.groq.com`, free tier) or any OpenAI-compatible LLM endpoint (e.g. xAI Grok)
  - **Mailtrap** (`https://mailtrap.io`, Email Sending API with a verified sending domain)

## Installation & Deployment Guide

### 1. Clone & Verify Locally

```bash
git clone https://github.com/shubhamaggarwal828/serverless-reminder-bot.git
cd serverless-reminder-bot
npm install
npm test
```

### 2. Gather Credentials

#### Telegram
1. **`TELEGRAM_BOT_TOKEN`**: Open Telegram, message **`@BotFather`**, send `/newbot`, choose a name & username ending in `bot`, and copy the HTTP API token.
2. **`TELEGRAM_SECRET_TOKEN`**: Generate any random alphanumeric/`_`/`-` string (e.g. `openssl rand -hex 24`).
3. **Your Telegram Chat ID** (for `ALLOWED_CHAT_IDS`): Message **`@userinfobot`** on Telegram and copy your numeric `Id`.

#### Groq (LLM) & Mailtrap (Email)
1. **`LLM_API_KEY`**: Create a free API key at [Groq Console](https://console.groq.com/keys) (or set `LLM_BASE_URL=https://api.x.ai/v1` for xAI Grok).
2. **`MAILTRAP_API_KEY`**: In Mailtrap → **Sending Domains** → verify a domain → copy your Email Sending API token, and set `EMAIL_FROM` to an address on that domain.

#### Discord *(Optional / Currently Paused)*
> [!NOTE]
> The `/webhook/discord` route is currently paused in `src/index.mjs` and `scripts/deploy.sh` while Telegram is the primary client.
1. Go to the **Discord Developer Portal** (`https://discord.com/developers/applications`) → **New Application**.
2. **`DISCORD_PUBLIC_KEY`**: Under **General Information**, copy **Public Key**.
3. **Your Discord User ID** (for `ALLOWED_CHAT_IDS`): In Discord app → **Settings → Advanced → Developer Mode** ON → right-click your profile → **Copy User ID**.
4. *(If re-enabled)* Paste `${FUNCTION_URL}webhook/discord` into **General Information → Interactions Endpoint URL** and register `/remind`:
   ```bash
   curl -X POST "https://discord.com/api/v10/applications/<APP_ID>/commands" \
     -H "Authorization: Bot <DISCORD_BOT_TOKEN>" \
     -H "Content-Type: application/json" \
     -d '{"name":"remind","description":"Add, list, or complete reminders","options":[{"name":"text","description":"Reminder message, list, or done <key>","type":3,"required":true}]}'
   ```

### 3. Configure Environment Variables

```bash
cp .env.example .env
```

Edit `.env` with your values:
- **Non-secret config** (deployed as Lambda environment variables by `scripts/deploy.sh`): `AWS_REGION`, `TIMEZONE`, `LLM_BASE_URL`, `LLM_MODELS`, `EMAIL_FROM_NAME`, `EMAIL_FROM`, `EMAIL_TO`, `ALLOWED_CHAT_IDS`.
- **Secrets** (uploaded to AWS SSM Parameter Store `SecureString` by `scripts/setup-ssm.sh`, never committed): `LLM_API_KEY`, `MAILTRAP_API_KEY`, `TELEGRAM_SECRET_TOKEN`, `TELEGRAM_BOT_TOKEN`.

### 4. Upload Secrets & Deploy to AWS

1. Upload the 4 secrets to AWS SSM Parameter Store:
   ```bash
   ./scripts/setup-ssm.sh
   ```
2. Deploy the CloudFormation stack (`DynamoDB`, `Lambda`, `Function URL`, `EventBridge Scheduler`, `IAM`) and upload the Lambda zip bundle:
   ```bash
   ./scripts/deploy.sh
   ```
   Copy the `Function URL` printed at the end of the deployment output.

### 5. Register Telegram Webhook & Verify

1. Point Telegram to your Lambda Function URL:
   ```bash
   set -a && source .env && set +a
   FUNCTION_URL="https://<your-lambda-url>.lambda-url.ap-south-1.on.aws/"

   curl -X POST "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/setWebhook" \
     -H "Content-Type: application/json" \
     -d "{\"url\":\"${FUNCTION_URL}webhook/telegram\",\"secret_token\":\"${TELEGRAM_SECRET_TOKEN}\"}"
   ```
2. Verify the authenticated health endpoint:
   ```bash
   curl -H "X-Telegram-Bot-Api-Secret-Token: ${TELEGRAM_SECRET_TOKEN}" "${FUNCTION_URL}health"
   # Expected: {"ok":true,"timezone":"Asia/Kolkata"}
   ```
3. Open your bot in Telegram and send `help` or a reminder like `"Pay electricity bill tomorrow"`.

### Updating & Teardown

- **Redeploy code/config changes:** `./scripts/deploy.sh`
- **Rotate secrets in SSM:** update `.env` and rerun `./scripts/setup-ssm.sh`
- **Delete all AWS resources:**
  ```bash
  aws cloudformation delete-stack --stack-name reminder-bot --region "${AWS_REGION:-ap-south-1}"
  ```

## Privacy & Security

- **Telegram CIDR Allowlist:** `/webhook/telegram` only accepts requests from Telegram's official Bot API IPv4 subnets (`149.154.160.0/20`, `91.108.4.0/22`, configurable via `ALLOWED_TELEGRAM_CIDRS`).
- **Webhook Secret + Private DM Only:** Every request requires `X-Telegram-Bot-Api-Secret-Token`, ignores non-private group/channel chats, and restricts execution to `ALLOWED_CHAT_IDS`.
- **Stealth `/health`:** `GET /health` requires `X-Telegram-Bot-Api-Secret-Token` and returns `404` when unauthenticated.
- *(Recommended in `@BotFather`)*: `/mybots` → **Bot Settings → Allow Groups? → Turn off**.

## Project Structure

```text
├── infra/template.yaml   # CloudFormation stack (Lambda, Function URL, DynamoDB, EventBridge, IAM)
├── scripts/
│   ├── setup-ssm.sh      # Uploads secrets to AWS SSM Parameter Store (SecureString)
│   └── deploy.sh         # Deploys CloudFormation stack & Lambda bundle
├── src/
│   ├── index.mjs         # Lambda handler, Telegram callback actions & daily digest runner
│   ├── bot.mjs           # Command router, interactive task card builder & email trigger
│   ├── ai.mjs            # Fast deterministic parser + Groq/OpenAI fallback intent parser
│   ├── db.mjs            # DynamoDB store (O(1) key lookups & gsi_status_date queries)
│   ├── digest.mjs        # Overdue + 0d/7d/15d advance alert collector
│   ├── email.mjs         # Styled HTML + plain-text Mailtrap email builder
│   ├── platforms.mjs     # Telegram IPv4 HTTPS client (with retries) & webhook parsers
│   ├── auth.mjs          # Telegram CIDR allowlist, secret token & Discord Ed25519 checks
│   ├── config.mjs        # SSM Parameter Store loader with in-memory TTL cache
│   └── date.mjs          # Asia/Kolkata date math & renewal/chore scheduling helpers
└── test/                 # Node.js built-in unit & integration tests (`npm test`)
```

## Run Tests

```bash
npm test
```

## License

[MIT](LICENSE)
