# CLI Agent Provider - Setup and Changes Guide

Use a CLI agent (`agent` or `claude`) as your LLM backend in OpenClaw. No API keys needed in OpenClaw — the CLI handles its own auth and tool execution.

---

## Prerequisites

```bash
# Node 22+ (24 recommended)
nvm install 24
nvm use 24
node --version  # should show v24.x.x

# pnpm
npm install -g pnpm

# At least one CLI agent installed and authenticated:
agent --version   # Cursor Agent CLI
# or
claude --version  # Claude Code CLI
```

---

## Code Changes Made

Five files were modified or created to add the `cli-agent` provider:

### 1. New file: `src/agents/cli-agent-stream.ts`

The core stream function factory (~260 lines). Spawns a CLI subprocess as the LLM backend.

**What it does:**

- Flattens OpenClaw messages + system prompt into a single text prompt
- Detects CLI type (`agent`, `claude`, or generic) and sets appropriate flags
- Spawns the CLI via `child_process.spawn`
- Parses JSON output from both Cursor Agent CLI and Claude Code CLI formats
- Returns an `AssistantMessage` event compatible with OpenClaw's agent framework
- Handles abort signals and errors following the same pattern as `ollama-stream.ts`

**Key functions:**

- `buildCliPrompt()` — wraps system prompt in `<context>` tags, prefixes messages with `[role]:`
- `detectCliType()` — determines CLI-specific flags based on command name
- `parseCliOutput()` — handles both `{ result }` (agent) and `{ content: [...] }` (claude) JSON formats
- `createCliAgentStreamFn()` — the exported `StreamFn` factory

### 2. Modified: `src/config/types.models.ts`

Added `"cli-agent"` to the `MODEL_APIS` const array:

```typescript
export const MODEL_APIS = [
  "openai-completions",
  "openai-responses",
  "openai-codex-responses",
  "anthropic-messages",
  "google-generative-ai",
  "github-copilot",
  "bedrock-converse-stream",
  "ollama",
  "cli-agent", // <-- added
] as const;
```

The `ModelApi` type is derived from this array, so it automatically includes `"cli-agent"`.

### 3. Modified: `src/config/zod-schema.core.ts`

No manual change needed here — `ModelApiSchema` is defined as `z.enum(MODEL_APIS)`, which automatically picks up `"cli-agent"` from the updated `MODEL_APIS` array.

### 4. Modified: `src/agents/model-auth.ts`

Added an early return in `resolveApiKeyForProvider()` to bypass API key checks for `cli-agent` providers:

```typescript
// cli-agent providers don't need an API key — the CLI handles its own auth.
const providerEntry = resolveProviderConfig(cfg, provider);
if (providerEntry?.api === "cli-agent") {
  return { apiKey: "unused", source: "cli-agent", mode: "api-key" };
}
```

**Location:** `src/agents/model-auth.ts:293-297` (inside `resolveApiKeyForProvider`)

Without this, OpenClaw would throw `"No API key found for provider"` before ever reaching the stream function.

### 5. Modified: `src/agents/pi-embedded-runner/run/attempt.ts`

Two changes:

**Import (line 58):**

```typescript
import { createCliAgentStreamFn } from "../../cli-agent-stream.js";
```

**Stream wiring (lines 1958-1963):**

```typescript
} else if (params.model.api === "cli-agent") {
  const providerConfig = params.config?.models?.providers?.[params.model.provider];
  const cliCommand = providerConfig?.baseUrl ?? "claude";
  const cliArgs =
    (providerConfig?.headers?.["x-cli-args"] as string | undefined)
      ?.split(" ").filter(Boolean) ?? [];
  activeSession.agent.streamFn = createCliAgentStreamFn(cliCommand, cliArgs);
}
```

This reads the CLI command from the provider's `baseUrl` field and optional extra args from `headers["x-cli-args"]`.

---

## Configuration

### Config file location

```
~/.openclaw/openclaw.json
```

### Full config example

