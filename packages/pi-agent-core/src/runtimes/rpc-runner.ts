import { spawn } from "node:child_process";
import { TaskOutputWriter, getTaskOutputPath } from "../observability/task-output.js";
import {
  type AgentDefinition,
  type ExecutionOptions,
  type RunRecord,
  createRunRecord,
} from "../types.js";
import { buildSubagentEnv } from "./child-env.js";
import type { AgentRunner } from "./runner-interface.js";
import { JsonLineStream, StreamAggregator } from "./stream-aggregator.js";
import { summarizeChildFailure } from "./subprocess-runner.js";

/** Grace between asking the child to shut down and forcing it. */
const EXIT_GRACE_MS = 2_000;
/** Keep the tail of stderr only; a failing child can produce a lot of it. */
const MAX_STDERR_BYTES = 64 * 1024;

/** Minimal view of a spawned child, so tests can drive the protocol without a real process. */
export interface RpcChild {
  stdin: { write(data: string): void; end(): void };
  stdout: { on(event: "data", cb: (chunk: Buffer | string) => void): void };
  stderr: { on(event: "data", cb: (chunk: Buffer | string) => void): void };
  on(event: "exit" | "error", cb: (arg?: unknown) => void): void;
  kill(signal?: NodeJS.Signals): void;
}

export type RpcSpawnFunction = (
  cmd: string,
  args: string[],
  options: { cwd?: string; env: Record<string, string> },
) => RpcChild;

export interface RpcRunnerOptions {
  binaryPath?: string;
  spawnFn?: RpcSpawnFunction;
}

/**
 * Runs a subagent as `pi --mode rpc`.
 *
 * Print mode can only be handed a prompt and read until it exits, so a running subagent cannot be
 * told anything. RPC mode takes JSONL commands on stdin, which is what makes steering, follow-ups and
 * turn-level aborts possible: `abort` stops the current work without killing the agent, while
 * closing stdin shuts the whole run down cleanly.
 */
export class RpcRunner implements AgentRunner {
  readonly runtime = "pi-rpc" as const;
  private readonly binaryPath: string;
  private readonly spawnFn: RpcSpawnFunction;

  constructor(options?: RpcRunnerOptions) {
    this.binaryPath = options?.binaryPath ?? "pi";
    this.spawnFn =
      options?.spawnFn ??
      ((cmd, args, opts) =>
        spawn(cmd, args, {
          cwd: opts.cwd,
          env: opts.env,
          stdio: ["pipe", "pipe", "pipe"],
        }) as unknown as RpcChild);
  }

  requiresWorktree(agent: AgentDefinition, options: ExecutionOptions): boolean {
    if (options.worktree !== undefined) {
      return Boolean(options.worktree);
    }
    return Boolean(agent.worktree);
  }

  buildArgs(agent: AgentDefinition, options: ExecutionOptions): string[] {
    const args: string[] = ["--mode", "rpc"];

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

    return args;
  }

  buildEnv(agent: AgentDefinition, options: ExecutionOptions): Record<string, string> {
    return buildSubagentEnv(agent, options);
  }

