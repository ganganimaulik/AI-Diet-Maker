---
title: Diet Maker Worker
emoji: 🥗
colorFrom: green
colorTo: gray
sdk: docker
app_port: 7860
pinned: false
---

# 🥗 AI Diet Maker & WhatsApp Automation

An intelligent, full-stack nutrition planning dashboard and automated WhatsApp delivery system. **AI Diet Maker** leverages Google Gemini (`gemini-3.7-flash` with reasoning/thinking support) to generate precise, macro- and micro-balanced daily meal plans, and delivers customized instructions directly to you and your cook via WhatsApp.

---

## 🌟 Key Features

### 🍽️ Dynamic Diet Planner & Builder
- **Global Nutritional Targets**: Set daily calorie goals, total olive oil split percentages, and ideal Sodium-to-Potassium ($Na:K$) balance ranges (0.70–0.80).
- **Custom Meals & Ingredients**: Configure multiple meals with drag-and-drop reordering, per-meal/daily cooking quantity modes, and custom prep methods.
- **Smart Auto-Calculated Ingredients**: Mark ingredients as `[AUTO]` with optional `min` and `max` gram constraints. The AI automatically solves for exact weights to meet your daily caloric and macro targets.
- **Personal-Only Ingredients**: Flag sensitive or personal items (e.g., supplements, whey protein) to keep them in your full nutritional breakdown (Part 1) while automatically omitting them from the cook's preparation instructions (Part 2).
- **Named configurations** — Open **Diet Builder → Configurations** to add as many plans as you need. Enter a custom name or leave it blank to use the active ingredients. Save with **Save Configuration**. Renaming keeps existing calculations. The original seven slots are the defaults for Monday through Sunday. Drag a configuration onto another to swap their names, ingredients and meal switches.
- **Ingredient Library**: The per-100g raw nutrition every plan is calculated and checked from lives in its own collection and is edited from the builder's **Ingredient Library** tab — add your own brands, give an entry other names, fix a figure. An ingredient with no entry is flagged on its builder row, because the model would otherwise fall back to its own values and that day's sodium and potassium could no longer be checked exactly. Editing an entry marks only the plans that use it as out of date.
- **Meal switches** — Include or exclude a meal for each configuration. Other configurations keep their cached plans.
- **Live System Prompt Preview**: Real-time prompt compiler with side-by-side prompt inspection and custom prompt override capabilities.

