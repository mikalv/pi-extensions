import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import { RpcRunner, type RpcChild } from "../src/runtimes/rpc-runner.js";
import type { AgentDefinition, ExecutionOptions } from "../src/types.js";

const agent: AgentDefinition = {
  name: "rpc-agent",
  description: "Agent used to verify the RPC transport",
  runtime: "pi-rpc",
  turnBudget: 5,
};

const baseOptions: ExecutionOptions = {
  agent,
  prompt: "do the work",
  depth: 1,
};

type Harness = {
  child: RpcChild;
  /** Commands the runner wrote to the child's stdin, in order. */
  sent: Array<Record<string, unknown>>;
  emit: (event: Record<string, unknown>) => void;
  exit: (code: number) => void;
  stdinClosed: () => boolean;
  killed: string[];
};

function harness(onCommand?: (command: Record<string, unknown>, h: Harness) => void): Harness {
  const sent: Array<Record<string, unknown>> = [];
  const killed: string[] = [];
  let closed = false;
  let onStdout: ((chunk: string) => void) | undefined;
  let onExit: ((code?: unknown) => void) | undefined;

  const h: Harness = {
    sent,
    killed,
    stdinClosed: () => closed,
    emit: (event) => onStdout?.(`${JSON.stringify(event)}\n`),
    exit: (code) => onExit?.(code),
    child: {
      stdin: {
        write: (data: string) => {
          for (const line of data.split("\n").filter(Boolean)) {
            const command = JSON.parse(line) as Record<string, unknown>;
            sent.push(command);
            onCommand?.(command, h);
          }
        },
        end: () => {
          closed = true;
        },
      },
      stdout: {
        on: (_event, cb) => {
          onStdout = (chunk) => cb(chunk);
        },
      },
      stderr: { on: () => {} },
      on: (event, cb) => {
        if (event === "exit") onExit = cb;
      },
      kill: (signal) => {
        killed.push(String(signal));
      },
    },
  };
  return h;
}

const assistantEnd = (text: string, extra: Record<string, unknown> = {}) => ({
  type: "agent_end",
  messages: [{ role: "assistant", content: [{ type: "text", text }] }],
  ...extra,
});

describe("RpcRunner", () => {
  it("prompts over stdin and completes on agent_end", async () => {
    const h = harness((command, self) => {
      if (command.type === "prompt") {
        self.emit({ type: "response", command: "prompt", success: true });
        self.emit({ type: "turn_start", turn: 1 });
        self.emit(assistantEnd("all done"));
      }
    });

    const runner = new RpcRunner({ spawnFn: () => h.child });
    const record = await runner.execute(agent, baseOptions);

    expect(record.status).toBe("completed");
    expect(record.output).toBe("all done");
    expect(h.sent[0]).toEqual({ type: "prompt", message: "do the work" });
    // Closing stdin is how the child is told to shut down.
    expect(h.stdinClosed()).toBe(true);

    if (record.outputFile) await fs.rm(record.outputFile, { force: true });
  });

  it("delivers queued steering messages to the running child", async () => {
    const queued = [["hurry up"], ["check the tests"], []];
    const h = harness((command, self) => {
      if (command.type === "prompt") {
        self.emit({ type: "turn_start", turn: 1 });
        self.emit({ type: "turn_end", message: { role: "assistant", content: "thinking" } });
        self.emit(assistantEnd("finished"));
      }
    });

    const runner = new RpcRunner({ spawnFn: () => h.child });
    const record = await runner.execute(agent, {
      ...baseOptions,
      drainSteering: () => queued.shift() ?? [],
    });

    expect(record.status).toBe("completed");
    const steers = h.sent.filter((c) => c.type === "steer").map((c) => c.message);
    expect(steers).toEqual(["hurry up", "check the tests"]);

    if (record.outputFile) await fs.rm(record.outputFile, { force: true });
  });

  it("keeps running when agent_end says a retry is coming", async () => {
    const h = harness((command, self) => {
      if (command.type === "prompt") {
        self.emit(assistantEnd("first attempt", { willRetry: true }));
        self.emit({ type: "turn_start", turn: 2 });
        self.emit(assistantEnd("second attempt"));
      }
    });

    const runner = new RpcRunner({ spawnFn: () => h.child });
    const record = await runner.execute(agent, baseOptions);

    expect(record.status).toBe("completed");
    expect(record.output).toBe("second attempt");

    if (record.outputFile) await fs.rm(record.outputFile, { force: true });
  });

  it("asks the agent to stop before shutting down on abort", async () => {
    const controller = new AbortController();
    const h = harness((command, self) => {
      if (command.type === "prompt") {
        self.emit({ type: "turn_start", turn: 1 });
        controller.abort();
      }
    });

    const runner = new RpcRunner({ spawnFn: () => h.child });
    const record = await runner.execute(agent, baseOptions, controller.signal);

    expect(record.status).toBe("aborted");
    // abort stops the current work; ending stdin is what ends the process.
    expect(h.sent.some((c) => c.type === "abort")).toBe(true);
    expect(h.stdinClosed()).toBe(true);

    if (record.outputFile) await fs.rm(record.outputFile, { force: true });
  });

  it("fails with the reported reason when a command is rejected", async () => {
    const h = harness((command, self) => {
      if (command.type === "prompt") {
        self.emit({
          type: "response",
          command: "prompt",
          success: false,
          error: "no model configured",
        });
      }
    });

    const runner = new RpcRunner({ spawnFn: () => h.child });
    const record = await runner.execute(agent, baseOptions);

    expect(record.status).toBe("failed");
    expect(record.error).toBe("no model configured");

    if (record.outputFile) await fs.rm(record.outputFile, { force: true });
  });

  it("fails when the child exits before reporting completion", async () => {
    const h = harness((command, self) => {
      if (command.type === "prompt") {
        self.exit(0);
      }
    });

    const runner = new RpcRunner({ spawnFn: () => h.child });
    const record = await runner.execute(agent, baseOptions);

    expect(record.status).toBe("failed");
    expect(record.error).toContain("without reporting completion");

    if (record.outputFile) await fs.rm(record.outputFile, { force: true });
  });

  it("requests rpc mode and never passes a prompt argument", () => {
    const runner = new RpcRunner();
    const args = runner.buildArgs({ ...agent, model: "zai/glm-5.2" }, baseOptions);

    expect(args.slice(0, 2)).toEqual(["--mode", "rpc"]);
    expect(args).toContain("--model");
    expect(args).not.toContain("-p");
  });
});