  async execute(
    agent: AgentDefinition,
    options: ExecutionOptions,
    signal?: AbortSignal,
    onUpdate?: (chunk: string) => void,
  ): Promise<RunRecord> {
    const record = createRunRecord({
      agent: agent.name,
      prompt: options.prompt,
      runtime: "pi-rpc",
      depth: options.depth ?? 0,
      parentRunId: options.parentRunId,
      turnBudget: options.turnBudget ?? agent.turnBudget,
      replayKey: options.replayKey,
    });

    const activeSignal = signal ?? options.signal;
    const finalize = (): RunRecord => {
      record.state = "DONE";
      record.completedAt = Date.now();
      record.durationMs = record.completedAt - record.startedAt;
      return record;
    };

    if (activeSignal?.aborted) {
      record.status = "aborted";
      record.error = "Execution was aborted";
      return finalize();
    }

    record.status = "running";
    record.state = "RUNNING";

    const output = new TaskOutputWriter(getTaskOutputPath(record.id));
    try {
      await output.init();
      record.outputFile = output.path;
    } catch {
      // Persisting the transcript is best-effort; the run proceeds without an output file.
    }

    const aggregator = new StreamAggregator();
    const timeoutMs = options.timeout ?? agent.timeout;

    let stderr = "";
    let exitCode: number | undefined;
    let exited = false;
    let aborted = false;
    let timedOut = false;
    let failure: string | undefined;
    let completedByAgent = false;

    let child: RpcChild;
    try {
      child = this.spawnFn(this.binaryPath, this.buildArgs(agent, options), {
        cwd: options.cwd,
        env: this.buildEnv(agent, options),
      });
    } catch (err: unknown) {
      await output.close();
      record.status = "failed";
      record.error = `Could not start ${this.binaryPath} --mode rpc: ${err instanceof Error ? err.message : String(err)}`;
      return finalize();
    }

    let settle: () => void = () => {};
    const finished = new Promise<void>((resolve) => {
      settle = resolve;
    });

    const send = (command: Record<string, unknown>): void => {
      try {
        child.stdin.write(`${JSON.stringify(command)}\n`);
      } catch {
        // The child is already gone; the exit handler reports the failure.
      }
    };

    /** Hands the child every message queued for this run since the last event. */
    const deliverSteering = (): void => {
      for (const message of options.drainSteering?.() ?? []) {
        send({ type: "steer", message });
        onUpdate?.(`steering: ${message}`);
      }
    };

    let forceTimer: ReturnType<typeof setTimeout> | undefined;
    const requestShutdown = (): void => {
      try {
        child.stdin.end();
      } catch {
        // Already closed.
      }
      if (!forceTimer) {
        forceTimer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // Already gone.
          }
        }, EXIT_GRACE_MS);
        forceTimer.unref?.();
      }
    };

    const stream = new JsonLineStream((ev) => {
      aggregator.handleEvent(ev);

      if (typeof ev.content === "string") {
        onUpdate?.(ev.content);
      }

      if (ev.type === "response" && ev.success === false) {
        failure = String(ev.error ?? `RPC command ${String(ev.command ?? "unknown")} failed`);
        requestShutdown();
        settle();
        return;
      }

      // An agent_end carrying willRetry means pi is about to run the turn again, so the run is not
      // over yet. Treating it as the end would report a retrying agent as finished.
      if (ev.type === "agent_end" && ev.willRetry !== true) {
        completedByAgent = true;
        requestShutdown();
        settle();
        return;
      }

      deliverSteering();
    });

    child.stdout.on("data", (chunk) => {
      const text = String(chunk);
      output.append(text);
      stream.push(text);
    });

    child.stderr.on("data", (chunk) => {
      stderr = `${stderr}${String(chunk)}`.slice(-MAX_STDERR_BYTES);
    });

    child.on("error", (err) => {
      failure = err instanceof Error ? err.message : String(err);
      settle();
    });

    child.on("exit", (code) => {
      exited = true;
      exitCode = typeof code === "number" ? code : undefined;
      settle();
    });

    const onAbort = (): void => {
      aborted = true;
      // Ask the agent to stop its current work first, so it can wind down instead of losing the turn.
      send({ type: "abort" });
      requestShutdown();
      settle();
    };
    activeSignal?.addEventListener("abort", onAbort, { once: true });

    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    if (timeoutMs && timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        send({ type: "abort" });
        requestShutdown();
        settle();
      }, timeoutMs);
      timeoutTimer.unref?.();
    }

    try {
      onUpdate?.(`Spawning ${this.binaryPath} --mode rpc (${agent.name})...`);
      send({ type: "prompt", message: options.prompt });
      deliverSteering();
      await finished;
    } finally {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      activeSignal?.removeEventListener("abort", onAbort);
      requestShutdown();
      await output.close();
    }

    const parsed = aggregator.result();
    record.exitCode = exitCode;
    record.output = parsed.output;
    record.turns = parsed.turns;
    record.tokens = parsed.tokens;
    record.toolCalls = parsed.toolCalls;
    record.verdict = parsed.verdict;

    if (aborted) {
      record.status = "aborted";
      record.error = "Execution was aborted";
    } else if (timedOut) {
      record.status = "failed";
      record.error = `Subagent ${agent.name} exceeded its ${timeoutMs}ms budget in RPC mode`;
    } else if (failure || parsed.error) {
      record.status = "failed";
      record.error = failure || parsed.error;
    } else if (completedByAgent) {
      record.status = "completed";
    } else if (exited) {
      record.status = "failed";
      record.error =
        exitCode && exitCode !== 0
          ? summarizeChildFailure(stderr, exitCode)
          : `Subagent ${agent.name} exited without reporting completion`;
    } else {
      record.status = "failed";
      record.error = `Subagent ${agent.name} stopped producing events before finishing`;
    }

    if (forceTimer) clearTimeout(forceTimer);
    return finalize();
  }
}