### 🧠 Gemini AI Generation & Smart Caching
- **Gemini AI Integration**: Supports Google AI Studio (API Key) and Gemini Enterprise / Vertex AI (API Key, Service Account JSON, or ADC).
- **Thinking Level Support**: Pick a Gemini 3 thinking depth (`default`/`low`/`medium`/`high`, sent as `thinkingConfig.thinkingLevel`) with live preview of the AI's internal thought process.
- **Output & Reasoning Controls**: Set **Max Output Tokens** per provider (blank = provider default: 16,384 on Fireworks, the model's own limit on Gemini) and pick a model-compatible **Reasoning Effort** for Fireworks reasoning models. The dashboard filters unsupported levels and resets incompatible saved selections to the model default before sending `reasoning_effort`; both controls apply to dashboard generation and the WhatsApp worker.
- **Structured Dual-Part Output**:
  - **Part 1 (User Plan)**: Complete nutrition tables, macros (protein, carbs, fat, fiber), micro-nutrients (sodium, potassium), and meal schedules.
  - **Part 2 (Cook Instructions)**: Clean, cook-friendly preparation instructions, ingredient weights, and seasoning splits in clear language.
- **Hash-Based MongoDB Caching**: Hashes full configuration state to cache generated plans per day. Unchanged days load instantaneously with zero API latency.
  The plans a day's cached plan replaces are kept too (the last 10 per day, with their verdicts), so switching a setting back to a value you already generated for brings that plan back without a new generation.
- **Batch generation** — Generate all configurations with live progress tracking.

### ✅ Plan Verification & Automatic Retries
- **Deterministic Arithmetic Checker**: Every number in a generated plan is re-derived from the same reference nutrition table the model was given — per-row and per-meal calories, macros, sodium/potassium, the Na:K ratio, AUTO weight bounds, and whether the cook's copy matches Part 1. No model is involved, so the checker cannot be talked out of a number.
- **Automatic Post-Generation Verification**: Every generated plan is verified as part of the same durable job, before the run is reported as finished. Verification is not a separate step the user has to remember.
- **Regenerate Until It Passes**: A plan the checker rejects is regenerated with the exact findings appended to the original prompt, up to a configurable retry budget (**3 retries by default**, so at most 4 generations per day). The loop stops the moment the arithmetic pass comes back clean. If the budget runs out, the last plan is kept and its failing verdict is shown rather than hidden.
- **Full Retry History**: Every attempt — including the ones whose plans were thrown away — is stored on the generation job and shown per day in the dashboard's **Verification** tab, with the findings that got each attempt rejected one click away.
- **Optional Second-Opinion AI Review**: A separately configurable provider/model can read the plan for instructions it ignored, unusable steps, and claims its own numbers do not support. Its findings are advisory: only the arithmetic pass decides pass/fail and therefore whether a retry happens.
- **Honest Feedback**: When a configured target is physically unreachable for a day (e.g. no combination of the day's ingredients can hit the Na:K range), the retry prompt says so explicitly and instructs the model to report its real numbers instead of forcing them into range.

### 💬 Diet Assistant
- **Ask about your setup** in the Assistant tab. The assistant can read meals, targets, generated plans and verification results. Its database lookup tools are read-only.
- **Create a day** by asking “Copy Monday into a new configuration called Training Day and add 50 g of carrots to lunch.” You can also start with shared meals and no daily ingredients, rename a day, or swap configurations. New configurations have no scheduled weekday of their own.
- **Review builder changes** on the proposal card. **Apply to Diet Builder** adds the whole draft as one undoable edit. **Open in Diet Builder** takes you to the new day. Use **Save Configuration** to keep it after a refresh. Regenerate to update a plan.
- **Run app actions** with a separate **Approve and run** card. The browser uses the planner controls for saving, generating, verifying, clearing cached plans, editing the ingredient library, changing prompts, model settings and WhatsApp scheduling. Library changes save immediately. Settings and schedule edits open for review before saving. WhatsApp test sends also ask you to confirm the recipient. Check the relevant app screen for the outcome of an approved command.
- **Sees What You See**: Each question carries the Diet Builder as it is on screen, so answers and drafts account for edits you have not saved yet.
- **Secrets Never Leave the Server**: API keys, the service-account JSON and the WhatsApp login QR are redacted at every nesting depth before any document reaches the model — so "read the config" cannot become "read my credentials back to me".
- **Query Guardrails**: Collections are whitelisted, expression operators (`$where`, `$function`, `$expr`, …) are refused, results are capped at 25 documents and 24 KB per call, and long plan text is truncated in generic queries so one wide read cannot flood the context.
- **Visible Reasoning Trail**: Each lookup shows in the UI as it runs ("Reading the plan · MONDAY"), and stored with the answer as an expandable trace, so you can see exactly which records an answer came from.
- **Stale-Aware**: Plans and verdicts carry the config hash they were produced under, and the assistant is told to flag an answer built on a plan the configuration has since moved past.
- **Saved Conversations**: Threads persist in MongoDB, so past advice — and what you decided about each drafted change — is still there after a reload.
- **Independently Configurable Model**: Like plan verification, the assistant defaults to reusing the generation provider/model but can point somewhere faster, since one question can mean several model calls in a row.
- **Runs on the Worker, Not in a Request**: A reasoning model can think for minutes between lookups, longer than a serverless request lives (Vercel ends one at 300 s). So the dashboard only queues each question as a durable `ChatTurn` job; the WhatsApp worker claims it, runs the assistant with no request time limit, and writes progress about every second, which the dashboard polls. Closing the tab doesn't stop an answer: open the conversation again and it picks up where it is. **Stop** goes through the database like the WhatsApp reset, and a turn whose worker restarts mid-answer is marked failed (its drafts kept), never re-run.

### 📲 WhatsApp Automation & Daily Scheduler
- **Headless WhatsApp Client**: Built on `whatsapp-web.js` and Puppeteer running in a dedicated background worker.
- **In-Dashboard QR Pairing**: Scan WhatsApp Web QR code directly from the web dashboard.
- **Persistent Remote Session**: WhatsApp session state is stored in MongoDB GridFS, surviving container restarts, deployments, and reboots without re-scanning.
- **Weekly diets** — In **Settings & Connections → Daily Auto-Send Scheduler**, choose any saved diet for each weekday and click **Save Settings**. Enter a calorie target or leave it blank to follow the global target. You can reuse one diet on multiple days with different targets. These overrides apply only to WhatsApp sends, including tests.
- **Send time** — In the scheduler timezone, midnight through 9:30 AM sends that day’s diet. From 2 PM onward the worker sends tomorrow’s diet. For example, Sunday at 2 PM uses Monday’s row.
- **Dual-Recipient Routing**: Automatically sends Part 1 (Full Diet Plan) to your personal chat and Part 2 (Cook Instructions) directly to your cook or household group.
- **Manual Test Triggers & Diagnostics**: One-click test sending ("Send All", "Send Cook Only", "Send Myself Only") and a worker health check.
- **Session Reset Without an Open Port**: The dashboard's WhatsApp reset button records the request in MongoDB; the worker picks it up within seconds (or at its next startup), deletes the stored session and restarts with a new QR code. The worker's public port only reports status and diagnostics, and its logs are read on the VM with `docker logs diet-worker`.

### 🔒 Access Control & Security
- **Password Protection**: Secure dashboard access gated behind an application password (`APP_PASSWORD`) with cookie-based session verification.

---

## 🏗️ Architecture Overview

```mermaid
flowchart TD
    subgraph Web ["Next.js Web Dashboard (Vercel / Node)"]
        UI["React 19 UI / Diet Builder"]
        API["Next.js API Routes (/api/*)"]
        UI <--> API
    end

    subgraph DB ["MongoDB Atlas / Database"]
        ConfigDoc[("Config & Settings")]
        SchedulerDoc[("Scheduler & Logs")]
        CacheDoc[("Cached AI Diet Plans")]
        JobDoc[("Generation Jobs & Retry History")]
        VerifyDoc[("Verification Verdicts")]
        ChatDoc[("Assistant Chat Threads")]
        TurnDoc[("Assistant Turns (queue & progress)")]
        GridFS[("WhatsApp Remote Session (GridFS)")]
    end

    subgraph AI ["Google Gemini API"]
        GeminiFlash["gemini-3.7-flash (Thinking Mode)"]
    end

    subgraph Worker ["WhatsApp Worker (Docker / VM)"]
        WorkerScript["whatsapp-worker.js"]
        PuppeteerEngine["Headless Chromium / whatsapp-web.js"]
        HealthServer["HTTP Health Server (:7860)"]
    end

    subgraph Recipients ["WhatsApp Recipients"]
        UserPhone["User WhatsApp (Part 1: Full Plan)"]
        CookPhone["Cook / Helper (Part 2: Cook Instructions)"]
    end

    API <--> ConfigDoc & SchedulerDoc & CacheDoc & JobDoc & VerifyDoc & ChatDoc & TurnDoc
    WorkerScript <--> GridFS & ConfigDoc & SchedulerDoc & CacheDoc & JobDoc & VerifyDoc & ChatDoc & TurnDoc
    WorkerScript -.->|"Assistant tool calls (read-only, secrets redacted)"| ConfigDoc & CacheDoc & VerifyDoc & JobDoc & SchedulerDoc
    WorkerScript -->|Generate, verify, regenerate on a failed verdict; run assistant turns| GeminiFlash
    WorkerScript --> PuppeteerEngine
    PuppeteerEngine -->|Daily Scheduled Dispatch| UserPhone & CookPhone
```

---

## 🛠️ Tech Stack

- **Framework**: [Next.js 16](https://nextjs.org/) (App Router, React 19, TypeScript)
- **Styling**: [Tailwind CSS v4](https://tailwindcss.com/)
- **Database**: [MongoDB](https://www.mongodb.com/) with [Mongoose](https://mongoosejs.com/)
- **AI & LLM**: Google Gemini API via [`@google/genai`](https://www.npmjs.com/package/@google/genai) & REST API
- **WhatsApp Engine**: [`whatsapp-web.js`](https://wwebjs.dev/) with Puppeteer & [`wwebjs-mongo`](https://www.npmjs.com/package/wwebjs-mongo) (GridFS session storage)
- **Containerization & Deployment**: Docker, GitHub Actions, Oracle Cloud VM, GCP VM, Vercel

---

## 🚀 Getting Started

### Prerequisites

- **Node.js**: v20 or higher
- **MongoDB**: A running MongoDB instance (e.g., [MongoDB Atlas](https://www.mongodb.com/cloud/atlas))
- **Google Gemini API Key**: Obtainable from [Google AI Studio](https://aistudio.google.com/)

### 1. Clone the Repository

```bash
git clone https://github.com/ganganimaulik/AI-Diet-Maker.git
cd "AI Diet Maker"
```

### 2. Install Dependencies

```bash
npm install
```

### 3. Configure Environment Variables

Create a `.env.local` file in the root directory:

```bash
cp .env.example .env.local
```

Edit `.env.local` with your configuration:

```env
# MongoDB Connection String (Required)
MONGODB_URI=mongodb+srv://<username>:<password>@<cluster>.mongodb.net/diet-maker

# Dashboard Password (Optional - defaults to 'admin123' if not set)
APP_PASSWORD=your_secure_password

# Gemini API Key (Optional - can also be configured in the UI)
GEMINI_API_KEY=your_gemini_api_key_here

# Fireworks.ai API Key (Optional - required only when using the Fireworks provider)
FIREWORKS_API_KEY=your_fireworks_api_key_here

# Port for the WhatsApp worker health check server (Default: 7860)
PORT=7860
```

### 4. Run the Web Dashboard

```bash
npm run dev
```

Open [http://localhost:3000](http://localhost:3000) in your browser. Log in with your configured `APP_PASSWORD`.

### 5. Run the WhatsApp Worker (Optional for Local Testing)

To run the background WhatsApp worker locally:

```bash
node whatsapp-worker.js
```

Once started, navigate to the **Connections** tab in the dashboard to scan the QR code and pair your WhatsApp account.

---

## ⚙️ Environment Variables Reference

| Variable | Required | Default | Description |
| :--- | :--- | :--- | :--- |
| `MONGODB_URI` | **Yes** | — | MongoDB connection string for configuration, caches, and WhatsApp session storage. |
| `APP_PASSWORD` | No | `admin123` | Master password for web dashboard login. |
| `GEMINI_API_KEY` | No | — | Google AI Studio Gemini API Key (can also be entered directly in the web UI). |
| `FIREWORKS_API_KEY` | No | — | Fireworks.ai API Key, used when the provider is set to Fireworks (can also be entered directly in the web UI). Never falls back to `GEMINI_API_KEY`. |
| `PORT` | No | `7860` | HTTP port for the worker's diagnostic & health check server. |
| `PUPPETEER_EXECUTABLE_PATH` | No | *Auto-detected* | Custom path to Chromium executable if not using Puppeteer's bundled Chrome. |
| `DNS_SERVERS` | No | `1.1.1.1 8.8.8.8 1.0.0.1` | Custom DNS resolvers for the Docker container entrypoint. |

---

## 🚢 Deployment Guide

### 1. Web Dashboard (Vercel)

1. Push your repository to GitHub.
2. Import the project into [Vercel](https://vercel.com).
3. Set the environment variables in Vercel Project Settings:
   - `MONGODB_URI`
   - `APP_PASSWORD`
   - `GEMINI_API_KEY`
   - `FIREWORKS_API_KEY` (only if using the Fireworks provider)
4. Deploy!

### 2. WhatsApp Worker

The WhatsApp worker runs headless Chromium and should be hosted on an always-on container or VM.

#### Option A: Oracle Cloud Always-Free VM (Recommended)
An automated GitHub Actions workflow is provided in `.github/workflows/deploy-oracle.yml`:
1. Provision an Oracle Cloud Always-Free compute instance with Docker installed.
2. Set the following repository secrets in GitHub:
   - `ORACLE_HOST`
   - `ORACLE_USER`
   - `ORACLE_SSH_KEY`
3. Configure `~/worker.env` on the remote VM containing `MONGODB_URI` and `GEMINI_API_KEY` (plus `FIREWORKS_API_KEY` if using the Fireworks provider).
4. Pushing changes to `main` touching worker files automatically builds and redeploys the Docker container.

#### Option B: Standalone Docker Run
To build and run the worker on any server or local Docker daemon:

```bash
docker build -t diet-worker .

docker run -d \
  --name diet-worker \
  --restart unless-stopped \
  -p 7860:7860 \
  -e MONGODB_URI="your_mongodb_uri" \
  -e GEMINI_API_KEY="your_gemini_api_key" \
  -e FIREWORKS_API_KEY="your_fireworks_api_key" \
  diet-worker
```

---

## 📁 Project Structure

```
.
├── src/
│   ├── app/
│   │   ├── api/
│   │   │   ├── auth/           # Login & session check routes
│   │   │   ├── cache/          # Diet plan response cache endpoints
│   │   │   ├── chat/           # Queues assistant turns, thread CRUD & Apply/Reject decisions; turn/ reports progress & Stop
│   │   │   ├── config/         # Diet configuration load & save endpoints
│   │   │   ├── generate/       # Durable generation job queue & status API
│   │   │   ├── ingredients/    # Ingredient library CRUD
│   │   │   ├── verify/         # Plan verification verdicts (manual "Verify" buttons)
│   │   │   └── whatsapp/       # WhatsApp status, contacts, test sends, session reset
│   │   ├── globals.css         # Global dark theme styling
│   │   ├── layout.tsx          # Root layout
│   │   └── page.tsx            # Main application controller & views
│   ├── components/
│   │   ├── AppHeader.tsx       # App navigation header & save triggers
│   │   ├── LoginScreen.tsx     # Authentication modal
│   │   ├── assistant/          # Chat transcript, bubbles, tool-call trace & change-approval cards
│   │   ├── connections/        # WhatsApp, Gemini API, Scheduler, & worker status cards
│   │   └── planner/            # Diet builder, meal editor, daily variables, output panels
│   ├── hooks/
│   │   ├── useAssistant.ts     # Chat threads, following assistant turns on the worker & applying approved changes
│   │   ├── useConfigActions.ts # Meal & split CRUD operations
│   │   ├── useDietCache.ts     # Diet plan caching & invalidation hooks
│   │   ├── useIngredientLibrary.ts # Ingredient library load & row edits
│   │   ├── useVerification.ts  # Per-day verification verdicts & manual re-checks
│   │   └── useWhatsApp.ts      # WhatsApp status & scheduler management hooks
│   └── lib/
│       ├── agent-complete.js   # Streaming tool-calling loop across all three providers
│       ├── agent-prompt.js     # Assistant system prompt
│       ├── agent-proposals.js  # Drafting tool: proposes Diet Builder edits for approval
│       ├── agent-tools.js      # Read-only DB tools, redaction & query guardrails
│       ├── agent.ts            # Typed wrapper over the assistant modules
│       ├── chat-turns.js       # Assistant turns as durable jobs: queue, claim, progress, stop, stale cleanup
│       ├── chat-turn-runner.js # Runs one assistant turn on the worker; stores drafts & the answer
│       ├── auth.ts             # Password authentication & cookie helpers
│       ├── builder-ops.js      # Builder edits as data: validate, apply & word them (server + browser)
│       ├── compile-prompt.js   # Dynamic prompt compiler & template engine
│       ├── compute-config-hash.js # Deterministic configuration hash generator
│       ├── ingredient-library.js # Ingredient library: name matching, prompt rows, validation, seed rows
│       ├── ingredient-store.js # Ingredient library database access (seeds the defaults on first read)
│       ├── ai-complete.js      # Single-shot completion across all three providers
│       ├── db.ts               # Mongoose connection manager
│       ├── gemini.js           # Gemini API client & response parsers
│       ├── generation-runner.js # Durable job lease / claim / attempt lifecycle helpers
│       ├── markdown.ts         # Markdown formatters (plan Part 1/Part 2 split, chat)
│       ├── models.js           # Mongoose schemas (Config, Scheduler, ChatThread, etc.)
│       ├── plan-cache.js       # Per-day plan cache + history of replaced plans (restore on config match)
│       ├── types.ts            # TypeScript interfaces & default diet configuration
│       ├── verification-runner.js # Verification pipeline & retry-feedback prompt
│       └── verify-plan.js      # Deterministic arithmetic checker (no model involved)
├── .github/workflows/          # CI/CD deployment workflows (Oracle, GCP)
├── Dockerfile                  # Worker container definition with Chromium dependencies
├── docker-entrypoint.sh        # Docker startup script with DNS resolver setup
├── package.json                # Project dependencies & scripts
├── backups/                    # Sanitized MongoDB snapshots (no credentials)
├── whatsapp-worker.js          # WhatsApp worker, scheduler daemon & generation runner
└── README.md                   # Project documentation
```

---

## 📄 License

This project is private and proprietary. All rights reserved.
