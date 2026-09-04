import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { TaskOutputWriter, getTaskOutputPath } from "../src/observability/task-output.js";
import { SubprocessRunner } from "../src/runtimes/index.js";
import type { AgentDefinition, ExecutionOptions } from "../src/types.js";

async function tempPath(name: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "task-output-"));
  return path.join(dir, name);
}

describe("TaskOutputWriter", () => {
  it("persists appended chunks in arrival order", async () => {
    const writer = new TaskOutputWriter(await tempPath("run.output"));
    await writer.init();

    writer.append("first ");
    writer.append("second ");
    writer.append("third");
    await writer.close();

    expect(await fs.readFile(writer.path, "utf8")).toBe("first second third");
  });

  it("creates the file even when the run produces no output", async () => {
    const writer = new TaskOutputWriter(await tempPath("silent.output"));
    await writer.init();
    await writer.close();

    expect(await fs.readFile(writer.path, "utf8")).toBe("");
  });

  it("stops writing at the cap and records why", async () => {
    const writer = new TaskOutputWriter(await tempPath("capped.output"), 8);
    await writer.init();

    writer.append("12345678");
    writer.append("this chunk crosses the cap");
    writer.append("and this one is dropped entirely");
    await writer.close();

    const content = await fs.readFile(writer.path, "utf8");
    expect(content).toContain("12345678");
    expect(content).toContain("[output truncated");
    expect(content).not.toContain("dropped entirely");
  });

  it("refuses to write through a symlink planted at the output path", async () => {
    if (process.platform === "win32") return;

    const target = await tempPath("victim.txt");
    await fs.writeFile(target, "original", "utf8");
    const link = path.join(path.dirname(target), "run.output");
    await fs.symlink(target, link);

    const writer = new TaskOutputWriter(link);
    await expect(writer.init()).rejects.toThrow();

    writer.append("attacker content");
    await writer.close();
    expect(await fs.readFile(target, "utf8")).toBe("original");
  });
});

describe("SubprocessRunner streaming", () => {
  const agent: AgentDefinition = {
    name: "streamer",
    description: "Agent used to verify streamed output",
    runtime: "pi-subprocess",
    turnBudget: 4,
  };

  const options: ExecutionOptions = {
    agent,
    prompt: "stream something",
    depth: 1,
  };

  it("reports progress while the child runs and keeps the transcript on disk", async () => {
    const second = JSON.stringify({ type: "message", content: "still working" });
    const stream = [
      JSON.stringify({ type: "message", content: "working on it" }),
      second,
      JSON.stringify({ type: "agent_end", messages: [{ role: "assistant", content: "done" }] }),
      "",
    ].join("\n");

    // Cut inside the second event, so one line only completes once the next chunk arrives.
    const cut = stream.indexOf(second) + 10;
    const chunks = [stream.slice(0, cut), stream.slice(cut)];

    const progressBeforeExit: string[] = [];
    const runner = new SubprocessRunner({
      spawnFn: async (_cmd, _args, opts) => {
        for (const chunk of chunks) {
          opts?.onStdout?.(chunk);
        }
        // Anything reported by now arrived before the process was known to have exited.
        return { stdout: chunks.join(""), stderr: "", exitCode: 0 };
      },
    });

    const record = await runner.execute(agent, options, undefined, (chunk) => {
      progressBeforeExit.push(String(chunk));
    });

    expect(record.status).toBe("completed");
    expect(progressBeforeExit).toContain("working on it");
    expect(progressBeforeExit).toContain("still working");

    expect(record.outputFile).toBe(getTaskOutputPath(record.id));
    const persisted = await fs.readFile(record.outputFile!, "utf8");
    expect(persisted).toBe(chunks.join(""));
    await fs.rm(record.outputFile!, { force: true });
  });
});
