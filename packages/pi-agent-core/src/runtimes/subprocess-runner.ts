import { spawn } from "node:child_process";
import {
  type AgentDefinition,
  type ExecutionOptions,
  type RunRecord,
  createRunRecord,
} from "../types.js";
import { TaskOutputWriter, getTaskOutputPath, readTaskOutputDelta } from "../observability/task-output.js";
import { buildSubagentEnv } from "./child-env.js";
import type { AgentRunner, SpawnFunction, SpawnResult } from "./runner-interface.js";
import { JsonLineStream, type ParsedStreamResult, StreamAggregator } from "./stream-aggregator.js";

export type { ParsedStreamResult };

export interface SubprocessRunnerOptions {
  binaryPath?: string;
  spawnFn?: SpawnFunction;
}


/**
 * Picks the lines that explain a failure out of stderr. A child's stderr often opens with npm or
 * installer chatter, so reporting it verbatim buries the reason the run actually failed.
 */
export function summarizeChildFailure(stderr: string, exitCode: number): string {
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
    return buildSubagentEnv(agent, options);
  }

  parseStreamOutput(
    raw: string,
    onEvent?: (ev: unknown) => void
  ): ParsedStreamResult {
    const aggregator = new StreamAggregator();

    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;

      try {
        const ev = JSON.parse(trimmed) as Record<string, unknown>;
        onEvent?.(ev);
        aggregator.handleEvent(ev);
      } catch {
        aggregator.handleText(line);
      }
    }

    return aggregator.result(raw);
  }

  private async defaultSpawn(
    cmd: string,
    args: string[],
    options?: {
      cwd?: string;
      env?: Record<string, string>;
      signal?: AbortSignal;
      timeout?: number;
      activityTimeout?: number;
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
      let lastActivityTime = Date.now();

      proc.stdout.on("data", (d) => {
        lastActivityTime = Date.now();
        const chunk = d.toString();
        stdout += chunk;
        options?.onStdout?.(chunk);
      });

      proc.stderr.on("data", (d) => {
        lastActivityTime = Date.now();
        stderr += d.toString();
      });

      let cleanedUp = false;
      const cleanupTimers = () => {
        if (cleanedUp) return;
        cleanedUp = true;
        if (timeoutId) clearTimeout(timeoutId);
        if (activityInterval) clearInterval(activityInterval);
      };

      const onAbort = () => {
        cleanupTimers();
        try {
          proc.kill("SIGTERM");
        } catch {
          // ignore
        }
        const abortErr = new DOMException("Execution was aborted", "AbortError");
        (abortErr as any).stdout = stdout;
        (abortErr as any).stderr = stderr;
        reject(abortErr);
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
          cleanupTimers();
          try {
            proc.kill("SIGKILL");
          } catch {
            // ignore
          }
          const timeoutErr = new Error(`Execution timed out after ${options.timeout}ms`);
          (timeoutErr as any).stdout = stdout;
          (timeoutErr as any).stderr = stderr;
          reject(timeoutErr);
        }, options.timeout);
      }

      // Default 5-minute silence/stall timeout (300,000ms) to detect frozen LLM streams
      const activityTimeout = options?.activityTimeout ?? 300_000;
      let activityInterval: NodeJS.Timeout | undefined;
      if (activityTimeout > 0) {
        activityInterval = setInterval(() => {
          const silenceMs = Date.now() - lastActivityTime;
          if (silenceMs >= activityTimeout) {
            cleanupTimers();
            try {
              proc.kill("SIGKILL");
            } catch {
              // ignore
            }
            const stallErr = new Error(
              `Subagent process stalled (no output for ${Math.round(silenceMs / 1000)}s; total runtime timeout ${options?.timeout ?? 0}ms)`
            );
            (stallErr as any).stdout = stdout;
            (stallErr as any).stderr = stderr;
            reject(stallErr);
          }
        }, 5000);
        activityInterval.unref?.();
      }

      proc.on("error", (err) => {
        cleanupTimers();
        (err as any).stdout = stdout;
        (err as any).stderr = stderr;
        reject(err);
      });

      proc.on("close", (code) => {
        cleanupTimers();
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

      // Preserve and parse any partial transcript emitted prior to the failure/timeout
      let partialStdout = (err as any)?.stdout;
      if (!partialStdout && output.path) {
        try {
          await output.flush();
          const delta = await readTaskOutputDelta(output.path, 0);
          partialStdout = delta.content;
        } catch {
          // best-effort
        }
      }

      if (partialStdout && typeof partialStdout === "string") {
        try {
          const parsed = this.parseStreamOutput(partialStdout);
          record.output = parsed.output;
          record.turns = parsed.turns;
          record.tokens = parsed.tokens;
          record.toolCalls = parsed.toolCalls;
          record.verdict = parsed.verdict;
        } catch {
          // best-effort
        }
      }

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