```json
{
  "models": {
    "mode": "merge",
    "providers": {
      "agent-cli": {
        "baseUrl": "agent",
        "api": "cli-agent",
        "models": [
          {
            "id": "agent-cursor",
            "name": "Cursor Agent CLI",
            "api": "cli-agent",
            "reasoning": false,
            "input": ["text"],
            "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0 },
            "contextWindow": 200000,
            "maxTokens": 16384
          }
        ]
      },
      "claude-cli": {
        "baseUrl": "claude",
        "api": "cli-agent",
        "models": [
          {
            "id": "claude-via-cli",
            "name": "Claude Code CLI",
            "api": "cli-agent",
            "reasoning": false,
            "input": ["text"],
            "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0 },
            "contextWindow": 200000,
            "maxTokens": 16384
          }
        ]
      }
    }
  },
  "agents": {
    "defaults": {
      "model": {
        "primary": "agent-cli/agent-cursor"
      }
    }
  },
  "gateway": {
    "mode": "local"
  }
}
```

### Config field reference

| Field                                    | Value                                | Purpose                                     |
| ---------------------------------------- | ------------------------------------ | ------------------------------------------- |
| `providers.<name>.baseUrl`               | `"agent"` or `"claude"` or full path | CLI command to spawn                        |
| `providers.<name>.api`                   | `"cli-agent"`                        | Triggers subprocess mode instead of HTTP    |
| `providers.<name>.headers["x-cli-args"]` | `"--trust --force"`                  | Extra CLI flags (space-separated, optional) |
| `models[].api`                           | `"cli-agent"`                        | Must match provider `api`                   |
| `models[].cost`                          | All `0`                              | Billing goes through CLI account            |
| `agents.defaults.model.primary`          | `"agent-cli/agent-cursor"`           | Format: `<provider-name>/<model-id>`        |
| `gateway.mode`                           | `"local"`                            | Required for local gateway                  |

### Switching default CLI

| Default to       | Set `agents.defaults.model.primary` to |
| ---------------- | -------------------------------------- |
| Cursor Agent CLI | `"agent-cli/agent-cursor"`             |
| Claude Code CLI  | `"claude-cli/claude-via-cli"`          |

---

## Build

The build requires Node 24 and uses `pnpm`:

```bash
# Switch to Node 24
nvm use 24

# Install dependencies
pnpm install

# Full build
pnpm build
```

**Note:** The DTS step (`build:plugin-sdk:dts`) may fail with pre-existing type errors for optional dependencies (`@discordjs/voice`, `@modelcontextprotocol/sdk`, etc.). These are not related to the cli-agent changes. If the full build fails on DTS, you can run the core build steps individually:

```bash
nvm use 24

# Core JS bundle (produces dist/)
node scripts/tsdown-build.mjs

# Post-build steps
node scripts/runtime-postbuild.mjs
node --import tsx scripts/copy-hook-metadata.ts
node --import tsx scripts/copy-export-html-templates.ts
node --import tsx scripts/write-build-info.ts
node --import tsx scripts/write-cli-startup-metadata.ts
node --import tsx scripts/write-cli-compat.ts
```

Or use the Docker build target which skips DTS:

```bash
pnpm run build:docker
```

---

## Running

### Quick test (single message, no gateway)

```bash
nvm use 24
node openclaw.mjs agent --local --agent main -m "hello" --json
```

This spawns the CLI agent, sends "hello", and returns the JSON response. Good for verifying the integration works.

### Full stack (gateway + dashboard UI)

**Terminal 1 — Start the gateway:**

```bash
nvm use 24
node openclaw.mjs gateway run --verbose
```

**Terminal 2 — Open the dashboard:**

```bash
nvm use 24
node openclaw.mjs dashboard
```

The dashboard opens at `http://127.0.0.1:18789/`. Send messages in the chat UI — they route through the CLI agent.

### Stop the gateway

```bash
node openclaw.mjs gateway stop
```

---

## Verifying the setup

### 1. Check config is loaded

```bash
node openclaw.mjs config get models.providers
```

Should show the `agent-cli` and/or `claude-cli` providers with `"api": "cli-agent"`.

### 2. Check the CLI works independently

