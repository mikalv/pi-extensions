import { describe, expect, test } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readTaskOutputDelta } from "../src/observability/task-output.js";
import { type RunRecord, createRunRecord } from "../src/types.js";
import {
  SubagentViewComponent,
  SubagentViewModel,
  TranscriptTail,
  canSteer,
  orderRuns,
} from "../src/ui/subagent-view.js";

function run(overrides: Partial<RunRecord> = {}): RunRecord {
  return Object.assign(
    createRunRecord({ agent: overrides.agent ?? "worker", prompt: "task" }),
    overrides,
  );
}

const theme = {
  bold: (s: string) => s,
  fg: (_c: string, s: string) => s,
  bg: (_c: string, s: string) => s,
};

function component(runs: RunRecord[], onSteer?: (id: string, msg: string) => boolean) {
  const sent: Array<{ id: string; msg: string }> = [];
  const view = new SubagentViewComponent(
    theme,
    () => {},
    () => {},
    () => runs,
    (id, msg) => {
      sent.push({ id, msg });
      return onSteer ? onSteer(id, msg) : true;
    },
  );
  return { view, sent };
}

describe("readTaskOutputDelta", () => {
  test("returns only the bytes appended since the last offset", async () => {
    const dir = await mkdtemp(join(tmpdir(), "delta-"));
    const path = join(dir, "out");
    await writeFile(path, "first\n");

    const first = await readTaskOutputDelta(path, 0);
    expect(first.content).toBe("first\n");

    await writeFile(path, "first\nsecond\n");
    const second = await readTaskOutputDelta(path, first.newOffset);
    expect(second.content).toBe("second\n");
    expect(second.newOffset).toBe(13);
  });

  test("re-reads from the start when the file was truncated behind us", async () => {
    const dir = await mkdtemp(join(tmpdir(), "delta-"));
    const path = join(dir, "out");
    await writeFile(path, "a long first transcript\n");
    const stale = await readTaskOutputDelta(path, 0);

    await writeFile(path, "short\n");
    const after = await readTaskOutputDelta(path, stale.newOffset);
    expect(after.content).toBe("short\n");
  });

  test("a missing transcript yields no content instead of throwing", async () => {
    const result = await readTaskOutputDelta(join(tmpdir(), "definitely-absent-transcript"), 0);
    expect(result).toEqual({ content: "", newOffset: 0 });
  });
});

describe("SubagentViewModel", () => {
  test("lists running subagents before finished ones", () => {
    const runs = [
      run({ agent: "done", status: "completed", startTime: 200 }),
      run({ agent: "live", status: "running", startTime: 100 }),
    ];
    expect(orderRuns(runs).map((r) => r.agent)).toEqual(["live", "done"]);
  });

  test("selection stays inside the list", () => {
    const model = new SubagentViewModel(() => [run(), run()]);
    model.moveSelection(-5);
    expect(model.selected).toBe(0);
    model.moveSelection(5);
    expect(model.selected).toBe(1);
  });

  test("zooming targets the selected run and escaping returns to the list", () => {
    const runs = [run({ agent: "a", status: "running" }), run({ agent: "b", status: "running" })];
    const model = new SubagentViewModel(() => runs);
    model.moveSelection(1);
    expect(model.zoomIn()).toBe(true);
    expect(model.zoomed?.agent).toBe("b");
    expect(model.zoomOut()).toBe(true);
    expect(model.zoomed).toBeUndefined();
  });

  test("only a running pi-rpc child accepts typed input", () => {
    expect(canSteer(run({ status: "running", runtime: "pi-rpc" }))).toBe(true);
    expect(canSteer(run({ status: "running", runtime: "pi-subprocess" }))).toBe(false);
    expect(canSteer(run({ status: "completed", runtime: "pi-rpc" }))).toBe(false);
  });

  test("input is withheld when the zoomed run cannot receive it", () => {
    const target = run({ status: "running", runtime: "pi-subprocess" });
    const model = new SubagentViewModel(() => [target]);
    model.zoomIn();
    model.input = "focus on the tests";
    expect(model.takeInput()).toBeNull();
    expect(model.input).toBe("focus on the tests");
  });
});

describe("TranscriptTail", () => {
  test("accumulates output across polls and falls back to the record summary", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tail-"));
    const path = join(dir, "run.output");
    await writeFile(path, "line one\n");

    const tail = new TranscriptTail();
    const record = run({ status: "running", outputFile: path });
    expect(await tail.poll(record)).toBe(true);
    expect(tail.lines(record)).toContain("line one");

    expect(await tail.poll(record)).toBe(false);

    await writeFile(path, "line one\nline two\n");
    expect(await tail.poll(record)).toBe(true);
    expect(tail.lines(record)).toContain("line two");

    const withoutFile = run({ status: "completed" });
    expect(tail.lines(withoutFile).join("\n")).toContain(withoutFile.agent);
  });
});

describe("SubagentViewComponent", () => {
  test("right arrow opens the selected run and escape goes back to the list", () => {
    const runs = [run({ agent: "alpha", status: "running", runtime: "pi-rpc" })];
    const { view } = component(runs);

    expect(view.render(60).join("\n")).toContain("Subagents");
    view.handleInput("\x1b[C");
    expect(view.render(60).join("\n")).toContain("alpha");
    view.handleInput("\x1b");
    expect(view.render(60).join("\n")).toContain("Subagents");
    view.dispose();
  });

  test("typing while zoomed steers the child instead of closing the view", () => {
    const runs = [run({ agent: "alpha", status: "running", runtime: "pi-rpc" })];
    const { view, sent } = component(runs);
    view.handleInput("\x1b[C");

    for (const ch of "quit early") view.handleInput(ch);
    view.handleInput("\r");

    expect(sent).toEqual([{ id: runs[0].id, msg: "quit early" }]);
    expect(view.render(60).join("\n")).toContain("Sent to alpha");
    view.dispose();
  });

  test("a run that cannot be steered shows why instead of a prompt", () => {
    const runs = [run({ agent: "alpha", status: "running", runtime: "pi-subprocess" })];
    const { view, sent } = component(runs);
    view.handleInput("\x1b[C");
    view.handleInput("h");
    view.handleInput("\r");

    expect(sent).toEqual([]);
    expect(view.render(60).join("\n")).toContain("cannot receive input mid-run");
    view.dispose();
  });

  test("backspace edits the pending message", () => {
    const runs = [run({ agent: "alpha", status: "running", runtime: "pi-rpc" })];
    const { view, sent } = component(runs);
    view.handleInput("\x1b[C");
    for (const ch of "abc") view.handleInput(ch);
    view.handleInput("\x7f");
    view.handleInput("\r");

    expect(sent[0]?.msg).toBe("ab");
    view.dispose();
  });

  test("an empty run list renders without a selection", () => {
    const { view } = component([]);
    expect(view.render(60).join("\n")).toContain("no subagent runs yet");
    view.handleInput("\x1b[C");
    expect(view.render(60).join("\n")).toContain("no subagent runs yet");
    view.dispose();
  });
});
