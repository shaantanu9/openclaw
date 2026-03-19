import { spawn } from "node:child_process";
import type { StreamFn } from "@mariozechner/pi-agent-core";
import type { AssistantMessage, StopReason, TextContent, Usage } from "@mariozechner/pi-ai";
import { createAssistantMessageEventStream } from "@mariozechner/pi-ai";

// ── Message helpers ──────────────────────────────────────────────────────────

type InputContentPart = { type: "text"; text: string } | { type: string; [key: string]: unknown };

function extractTextContent(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return (content as InputContentPart[])
    .filter((part): part is { type: "text"; text: string } => part.type === "text")
    .map((part) => part.text)
    .join("");
}

/**
 * Flatten context.messages + systemPrompt into a single text prompt
 * suitable for passing via `-p` to a CLI agent.
 */
export function buildCliPrompt(
  messages: Array<{ role: string; content: unknown }>,
  systemPrompt?: string,
): string {
  const parts: string[] = [];

  if (systemPrompt) {
    parts.push(`<context>\n${systemPrompt}\n</context>`);
  }

  for (const msg of messages) {
    const text = extractTextContent(msg.content);
    if (text) {
      parts.push(`[${msg.role}]: ${text}`);
    }
  }

  return parts.join("\n\n");
}

// ── CLI type detection ───────────────────────────────────────────────────────

type CliType = "claude" | "agent" | "unknown";

function detectCliType(command: string): CliType {
  const base = command.split("/").pop()?.toLowerCase() ?? "";
  if (base.startsWith("claude")) {
    return "claude";
  }
  if (base.startsWith("agent")) {
    return "agent";
  }
  return "unknown";
}

// ── JSON output parsing ──────────────────────────────────────────────────────

interface CliJsonOutput {
  // agent CLI (Cursor) fields
  type?: string;
  subtype?: string;
  result?: string;
  session_id?: string;
  duration_ms?: number;
  duration_api_ms?: number;
  is_error?: boolean;
  // claude CLI fields
  content?: Array<{ type: string; text?: string }>;
  stop_reason?: string;
  // shared
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
  };
}

function parseCliOutput(raw: string): { text: string; inputTokens: number; outputTokens: number } {
  // Try JSON parse first
  try {
    const parsed: CliJsonOutput = JSON.parse(raw);

    // agent CLI format: { result, usage }
    if (typeof parsed.result === "string") {
      return {
        text: parsed.result,
        inputTokens: parsed.usage?.input_tokens ?? 0,
        outputTokens: parsed.usage?.output_tokens ?? 0,
      };
    }

    // claude CLI format: { content: [{ type: "text", text }] }
    if (Array.isArray(parsed.content)) {
      const text = parsed.content
        .filter((c) => c.type === "text" && typeof c.text === "string")
        .map((c) => c.text!)
        .join("");
      return {
        text,
        inputTokens: parsed.usage?.input_tokens ?? 0,
        outputTokens: parsed.usage?.output_tokens ?? 0,
      };
    }

    // Unknown JSON structure — stringify it
    return { text: JSON.stringify(parsed), inputTokens: 0, outputTokens: 0 };
  } catch {
    // Not JSON — treat as plain text
    return { text: raw, inputTokens: 0, outputTokens: 0 };
  }
}

// ── Main StreamFn factory ────────────────────────────────────────────────────

export function createCliAgentStreamFn(command: string, args?: string[]): StreamFn {
  const cliType = detectCliType(command);

  return (model, context, options) => {
    const stream = createAssistantMessageEventStream();

    const run = async () => {
      try {
        const prompt = buildCliPrompt(context.messages ?? [], context.systemPrompt);

        // Build CLI arguments based on detected type
        const cliArgs: string[] = [];

        if (cliType === "agent") {
          // Cursor Agent CLI
          cliArgs.push("-p", prompt);
          cliArgs.push("--output-format", "json");
          cliArgs.push("--trust", "--force");
        } else if (cliType === "claude") {
          // Claude CLI
          cliArgs.push("-p", prompt);
          cliArgs.push("--output-format", "json");
        } else {
          // Generic: assume -p <prompt> works
          cliArgs.push("-p", prompt);
        }

        // Append any extra user-supplied args
        if (args && args.length > 0) {
          cliArgs.push(...args);
        }

        const child = spawn(command, cliArgs, {
          stdio: ["pipe", "pipe", "pipe"],
          env: { ...process.env },
        });

        // Close stdin immediately — CLI reads from args, not stdin
        child.stdin.end();

        // Handle abort signal
        if (options?.signal) {
          const onAbort = () => {
            child.kill("SIGTERM");
          };
          if (options.signal.aborted) {
            child.kill("SIGTERM");
          } else {
            options.signal.addEventListener("abort", onAbort, { once: true });
            child.on("close", () => {
              options.signal!.removeEventListener("abort", onAbort);
            });
          }
        }

        // Collect output
        const stdoutChunks: Buffer[] = [];
        const stderrChunks: Buffer[] = [];

        child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
        child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

        const exitCode = await new Promise<number | null>((resolve) => {
          child.on("close", (code) => resolve(code));
          child.on("error", (err) => {
            // spawn error (e.g. command not found)
            throw err;
          });
        });

        const stdout = Buffer.concat(stdoutChunks).toString("utf-8").trim();
        const stderr = Buffer.concat(stderrChunks).toString("utf-8").trim();

        if (exitCode !== 0) {
          throw new Error(`CLI agent exited with code ${exitCode}${stderr ? `: ${stderr}` : ""}`);
        }

        if (!stdout) {
          throw new Error(`CLI agent returned empty output${stderr ? ` (stderr: ${stderr})` : ""}`);
        }

        const { text, inputTokens, outputTokens } = parseCliOutput(stdout);

        const content: TextContent[] = text ? [{ type: "text", text }] : [];

        const usage: Usage = {
          input: inputTokens,
          output: outputTokens,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: inputTokens + outputTokens,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        };

        const assistantMessage: AssistantMessage = {
          role: "assistant",
          content,
          stopReason: "stop" as StopReason,
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage,
          timestamp: Date.now(),
        };

        stream.push({
          type: "done",
          reason: "stop",
          message: assistantMessage,
        });
      } catch (err) {
        const errorMessage = err instanceof Error ? err.message : String(err);
        stream.push({
          type: "error",
          reason: "error",
          error: {
            role: "assistant" as const,
            content: [],
            stopReason: "error" as StopReason,
            errorMessage,
            api: model.api,
            provider: model.provider,
            model: model.id,
            usage: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 0,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            timestamp: Date.now(),
          },
        });
      } finally {
        stream.end();
      }
    };

    queueMicrotask(() => void run());
    return stream;
  };
}
