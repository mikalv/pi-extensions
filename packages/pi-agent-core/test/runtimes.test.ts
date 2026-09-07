import { describe, expect, it } from "bun:test";
import {
  type AgentDefinition,
  type ExecutionOptions,
  type RunRecord,
  type RuntimeType,
} from "../src/types.js";
import {
  ClaudeRunner,
  CodexRunner,
  CopilotRunner,
  CustomRunner,
  GeminiRunner,
  InProcessRunner,
  SubprocessRunner,
  createRuntimeRunner,
  getRuntimeRunner,
  registerRuntimeRunner,
} from "../src/runtimes/index.js";
import type { AgentRunner } from "../src/runtimes/runner-interface.js";

describe("Pluggable Runtime Adapters", () => {
  const baseAgent: AgentDefinition = {
    name: "test-agent",
    description: "A test agent for runtime verification",
    runtime: "pi-inprocess",
    turnBudget: 10,
    systemPrompt: "You are a test agent.",
  };

  const baseOptions: ExecutionOptions = {
    agent: baseAgent,
    prompt: "Execute test task",
    depth: 1,
  };

  describe("Runtime Factory & Registry", () => {
    it("resolves default in-process runner for pi-inprocess", () => {
      const runner = getRuntimeRunner("pi-inprocess");
      expect(runner).toBeDefined();
      expect(runner.runtime).toBe("pi-inprocess");
      expect(runner).toBeInstanceOf(InProcessRunner);
    });

    it("resolves subprocess runner for pi-subprocess", () => {
      const runner = getRuntimeRunner("pi-subprocess");
      expect(runner).toBeDefined();
      expect(runner.runtime).toBe("pi-subprocess");
      expect(runner).toBeInstanceOf(SubprocessRunner);
    });

    it("resolves claude runner for claude", () => {
      const runner = getRuntimeRunner("claude");
      expect(runner).toBeDefined();
      expect(runner.runtime).toBe("claude");
      expect(runner).toBeInstanceOf(ClaudeRunner);
    });

    it("resolves codex runner for codex", () => {
      const runner = getRuntimeRunner("codex");
      expect(runner).toBeDefined();
      expect(runner.runtime).toBe("codex");
      expect(runner).toBeInstanceOf(CodexRunner);
    });

    it("resolves gemini runner for gemini", () => {
      const runner = getRuntimeRunner("gemini");
      expect(runner).toBeDefined();
      expect(runner.runtime).toBe("gemini");
      expect(runner).toBeInstanceOf(GeminiRunner);
    });

    it("resolves copilot runner for copilot", () => {
      const runner = getRuntimeRunner("copilot");
      expect(runner).toBeDefined();
      expect(runner.runtime).toBe("copilot");
      expect(runner).toBeInstanceOf(CopilotRunner);
    });

    it("resolves custom runner for custom", () => {
      const runner = getRuntimeRunner("custom");
      expect(runner).toBeDefined();
      expect(runner.runtime).toBe("custom");
      expect(runner).toBeInstanceOf(CustomRunner);
    });

    it("creates runner by agent definition with fallback to pi-inprocess", () => {
      const runnerWithoutRuntime = createRuntimeRunner({
        name: "no-runtime",
        description: "Agent without runtime specified",
      });
      expect(runnerWithoutRuntime.runtime).toBe("pi-inprocess");

      const runnerWithSubprocess = createRuntimeRunner({
        ...baseAgent,
        runtime: "pi-subprocess",
      });
      expect(runnerWithSubprocess.runtime).toBe("pi-subprocess");
    });

    it("allows registering custom runtime implementations", () => {
      class MockCustomRunner implements AgentRunner {
        readonly runtime = "custom" as const;
        async execute(
          agent: AgentDefinition,
          options: ExecutionOptions
        ): Promise<RunRecord> {
          return {
            id: "custom_123",
            agent: agent.name,
            runtime: "custom",
            status: "completed",
            state: "DONE",
            prompt: options.prompt,
            output: "Mock custom output",
            turns: 1,
            turnBudget: 10,
            tokens: { input: 10, output: 20, total: 30 },
            startedAt: Date.now(),
            completedAt: Date.now(),
            durationMs: 5,
            depth: options.depth ?? 0,
          };
        }
      }

      registerRuntimeRunner("custom", new MockCustomRunner());
      const runner = getRuntimeRunner("custom");
      expect(runner).toBeInstanceOf(MockCustomRunner);
    });
  });

  describe("InProcessRunner", () => {
    it("executes task with direct completion handler", async () => {
      let customExecutorCalled = false;
      const runner = new InProcessRunner({
        executor: async (agent, options) => {
          customExecutorCalled = true;
          return {
            output: `Executed in-process: ${options.prompt} for ${agent.name}`,
            turns: 2,
            tokens: { input: 15, output: 35, total: 50 },
          };
        },
      });

      const updates: string[] = [];
      const record = await runner.execute(
        baseAgent,
        baseOptions,
        undefined,
        (chunk) => updates.push(chunk)
      );

      expect(customExecutorCalled).toBe(true);
      expect(record.status).toBe("completed");
      expect(record.state).toBe("DONE");
      expect(record.output).toContain("Executed in-process: Execute test task");
      expect(record.turns).toBe(2);
      expect(record.tokens.total).toBe(50);
      expect(record.depth).toBe(1);
    });

    it("handles abort signal cancellation", async () => {
      const controller = new AbortController();
      controller.abort();

      const runner = new InProcessRunner();
      const record = await runner.execute(
        baseAgent,
        baseOptions,
        controller.signal
      );

      expect(record.status).toBe("aborted");
      expect(record.state).toBe("DONE");
      expect(record.error).toBe("Execution was aborted");
    });

    it("captures execution errors gracefully", async () => {
      const runner = new InProcessRunner({
        executor: async () => {
          throw new Error("Simulated model failure");
        },
      });

      const record = await runner.execute(baseAgent, baseOptions);
      expect(record.status).toBe("failed");
      expect(record.state).toBe("DONE");
      expect(record.error).toBe("Simulated model failure");
    });

    it("fails with descriptive error instead of hanging when model or tools are invoked without valid provider", async () => {
      const runner = new InProcessRunner();
      const mockCtx = {
        model: { provider: "unregistered-provider", id: "fake-model", api: "unsupported" },
        modelRegistry: {
          getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "fake-key" }),
        },
      };

      const record = await runner.execute(
        { ...baseAgent, tools: ["read"] },
        { ...baseOptions, ctx: mockCtx as any }
      );

      expect(record.status).toBe("failed");
      expect(record.state).toBe("DONE");
      expect(record.error).toContain("Model execution failed");
    });
  });

  describe("SubprocessRunner", () => {
    it("formats command line arguments with depth and json mode", () => {
      const runner = new SubprocessRunner();
      const args = runner.buildArgs(
        {
          ...baseAgent,
          model: "zai/glm-5.2",
          thinking: "high",
          tools: ["read", "grep"],
        },
        {
          ...baseOptions,
          depth: 2,
          parentRunId: "run_parent_1",
          turnBudget: 15,
        }
      );

      expect(args).toContain("--mode");
      expect(args).toContain("json");
      expect(args).toContain("-p");
      expect(args).toContain("--model");
      expect(args).toContain("zai/glm-5.2");
      expect(args).toContain("--thinking");
      expect(args).toContain("high");
      expect(args).toContain("--tools");
      expect(args).toContain("read,grep");
    });

    it("constructs environment variables including depth and recursion headers", () => {
      const runner = new SubprocessRunner();
      const env = runner.buildEnv(baseAgent, {
        ...baseOptions,
        depth: 3,
        parentRunId: "parent_xyz",
      });

      expect(env.PI_SUBAGENT).toBe("1");
      expect(env.PI_SUBAGENT_DEPTH).toBe("3");
      expect(env.PI_PARENT_RUN_ID).toBe("parent_xyz");
      expect(env.PI_RECURSION_DEPTH_HEADER).toBe("Depth: 3/10");
    });

    it("points the child at the parent session so approval prompts can be forwarded", () => {
      const runner = new SubprocessRunner();
      const env = runner.buildEnv(baseAgent, { ...baseOptions, sessionId: "session_abc" });

      expect(env.PI_SUBAGENT_PARENT_SESSION).toBe("session_abc");
    });

    it("lets an explicit parent session in options.env win over the caller's session id", () => {
      const runner = new SubprocessRunner();
      const env = runner.buildEnv(baseAgent, {
        ...baseOptions,
        sessionId: "session_abc",
        env: { PI_SUBAGENT_PARENT_SESSION: "session_override" },
      });

      expect(env.PI_SUBAGENT_PARENT_SESSION).toBe("session_override");
    });

    it("parses streaming JSON events from subprocess output", () => {
      const runner = new SubprocessRunner();
      const events: unknown[] = [];
      const onEvent = (ev: unknown) => events.push(ev);

      const jsonStream = [
        JSON.stringify({ type: "turn_start", turn: 1 }),
        JSON.stringify({ type: "message", content: "Working on task" }),
        JSON.stringify({
          type: "tool_call",
          tool: "read",
          args: { path: "foo.ts" },
        }),
        JSON.stringify({
          type: "done",
          output: "Finished successfully",
          usage: { input: 100, output: 50, total: 150 },
        }),
      ].join("\n");

      const result = runner.parseStreamOutput(jsonStream, onEvent);
      expect(result.output).toBe("Finished successfully");
      expect(result.tokens.total).toBe(150);
      expect(result.toolCalls?.length).toBe(1);
      expect(result.toolCalls?.[0].tool).toBe("read");
      expect(events.length).toBe(4);
    });

    it("parses plain text output when non-json is emitted", () => {
      const runner = new SubprocessRunner();
      const rawText = "Plain stdout output line 1\nLine 2 done";
      const result = runner.parseStreamOutput(rawText);
      expect(result.output).toBe(rawText);
    });

    it("executes simulated subprocess and produces valid RunRecord", async () => {
      const runner = new SubprocessRunner({
        spawnFn: async (_cmd, _args, _opts) => {
          return {
            stdout: JSON.stringify({
              type: "done",
              output: "Subprocess executed successfully",
              usage: { input: 200, output: 80, total: 280 },
              turns: 3,
            }),
            stderr: "",
            exitCode: 0,
          };
        },
      });

      const record = await runner.execute(
        { ...baseAgent, runtime: "pi-subprocess" },
        baseOptions
      );

      expect(record.status).toBe("completed");
      expect(record.runtime).toBe("pi-subprocess");
      expect(record.output).toBe("Subprocess executed successfully");
      expect(record.tokens.total).toBe(280);
      expect(record.turns).toBe(3);
    });
  });

  describe("SubprocessRunner against the real pi --mode json protocol", () => {
    // Shapes captured from `pi --mode json --no-session -p ...`. The synthetic events used above
    // ("message", "done", "tool_call") are not emitted by pi and never were.
    const assistantMessage = {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "The user wants DONE." },
        { type: "text", text: "DONE" },
      ],
      usage: { input: 7832, output: 51, cacheRead: 17792, cacheWrite: 0, totalTokens: 25675 },
    };

    const realStream = [
      JSON.stringify({ type: "session", version: 3, id: "01a05a09" }),
      JSON.stringify({ type: "agent_start" }),
      JSON.stringify({ type: "turn_start" }),
      JSON.stringify({
        type: "tool_execution_start",
        toolCallId: "call_7f78",
        toolName: "read",
        args: { path: "package.json" },
      }),
      JSON.stringify({
        type: "tool_execution_end",
        toolCallId: "call_7f78",
        toolName: "read",
        result: { content: [{ type: "text", text: "{}" }] },
        isError: false,
      }),
      JSON.stringify({ type: "message_end", message: assistantMessage }),
      JSON.stringify({ type: "turn_end", message: assistantMessage }),
      JSON.stringify({ type: "agent_end", messages: [assistantMessage] }),
      JSON.stringify({ type: "agent_settled" }),
    ].join("\n");

    it("returns the assistant's text as output, not the whole event stream", () => {
      const runner = new SubprocessRunner();
      const result = runner.parseStreamOutput(realStream);

      expect(result.output).toBe("DONE");
      expect(result.output).not.toContain("agent_settled");
    });

    it("reports the usage the child actually reported", () => {
      const runner = new SubprocessRunner();
      const result = runner.parseStreamOutput(realStream);

      expect(result.tokens.input).toBe(7832);
      expect(result.tokens.output).toBe(51);
      expect(result.tokens.cacheRead).toBe(17792);
      expect(result.tokens.total).toBe(7883);
    });

    it("records tool calls with their results", () => {
      const runner = new SubprocessRunner();
      const result = runner.parseStreamOutput(realStream);

      expect(result.toolCalls?.length).toBe(1);
      expect(result.toolCalls?.[0].tool).toBe("read");
      expect(result.toolCalls?.[0].args).toEqual({ path: "package.json" });
      expect(result.toolCalls?.[0].result).toBeDefined();
    });

    it("excludes thinking blocks from the output", () => {
      const runner = new SubprocessRunner();
      const result = runner.parseStreamOutput(realStream);

      expect(result.output).not.toContain("The user wants DONE");
    });

    it("selects the model with --model, the flag that selects a model", () => {
      const runner = new SubprocessRunner();
      const args = runner.buildArgs({ ...baseAgent, model: "zai/glm-5.2" }, baseOptions);

      expect(args).toContain("--model");
      expect(args).not.toContain("--models");
      expect(args[args.indexOf("--model") + 1]).toBe("zai/glm-5.2");
    });

    it("omits --thinking for a boolean, which is not a thinking level", () => {
      const runner = new SubprocessRunner();
      const args = runner.buildArgs({ ...baseAgent, thinking: true }, baseOptions);

      expect(args).not.toContain("--thinking");
    });

    it("keeps the exit code in the error when the child says nothing on stderr", async () => {
      const runner = new SubprocessRunner({
        spawnFn: async () => ({ stdout: "", stderr: "", exitCode: 7 }),
      });

      const record = await runner.execute(baseAgent, baseOptions);

      expect(record.status).toBe("failed");
      expect(record.error).toBe("Subprocess exited with code 7");
    });

    it("leads with the child's own error instead of installer chatter", async () => {
      const stderr = [
        "npm warn deprecated prebuild-install@7.1.3: No longer maintained.",
        "added 382 packages, and audited 383 packages in 11s",
        "npm warn install-scripts 9 packages had install scripts blocked",
        "Error: Failed to load extension /repo/packages/scheduler/index.ts: Cannot find module croner",
      ].join("\n");
      const runner = new SubprocessRunner({
        spawnFn: async () => ({ stdout: "", stderr, exitCode: 1 }),
      });

      const record = await runner.execute(baseAgent, baseOptions);

      expect(record.status).toBe("failed");
      expect(record.error).toContain("Failed to load extension");
      expect(record.error).toContain("code 1");
      expect(record.error).not.toContain("npm warn");
    });

    it("skips npm lines when nothing in stderr looks like an error", async () => {
      const runner = new SubprocessRunner({
        spawnFn: async () => ({ stdout: "", stderr: "npm warn config foo\nthe child gave up", exitCode: 3 }),
      });

      const record = await runner.execute(baseAgent, baseOptions);

      expect(record.error).toBe("Subprocess exited with code 3: the child gave up");
    });

    it("recovers partial turns, tool calls, and tokens when execution times out", async () => {
      const partialJsonl = [
        JSON.stringify({ type: "turn_start", turn: 1 }),
        JSON.stringify({ type: "tool_execution_start", toolCallId: "c1", toolName: "read" }),
        JSON.stringify({
          type: "message_end",
          message: { role: "assistant", usage: { input: 1200, output: 80 } },
        }),
        JSON.stringify({ type: "turn_start", turn: 2 }),
      ].join("\n");

      const runner = new SubprocessRunner({
        spawnFn: async (_cmd, _args, opts) => {
          opts?.onStdout?.(partialJsonl);
          const err = new Error("Execution timed out after 1200000ms");
          (err as any).stdout = partialJsonl;
          throw err;
        },
      });

      const record = await runner.execute(baseAgent, baseOptions);

      expect(record.status).toBe("failed");
      expect(record.error).toContain("timed out after 1200000ms");
      expect(record.turns).toBe(2);
      expect(record.toolCalls?.length).toBe(1);
      expect(record.toolCalls?.[0]?.tool).toBe("read");
      expect(record.tokens?.input).toBe(1200);
      expect(record.tokens?.output).toBe(80);
    });
  });

  describe("External CLI Runners (Claude, Codex, Gemini, Copilot)", () => {
    it("ClaudeRunner formats claude CLI arguments and parses output", () => {
      const runner = new ClaudeRunner();
      const args = runner.buildArgs(
        { ...baseAgent, model: "claude-3-7-sonnet" },
        { ...baseOptions, prompt: "Review PR" }
      );

      expect(args).toContain("-p");
      expect(args).toContain("Review PR");
      expect(args).toContain("--output-format");
      expect(args).toContain("json");
      // Headless default: no interactive permission dialog
      const pmIndex = args.indexOf("--permission-mode");
      expect(pmIndex).toBeGreaterThan(-1);
      expect(args[pmIndex + 1]).toBe("acceptEdits");
    });

    it("ClaudeRunner honours agent.params.permissionMode override", () => {
      const runner = new ClaudeRunner();
      const args = runner.buildArgs(
        { ...baseAgent, params: { permissionMode: "default" } },
        { ...baseOptions, prompt: "x" }
      );
      const pmIndex = args.indexOf("--permission-mode");
      expect(args[pmIndex + 1]).toBe("default");
    });

    it("ClaudeRunner summarises JSON envelope without a final report instead of dumping raw JSON", async () => {
      const runner = new ClaudeRunner({
        spawnFn: async () => ({
          stdout: JSON.stringify({
            subtype: "success",
            is_error: false,
            num_turns: 1,
            session_id: "abc",
            permission_denials: [
              { tool: "Bash", reason: "denied" },
              { tool: "Bash", reason: "denied" },
            ],
            usage: { input_tokens: 10, output_tokens: 5 },
          }),
          stderr: "",
          exitCode: 0,
        }),
      });

      const record = await runner.execute(
        { ...baseAgent, runtime: "claude" },
        baseOptions
      );
      expect(record.status).toBe("completed");
      expect(record.output).toContain("without a final report");
      expect(record.output).toContain("2 tool call(s) denied");
      expect(record.output).not.toContain("session_id");
      expect(record.tokens.input).toBe(10);
      expect(record.tokens.output).toBe(5);
    });

    it("ClaudeRunner executes via spawn adapter", async () => {
      const runner = new ClaudeRunner({
        spawnFn: async () => ({
          stdout: JSON.stringify({
            result: "Claude review complete",
            usage: { input_tokens: 120, output_tokens: 45 },
          }),
          stderr: "",
          exitCode: 0,
        }),
      });

      const record = await runner.execute(
        { ...baseAgent, runtime: "claude" },
        baseOptions
      );
      expect(record.status).toBe("completed");
      expect(record.runtime).toBe("claude");
      expect(record.output).toContain("Claude review complete");
      expect(record.tokens.input).toBe(120);
      expect(record.tokens.output).toBe(45);
    });

    it("CodexRunner formats arguments and executes via codex CLI", async () => {
      const runner = new CodexRunner({
        spawnFn: async () => ({
          stdout: "Codex finished task",
          stderr: "",
          exitCode: 0,
        }),
      });

      const record = await runner.execute(
        { ...baseAgent, runtime: "codex" },
        baseOptions
      );
      expect(record.status).toBe("completed");
      expect(record.runtime).toBe("codex");
      expect(record.output).toBe("Codex finished task");
    });

    it("GeminiRunner formats arguments and executes", async () => {
      const runner = new GeminiRunner({
        spawnFn: async () => ({
          stdout: "Gemini CLI task result",
          stderr: "",
          exitCode: 0,
        }),
      });

      const record = await runner.execute(
        { ...baseAgent, runtime: "gemini" },
        baseOptions
      );
      expect(record.status).toBe("completed");
      expect(record.runtime).toBe("gemini");
      expect(record.output).toBe("Gemini CLI task result");
    });

    it("CopilotRunner formats arguments and executes", async () => {
      const runner = new CopilotRunner({
        spawnFn: async () => ({
          stdout: "Copilot task result",
          stderr: "",
          exitCode: 0,
        }),
      });

      const record = await runner.execute(
        { ...baseAgent, runtime: "copilot" },
        baseOptions
      );
      expect(record.status).toBe("completed");
      expect(record.runtime).toBe("copilot");
      expect(record.output).toBe("Copilot task result");
    });

    it("CustomRunner uses custom handler or fallback", async () => {
      const runner = new CustomRunner({
        handler: async (agent, options) => ({
          output: `Custom handled: ${options.prompt}`,
          tokens: { input: 1, output: 2, total: 3 },
        }),
      });

      const record = await runner.execute(
        { ...baseAgent, runtime: "custom" },
        baseOptions
      );
      expect(record.status).toBe("completed");
      expect(record.runtime).toBe("custom");
      expect(record.output).toBe("Custom handled: Execute test task");
    });
  });

  describe("Worktree Management in SubprocessRunner", () => {
    it("identifies worktree requirement from agent or execution options", () => {
      const runner = new SubprocessRunner();
      expect(runner.requiresWorktree(baseAgent, baseOptions)).toBe(false);

      expect(
        runner.requiresWorktree(
          { ...baseAgent, worktree: true },
          baseOptions
        )
      ).toBe(true);

      expect(
        runner.requiresWorktree(baseAgent, {
          ...baseOptions,
          worktree: true,
        })
      ).toBe(true);
    });
  });
});
