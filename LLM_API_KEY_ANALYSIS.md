# Comprehensive Analysis: LLM API Key Usage in OpenClaw

## 1. Configuration & Supported Providers

API keys are defined via environment variables, loaded with a clear precedence chain (`src/infra/dotenv.ts`):

```
Highest → Lowest priority:
1. Process environment variables
2. ./.env (current directory)
3. ~/.openclaw/.env (global fallback)
4. openclaw.json "env" block
```

**Supported LLM providers** (from `.env.example`):

- **Primary:** OpenAI, Anthropic, Google Gemini, OpenRouter, Groq
- **Additional:** XAI, Mistral, Together, Venice, Cerebras, HuggingFace, Nvidia, MiniMax, Qianfan, Moonshot/Kimi, and more
- **Self-hosted:** Ollama, vLLM
- **OAuth:** GitHub Copilot, Google Antigravity, Qwen Portal, Anthropic OAuth

---

## 2. API Key Resolution Flow (`src/agents/model-auth.ts`)

Keys are resolved through a multi-step chain:

1. **Auth Profile lookup** — If a `profileId` is provided, credentials are fetched from `~/.openclaw/auth-profiles.json` (supports `api_key`, `oauth`, and `token` types)
2. **Environment variable resolution** (`resolveEnvApiKey`) — Provider-specific env vars like `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, plus fallback variants (e.g., `GOOGLE_API_KEY` for Gemini)
3. **Config file resolution** — `models.json` providers section with custom base URLs and headers
4. **AWS SDK fallback** — For Bedrock provider

---

## 3. Multiple Keys & Rotation (`src/agents/api-key-rotation.ts`, `src/agents/live-auth-keys.ts`)

The project supports **multiple API keys per provider** with automatic failover:

- **Single key:** `OPENAI_API_KEY=sk-...`
- **Multiple keys (comma/space/semicolon separated):** `OPENAI_API_KEYS=sk-1,sk-2,sk-3`
- **Numbered keys:** `OPENAI_API_KEY_1`, `OPENAI_API_KEY_2`, etc.
- **Force single key override:** `OPENCLAW_LIVE_OPENAI_KEY`

**Rotation triggers** — On rate limit errors (HTTP 429, `quota_exceeded`, `resource_exhausted`, `too many requests`), the system automatically retries with the next available key. Anthropic-specific billing errors (insufficient credit, payment required) are also detected.

Keys are **deduplicated** across env vars to avoid wasting retries on the same key.

---

## 4. Auth Profile System (`src/agents/auth-profiles/`)

A structured credential store supporting three types:

| Type      | Description                                        |
| --------- | -------------------------------------------------- |
| `api_key` | Static provider API keys                           |
| `oauth`   | Refreshable tokens (access + refresh + expiry)     |
| `token`   | Static bearer tokens (optional expiry, no refresh) |

- Stored at `~/.openclaw/auth-profiles.json` with **0o600 file permissions** (owner-only)
- File-locked during modifications to prevent race conditions
- OAuth tokens are **auto-refreshed** when expired (`auth-profiles/oauth.ts`)

---

## 5. Security: Sanitization & Redaction

### Environment Variable Sanitization (`src/agents/sandbox/sanitize-env-vars.ts`)

Blocks sensitive env vars from reaching sandboxed/Docker contexts:

- All `*_API_KEY`, `*_TOKEN`, `*_PASSWORD`, `*_SECRET` patterns
- Specific vars: `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `AWS_SECRET_ACCESS_KEY`, `GH_TOKEN`, etc.
- Rejects values with null bytes or >32KB

### Log Redaction (`src/logging/redact.ts`)

Regex-based redaction of sensitive patterns in all logs:

- `sk-*` (OpenAI), `sk-ant-*` (Anthropic), `ghp_*` (GitHub), `gsk_*` (Groq), `xox*` (Slack)
- Bearer tokens, PEM blocks, Authorization headers
- Configurable via `logging.redactSensitive` and `logging.redactPatterns`

### API Key Masking (`src/utils/mask-api-key.ts`)

- Keys >16 chars displayed as first 8 + `...` + last 8 characters
- Short/empty keys flagged as "missing"

### Secret Input Normalization (`src/utils/normalize-secret-input.ts`)

- Strips stray line breaks (`\r`, `\n`, `\u2028`, `\u2029`) from copy-pasted credentials

---

## 6. Key Usage Across Application Layers

| Layer                                                | How Keys Are Used                                                                                  |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| **LLM API Calls**                                    | Direct injection via `Authorization: Bearer <key>` or provider-specific headers                    |
| **Embeddings** (`src/memory/embeddings-*.ts`)        | OpenAI, Gemini, Voyage embedding providers with Bearer token auth                                  |
| **Gemini** (`src/infra/gemini-auth.ts`)              | Dual mode: `x-goog-api-key` header (API key) or `Bearer` (OAuth JSON with `projectId`)             |
| **Media Understanding** (`src/media-understanding/`) | Key rotation for audio/video processing                                                            |
| **Gateway** (`src/gateway/`)                         | Acts as auth proxy — clients never see real API keys; sensitive headers stripped before forwarding |
| **Frontend/UI**                                      | No direct env var access; all requests proxied through the gateway                                 |

---

## 7. Summary of Key Files

| File                                      | Role                                   |
| ----------------------------------------- | -------------------------------------- |
| `src/agents/model-auth.ts`                | Core key resolution chain              |
| `src/agents/api-key-rotation.ts`          | Automatic failover on rate limits      |
| `src/agents/live-auth-keys.ts`            | Multi-key collection & deduplication   |
| `src/agents/auth-profiles/store.ts`       | Credential storage (0o600 permissions) |
| `src/agents/auth-profiles/oauth.ts`       | OAuth token refresh                    |
| `src/agents/sandbox/sanitize-env-vars.ts` | Blocks keys from sandboxed contexts    |
| `src/logging/redact.ts`                   | Sensitive data redaction in logs       |
| `src/utils/mask-api-key.ts`               | Display masking                        |
| `src/utils/normalize-secret-input.ts`     | Input sanitization                     |
| `src/infra/dotenv.ts`                     | .env loading with precedence           |
| `src/infra/gemini-auth.ts`                | Gemini-specific dual auth mode         |

---

## 8. Architecture Diagram (Simplified)

```
.env / ENV VARS / openclaw.json
        │
        ▼
   dotenv.ts (load & merge)
        │
        ▼
  model-auth.ts (resolve per-provider)
   ┌────┼────────────┐
   ▼    ▼            ▼
auth-profiles  env vars  models.json
   │
   ▼
api-key-rotation.ts (multi-key failover)
   │
   ▼
LLM API Call (Bearer header / provider-specific)
   │
   ├── sanitize-env-vars.ts (blocks keys from sandboxes)
   ├── redact.ts (strips keys from logs)
   └── mask-api-key.ts (masks keys in UI display)
```

The project implements **defense-in-depth**: keys are protected at storage (file permissions), transit (gateway proxy, header stripping), logging (regex redaction), and sandbox boundaries (env var sanitization).
