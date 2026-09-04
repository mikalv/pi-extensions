import { spawn } from "node:child_process";
import {
  type AgentDefinition,
  type ExecutionOptions,
  type RunRecord,
  type ToolCallRecord,
  createRunRecord,
} from "../types.js";
import { TaskOutputWriter, getTaskOutputPath } from "../observability/task-output.js";
import type { AgentRunner, SpawnFunction, SpawnResult } from "./runner-interface.js";

export interface SubprocessRunnerOptions {
  binaryPath?: string;
  spawnFn?: SpawnFunction;
}

export interface ParsedStreamResult {
  output: string;
  turns: number;
  tokens: {
    input: number;
    output: number;
    cacheRead?: number;
    cacheWrite?: number;
    total: number;
  };
  toolCalls?: ToolCallRecord[];
  verdict?: string;
  error?: string;
}

/**
 * Picks the lines that explain a failure out of stderr. A child's stderr often opens with npm or
 * installer chatter, so reporting it verbatim buries the reason the run actually failed.
 */
function summarizeChildFailure(stderr: string, exitCode: number): string {
  const lines = stderr.split("\n").map((line) => line.trim()).filter(Boolean);
  const diagnostics = lines.filter((line) =>
    /^(Error|Failed|Fatal|TypeError|ReferenceError|SyntaxError|Cannot)\b/.test(line),
  );
  const picked = diagnostics.length > 0 ? diagnostics : lines.filter((line) => !/^npm\s/.test(line));
  const base = `Subprocess exited with code ${exitCode}`;
  if (picked.length === 0) return base;
  const more = picked.length > 5 ? `\n(+${picked.length - 5} more stderr lines)` : "";
  return `${base}: ${picked.slice(0, 5).join("\n")}${more}`;
}

/**
 * Splits stdout into whole JSONL events. Chunk boundaries fall wherever the pipe happens to flush, so
 * a line can straddle two chunks and must be buffered until its newline arrives.
 */
class JsonLineStream {
  private buffer = "";

  constructor(private readonly onEvent: (ev: Record<string, unknown>) => void) {}

  push(chunk: string): void {
    this.buffer += chunk;
    let index = this.buffer.indexOf("\n");
    while (index >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (line) {
        try {
          const ev = JSON.parse(line) as unknown;
          if (typeof ev === "object" && ev !== null) {
            this.onEvent(ev as Record<string, unknown>);
          }
        } catch {
          // Plain-text line; the aggregate parse after exit covers unstructured output.
        }
      }
      index = this.buffer.indexOf("\n");
    }
  }
}

export class SubprocessRunner implements AgentRunner {
  readonly runtime = "pi-subprocess" as const;
  private binaryPath: string;
  private spawnFn?: SpawnFunction;

  constructor(options?: SubprocessRunnerOptions) {
    this.binaryPath = options?.binaryPath ?? "pi";
    this.spawnFn = options?.spawnFn;
  }

  requiresWorktree(
    agent: AgentDefinition,
    options: ExecutionOptions
  ): boolean {
    if (options.worktree !== undefined) {
      return Boolean(options.worktree);
    }
    return Boolean(agent.worktree);
  }

  buildArgs(
    agent: AgentDefinition,
    options: ExecutionOptions
  ): string[] {
    const args: string[] = ["--mode", "json"];

    const model = options.model ?? agent.model;
    if (model) {
      args.push("--model", model);
    }

    // --thinking takes a level name. A boolean has no level, and pi rejects it with a warning.
    const thinking = options.thinking ?? agent.thinking;
    if (typeof thinking === "string" && thinking.length > 0) {
      args.push("--thinking", thinking);
    }

    const tools = options.tools ?? agent.tools;
    if (tools && tools.length > 0) {
      args.push("--tools", tools.join(","));
    }

    if (agent.systemPrompt) {
      args.push("--append-system-prompt", agent.systemPrompt);
    }

    args.push("-p", options.prompt);
    return args;
  }

  buildEnv(
    agent: AgentDefinition,
    options: ExecutionOptions
  ): Record<string, string> {
    const depth = options.depth ?? 0;
    const env: Record<string, string> = {
      ...(process.env as Record<string, string>),
      PI_SUBAGENT: "1",
      PI_SUBAGENT_DEPTH: String(depth),
      PI_RECURSION_DEPTH_HEADER: `Depth: ${depth}/10`,
      ...(options.env ?? {}),
    };

    if (options.parentRunId) {
      env.PI_PARENT_RUN_ID = options.parentRunId;
    }

    if (agent.name) {
      env.PI_AGENT_NAME = agent.name;
    }

    // The permission system forwards the child's approval prompts to this session id. Without it
    // every approval-gated tool call inside the subagent is denied instead of asked.
    const parentSession =
      options.env?.PI_SUBAGENT_PARENT_SESSION ?? options.sessionId ?? process.env.PI_SESSION_ID;
    if (parentSession) {
      env.PI_SUBAGENT_PARENT_SESSION = parentSession;
    }

    return env;
  }