```bash
# Cursor Agent CLI
agent -p "say hi" --output-format json --trust --force

# Claude Code CLI
claude -p "say hi" --output-format json
```

If these return JSON, the CLI is working and the OpenClaw integration will work.

### 3. Health check

```bash
node openclaw.mjs doctor
```

---

## How it works at runtime

```
User Message (dashboard / CLI / chat channel)
    │
    ▼
OpenClaw Gateway (ws://127.0.0.1:18789)
    │
    ▼
Agent Session (attempt.ts)
  ── model.api === "cli-agent"?
    │
    ▼
cli-agent-stream.ts
  1. Flatten messages + system prompt into single prompt
  2. Detect CLI type (agent/claude/generic)
  3. spawn("agent", ["-p", prompt, "--output-format", "json", ...])
  4. Collect stdout, parse JSON
  5. Return AssistantMessage event
    │
    ▼
CLI process (runs to completion)
  - Own auth (Cursor/Claude account)
  - Own tool execution
  - Returns JSON response
```

### Key differences from normal providers

|                | HTTP Providers (Anthropic, OpenAI) | CLI Agent Provider                 |
| -------------- | ---------------------------------- | ---------------------------------- |
| Transport      | HTTP API calls                     | Subprocess spawn                   |
| Auth           | API key stored in OpenClaw         | CLI handles own auth               |
| Tool execution | OpenClaw runs tools in a loop      | CLI runs tools internally          |
| Streaming      | Real-time token streaming          | Batch (wait for CLI exit)          |
| Cost tracking  | OpenClaw tracks tokens/cost        | Zero (billing through CLI account) |

---

## Troubleshooting

| Problem                           | Cause                                          | Fix                                                                                   |
| --------------------------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------- |
| `No API key found for provider`   | Provider or model missing `"api": "cli-agent"` | Ensure both have `"api": "cli-agent"` in config                                       |
| `CLI agent exited with code 1`    | CLI command failed                             | Run the CLI manually to check: `agent -p "test" --output-format json --trust --force` |
| `CLI agent returned empty output` | CLI produced no stdout                         | Check if CLI is authenticated; check stderr                                           |
| `command not found: agent`        | CLI not installed or not on PATH               | Install CLI; or use full path in `baseUrl` (e.g., `/usr/local/bin/agent`)             |
| `spawn pnpm ENOENT`               | pnpm not on PATH                               | `nvm use 24 && npm install -g pnpm`                                                   |
| `Unsupported engine`              | Wrong Node version                             | `nvm use 24`                                                                          |
| `gateway.mode=local required`     | Missing gateway config                         | Add `"gateway": { "mode": "local" }` to config                                        |
| Slow responses (30-150s)          | Normal — CLI does full tool execution          | Expected; the CLI thinks + uses tools before responding                               |
| DTS build fails                   | Pre-existing missing type declarations         | Use `pnpm run build:docker` or run `node scripts/tsdown-build.mjs` directly           |

### Check logs

```bash
# Gateway log
tail -50 /tmp/openclaw/openclaw-$(date +%Y-%m-%d).log

# Config audit log
cat ~/.openclaw/logs/config-audit.jsonl
```

---

## Files summary

| File                                           | Status    | Purpose                                        |
| ---------------------------------------------- | --------- | ---------------------------------------------- |
| `src/agents/cli-agent-stream.ts`               | New       | StreamFn factory — spawns CLI subprocess       |
| `src/config/types.models.ts`                   | Modified  | Added `"cli-agent"` to `MODEL_APIS`            |
| `src/config/zod-schema.core.ts`                | Unchanged | Auto-picks up from `MODEL_APIS` via `z.enum()` |
| `src/agents/model-auth.ts`                     | Modified  | Bypass API key check for `cli-agent`           |
| `src/agents/pi-embedded-runner/run/attempt.ts` | Modified  | Wire `cli-agent` branch + import               |
| `~/.openclaw/openclaw.json`                    | Config    | Provider and model definitions                 |
| `docs/cli-agent-provider.md`                   | New       | Full architecture and reference doc            |
| `docs/cli-agent-setup-guide.md`                | New       | This file                                      |