  /** Text of an assistant message, excluding thinking blocks. */
  private assistantText(message: unknown): string | undefined {
    if (!message || typeof message !== "object") return undefined;
    const record = message as Record<string, unknown>;
    if (record.role !== "assistant") return undefined;
    if (typeof record.content === "string") {
      return record.content.trim() || undefined;
    }
    if (!Array.isArray(record.content)) return undefined;

    const text = record.content
      .filter(
        (part): part is Record<string, unknown> =>
          typeof part === "object" && part !== null && (part as Record<string, unknown>).type === "text"
      )
      .map((part) => String(part.text ?? ""))
      .join("")
      .trim();
    return text || undefined;
  }

  parseStreamOutput(
    raw: string,
    onEvent?: (ev: unknown) => void
  ): ParsedStreamResult {
    const lines = raw.split("\n");
    let output = "";
    let turns = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheRead = 0;
    let cacheWrite = 0;
    const toolCalls: ToolCallRecord[] = [];
    const toolCallsById = new Map<string, ToolCallRecord>();
    let isStructured = false;
    let error: string | undefined;
    let verdict: string | undefined;

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;

      try {
        const ev = JSON.parse(trimmed) as Record<string, unknown>;
        isStructured = true;
        onEvent?.(ev);

        if (ev.type === "turn_start" || ev.type === "turn") {
          turns = typeof ev.turn === "number" ? ev.turn : turns + 1;
        } else if (ev.type === "message_end" || ev.type === "turn_end") {
          // pi's real protocol: the assistant message and its usage arrive under `message`.
          const text = this.assistantText(ev.message);
          if (text) {
            output = text;
          }
          const message = ev.message as Record<string, unknown> | undefined;
          const usage = message?.usage;
          if (usage && typeof usage === "object") {
            const u = usage as Record<string, number>;
            if (typeof u.input === "number") inputTokens = u.input;
            if (typeof u.output === "number") outputTokens = u.output;
            if (typeof u.cacheRead === "number") cacheRead = u.cacheRead;
            if (typeof u.cacheWrite === "number") cacheWrite = u.cacheWrite;
          }
        } else if (ev.type === "agent_end") {
          if (Array.isArray(ev.messages)) {
            for (const message of ev.messages) {
              const text = this.assistantText(message);
              if (text) output = text;
            }
          }
        } else if (ev.type === "tool_execution_start") {
          const call: ToolCallRecord = {
            tool: String(ev.toolName ?? "unknown"),
            args: ev.args,
            timestamp: Date.now(),
          };
          toolCalls.push(call);
          if (typeof ev.toolCallId === "string") {
            toolCallsById.set(ev.toolCallId, call);
          }
        } else if (ev.type === "tool_execution_end") {
          const call =
            typeof ev.toolCallId === "string" ? toolCallsById.get(ev.toolCallId) : undefined;
          if (call) {
            call.result = ev.result;
          } else {
            toolCalls.push({
              tool: String(ev.toolName ?? "unknown"),
              result: ev.result,
              timestamp: Date.now(),
            });
          }
        } else if (ev.type === "message" || ev.type === "assistant") {
          const content = typeof ev.content === "string" ? ev.content : "";
          if (content) {
            output = content;
          }
        } else if (ev.type === "tool_call" || ev.type === "tool") {
          toolCalls.push({
            tool: String(ev.tool ?? "unknown"),
            args: ev.args,
            result: ev.result,
            timestamp: Date.now(),
          });
        } else if (ev.type === "done" || ev.type === "finish") {
          if (typeof ev.output === "string") {
            output = ev.output;
          }
          if (typeof ev.turns === "number") {
            turns = ev.turns;
          }
          if (ev.usage && typeof ev.usage === "object") {
            const u = ev.usage as Record<string, unknown>;
            inputTokens = typeof u.input === "number" ? u.input : typeof u.input_tokens === "number" ? u.input_tokens : inputTokens;
            outputTokens = typeof u.output === "number" ? u.output : typeof u.output_tokens === "number" ? u.output_tokens : outputTokens;
            cacheRead = typeof u.cacheRead === "number" ? u.cacheRead : cacheRead;
            cacheWrite = typeof u.cacheWrite === "number" ? u.cacheWrite : cacheWrite;
          }
          if (typeof ev.verdict === "string") {
            verdict = ev.verdict;
          }
        } else if (ev.type === "error") {
          error = String(ev.message ?? ev.error ?? "Subprocess error");
        }
      } catch {
        // Plain text line
        if (!isStructured) {
          output = output ? `${output}\n${line}` : line;
        }
      }
    }

    const total = inputTokens + outputTokens;
    return {
      output: output || raw.trim(),
      turns: Math.max(1, turns),
      tokens: {
        input: inputTokens,
        output: outputTokens,
        cacheRead,
        cacheWrite,
        total: total || Math.ceil((output.length || raw.length) / 4),
      },
      toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
      verdict,
      error,
    };
  }

  private async defaultSpawn(
    cmd: string,
    args: string[],
    options?: {
      cwd?: string;
      env?: Record<string, string>;
      signal?: AbortSignal;
      timeout?: number;
      onStdout?: (chunk: string) => void;
    }
  ): Promise<SpawnResult> {
    return new Promise((resolve, reject) => {
      const proc = spawn(cmd, args, {
        cwd: options?.cwd,
        env: options?.env,
        stdio: ["ignore", "pipe", "pipe"],
      });

      let stdout = "";
      let stderr = "";

      proc.stdout.on("data", (d) => {
        const chunk = d.toString();
        stdout += chunk;
        options?.onStdout?.(chunk);
      });

      proc.stderr.on("data", (d) => {
        stderr += d.toString();
      });

      const onAbort = () => {
        try {
          proc.kill("SIGTERM");
        } catch {
          // ignore
        }
        reject(new DOMException("Execution was aborted", "AbortError"));
      };

      if (options?.signal) {
        if (options.signal.aborted) {
          onAbort();
          return;
        }
        options.signal.addEventListener("abort", onAbort, { once: true });
      }

      let timeoutId: NodeJS.Timeout | undefined;
      if (options?.timeout && options.timeout > 0) {
        timeoutId = setTimeout(() => {
          try {
            proc.kill("SIGKILL");
          } catch {
            // ignore
          }
          reject(new Error(`Execution timed out after ${options.timeout}ms`));
        }, options.timeout);
      }

      proc.on("error", (err) => {
        if (timeoutId) clearTimeout(timeoutId);
        reject(err);
      });

      proc.on("close", (code) => {
        if (timeoutId) clearTimeout(timeoutId);
        if (options?.signal) {
          options.signal.removeEventListener("abort", onAbort);
        }
        resolve({
          stdout,
          stderr,
          exitCode: code ?? 0,
        });
      });
    });
  }

  async execute(
    agent: AgentDefinition,
    options: ExecutionOptions,
    signal?: AbortSignal,
    onUpdate?: (chunk: string) => void
  ): Promise<RunRecord> {
    const record = createRunRecord({
      agent: agent.name,
      prompt: options.prompt,
      runtime: "pi-subprocess",
      depth: options.depth ?? 0,
      parentRunId: options.parentRunId,
      turnBudget: options.turnBudget ?? agent.turnBudget,
      replayKey: options.replayKey,
    });

    const activeSignal = signal ?? options.signal;

    if (activeSignal?.aborted) {
      record.status = "aborted";
      record.state = "DONE";
      record.error = "Execution was aborted";
      record.completedAt = Date.now();
      record.durationMs = record.completedAt - record.startedAt;
      return record;
    }

    record.status = "running";
    record.state = "RUNNING";

    const args = this.buildArgs(agent, options);
    const env = this.buildEnv(agent, options);
    const spawnExecutor = this.spawnFn ?? this.defaultSpawn.bind(this);

    const output = new TaskOutputWriter(getTaskOutputPath(record.id));
    try {
      await output.init();
      record.outputFile = output.path;
    } catch {
      // Persisting the transcript is best-effort; the run proceeds without an output file.
    }

    // Progress must come off the stream while the child runs. Parsing only after it exits reported a
    // finished run as though it were still working, and lost everything if the process was killed.
    const live = new JsonLineStream((ev) => {
      if (typeof ev.content === "string") {
        onUpdate?.(ev.content);
      }
    });

    try {
      onUpdate?.(`Spawning ${this.binaryPath} (${agent.name})...`);

      const spawnRes = await spawnExecutor(this.binaryPath, args, {
        cwd: options.cwd,
        env,
        signal: activeSignal,
        timeout: options.timeout ?? agent.timeout,
        onStdout: (chunk) => {
          output.append(chunk);
          live.push(chunk);
        },
      });

      record.exitCode = spawnRes.exitCode;
      const parsed = this.parseStreamOutput(spawnRes.stdout);

      record.output = parsed.output;
      record.turns = parsed.turns;
      record.tokens = parsed.tokens;
      record.toolCalls = parsed.toolCalls;
      record.verdict = parsed.verdict;

      if (spawnRes.exitCode !== 0 || parsed.error) {
        record.status = "failed";
        record.error =
          parsed.error ||
          summarizeChildFailure(spawnRes.stderr, spawnRes.exitCode);
      } else {
        record.status = "completed";
      }

      record.state = "DONE";
      record.completedAt = Date.now();
      record.durationMs = record.completedAt - record.startedAt;
    } catch (err: unknown) {
      record.state = "DONE";
      record.completedAt = Date.now();
      record.durationMs = record.completedAt - record.startedAt;

      const isAbort =
        (err instanceof DOMException && err.name === "AbortError") ||
        (err instanceof Error && err.message.toLowerCase().includes("abort")) ||
        activeSignal?.aborted;

      if (isAbort) {
        record.status = "aborted";
        record.error = "Execution was aborted";
      } else {
        record.status = "failed";
        record.error = err instanceof Error ? err.message : String(err);
      }
    } finally {
      await output.close();
    }

    return record;
  }
}
