import { Key, matchesKey } from "@earendil-works/pi-tui";
import { readTaskOutputDelta } from "../observability/task-output.js";
import type { RunRecord } from "../types.js";
import { formatPeekContent, panelBorder, panelRow } from "./peek-modal.js";

/** Steering only reaches a child that is alive and listening on stdin. */
export function canSteer(run: RunRecord | undefined): boolean {
  return run?.status === "running" && run.runtime === "pi-rpc";
}

export function steerBlockedReason(run: RunRecord | undefined): string {
  if (!run) return "No run selected";
  if (run.status !== "running") return `Run is ${run.status}; nothing to steer`;
  return `Runtime ${run.runtime} cannot receive input mid-run; use pi-rpc`;
}

/** Active runs first, since those are the ones worth switching to. */
export function orderRuns(runs: RunRecord[]): RunRecord[] {
  const rank = (run: RunRecord): number => (run.status === "running" ? 0 : 1);
  return [...runs].sort((a, b) => rank(a) - rank(b) || b.startTime - a.startTime);
}

/**
 * Navigation and input state for the subagent view, kept free of rendering so it can be tested
 * without a terminal.
 */
export class SubagentViewModel {
  selected = 0;
  zoomedId: string | null = null;
  input = "";

  constructor(private readonly listRuns: () => RunRecord[]) {}

  get runs(): RunRecord[] {
    return orderRuns(this.listRuns());
  }

  get zoomed(): RunRecord | undefined {
    return this.zoomedId ? this.runs.find((run) => run.id === this.zoomedId) : undefined;
  }

  moveSelection(delta: number): void {
    const count = this.runs.length;
    if (count === 0) {
      this.selected = 0;
      return;
    }
    this.selected = Math.min(count - 1, Math.max(0, this.selected + delta));
  }

  zoomIn(): boolean {
    const run = this.runs[this.selected];
    if (!run) return false;
    this.zoomedId = run.id;
    this.input = "";
    return true;
  }

  zoomOut(): boolean {
    if (!this.zoomedId) return false;
    this.zoomedId = null;
    this.input = "";
    return true;
  }

  /** Consumes the typed line, returning it only when the zoomed run can actually receive it. */
  takeInput(): string | null {
    const text = this.input.trim();
    if (!text || !canSteer(this.zoomed)) return null;
    this.input = "";
    return text;
  }
}

/**
 * Follows a run's on-disk transcript by byte offset, so a live run costs only its new output.
 */
export class TranscriptTail {
  private offset = 0;
  private text = "";
  private path?: string;

  /** Returns true when new bytes arrived, so callers can skip a redraw. */
  async poll(run: RunRecord | undefined): Promise<boolean> {
    if (!run) return false;
    if (run.outputFile !== this.path) {
      this.path = run.outputFile;
      this.offset = 0;
      this.text = "";
    }
    if (!this.path) return false;

    const { content, newOffset } = await readTaskOutputDelta(this.path, this.offset);
    this.offset = newOffset;
    if (!content) return false;
    this.text += content;
    return true;
  }

  lines(run: RunRecord | undefined): string[] {
    // Guarded by path so a freshly zoomed run never shows the previous one's transcript.
    if (this.text && run?.outputFile === this.path) return this.text.split("\n");
    return run ? formatPeekContent(run).split("\n") : [];
  }
}

const PRINTABLE = /^[\x20-\x7e\u00a0-\uffff]+$/;

/**
 * Full-screen switcher: a list of runs, right/enter to zoom into one, escape to come back. While
 * zoomed, typing goes to the subagent instead of the main session.
 */
export class SubagentViewComponent {
  private readonly model: SubagentViewModel;
  private readonly tail = new TranscriptTail();
  private readonly timer?: NodeJS.Timeout;
  private scrollOffset = 0;
  private followTail = true;
  private status = "";

  constructor(
    private readonly theme: any,
    private readonly done: () => void,
    private readonly requestRender: () => void,
    listRuns: () => RunRecord[],
    private readonly onSteer?: (runId: string, message: string) => boolean | void,
  ) {
    this.model = new SubagentViewModel(listRuns);
    this.timer = setInterval(() => {
      void this.tail.poll(this.model.zoomed).then((changed) => {
        if (changed || this.model.zoomed?.status === "running") this.requestRender();
      });
    }, 500);
    this.timer.unref?.();
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer);
  }

  private viewportRows(): number {
    const rows = Math.max(18, (process.stdout as any).rows || 24);
    return Math.max(6, rows - 12);
  }

  handleInput(data: string): void {
    if (this.model.zoomed) {
      this.handleZoomedInput(data);
      return;
    }
    this.handleListInput(data);
  }

  private close(): void {
    this.dispose();
    if (typeof this.done === "function") this.done();
  }

  private handleListInput(data: string): void {
    if (
      matchesKey(data, "escape") ||
      matchesKey(data, Key.escape) ||
      matchesKey(data, "ctrl+c") ||
      data === "q" ||
      data === "\x1b" ||
      data === "\x03"
    ) {
      this.close();
      return;
    }
    if (matchesKey(data, "up") || matchesKey(data, Key.up) || data === "k" || data === "\x1b[A") {
      this.model.moveSelection(-1);
      this.requestRender();
      return;
    }
    if (matchesKey(data, "down") || matchesKey(data, Key.down) || data === "j" || data === "\x1b[B") {
      this.model.moveSelection(1);
      this.requestRender();
      return;
    }
    if (
      matchesKey(data, "right") ||
      matchesKey(data, Key.right) ||
      matchesKey(data, "enter") ||
      matchesKey(data, Key.enter) ||
      data === "\x1b[C" ||
      data === "\r" ||
      data === "\n"
    ) {
      if (this.model.zoomIn()) {
        this.scrollOffset = 0;
        this.followTail = true;
        this.status = "";
        void this.tail.poll(this.model.zoomed).then(() => this.requestRender());
        this.requestRender();
      }
      return;
    }
  }

  private handleZoomedInput(data: string): void {
    if (matchesKey(data, "escape") || matchesKey(data, Key.escape) || data === "\x1b") {
      this.model.zoomOut();
      this.status = "";
      this.requestRender();
      return;
    }
    if (data === "\x03") {
      this.close();
      return;
    }
    if (matchesKey(data, "enter") || matchesKey(data, Key.enter) || data === "\r" || data === "\n") {
      const run = this.model.zoomed;
      const message = this.model.takeInput();
      if (message && run) {
        const delivered = this.onSteer?.(run.id, message);
        this.status =
          delivered === false ? `${run.agent} refused the message` : `Sent to ${run.agent}: ${message}`;
      } else if (this.model.input.trim()) {
        this.status = steerBlockedReason(run);
      }
      this.requestRender();
      return;
    }
    if (data === "\x7f" || data === "\b") {
      this.model.input = this.model.input.slice(0, -1);
      this.requestRender();
      return;
    }

    const viewport = this.viewportRows();
    if (matchesKey(data, "up") || matchesKey(data, Key.up) || data === "\x1b[A") {
      this.scrollOffset = Math.max(0, this.scrollOffset - 1);
      this.followTail = false;
      this.requestRender();
      return;
    }
    if (matchesKey(data, "down") || matchesKey(data, Key.down) || data === "\x1b[B") {
      this.scrollOffset += 1;
      this.requestRender();
      return;
    }
    if (matchesKey(data, "pageUp") || matchesKey(data, Key.pageUp) || data === "\x1b[5~") {
      this.scrollOffset = Math.max(0, this.scrollOffset - viewport);
      this.followTail = false;
      this.requestRender();
      return;
    }
    if (matchesKey(data, "pageDown") || matchesKey(data, Key.pageDown) || data === "\x1b[6~") {
      this.scrollOffset += viewport;
      this.requestRender();
      return;
    }

    if (PRINTABLE.test(data)) {
      this.model.input += data;
      this.requestRender();
    }
  }

  render(width: number): string[] {
    const panelWidth = Math.max(20, width - 2);
    return this.model.zoomed ? this.renderZoomed(panelWidth) : this.renderList(panelWidth);
  }

  private row(text: string, width: number, color = "toolOutput"): string {
    return panelRow(this.theme, ` ${this.theme.fg(color, text)}`, width);
  }

  private renderList(width: number): string[] {
    const runs = this.model.runs;
    const lines: string[] = [panelBorder(this.theme, width, "╭", "╮")];
    lines.push(panelRow(this.theme, ` ${this.theme.bold("Subagents")}`, width));
    lines.push(this.row(`${runs.filter((r) => r.status === "running").length} running · ${runs.length} total`, width, "muted"));
    lines.push(panelBorder(this.theme, width, "├", "┤"));

    if (runs.length === 0) {
      lines.push(this.row("(no subagent runs yet)", width, "muted"));
    }
    const viewport = this.viewportRows();
    const start = Math.max(0, Math.min(this.model.selected - viewport + 1, runs.length - viewport));
    for (const [index, run] of runs.slice(Math.max(0, start), Math.max(0, start) + viewport).entries()) {
      const actual = Math.max(0, start) + index;
      const marker = actual === this.model.selected ? "›" : " ";
      const label = `${marker} ${run.status === "running" ? "●" : "○"} ${run.agent} [${run.id.slice(0, 8)}] ${run.status} · ${run.turns}/${run.turnBudget} turns · ${run.runtime}`;
      lines.push(this.row(label, width, actual === this.model.selected ? "toolOutput" : "muted"));
    }

    lines.push(panelBorder(this.theme, width, "├", "┤"));
    lines.push(this.row("↑↓ select • →/Enter open • Esc/q close", width, "dim"));
    lines.push(panelBorder(this.theme, width, "╰", "╯"));
    return lines;
  }

  private renderZoomed(width: number): string[] {
    const run = this.model.zoomed!;
    const all = this.tail.lines(run);
    const viewport = this.viewportRows();
    const maxOffset = Math.max(0, all.length - viewport);
    if (this.followTail) this.scrollOffset = maxOffset;
    if (this.scrollOffset > maxOffset) this.scrollOffset = maxOffset;
    if (this.scrollOffset >= maxOffset) this.followTail = true;

    const lines: string[] = [panelBorder(this.theme, width, "╭", "╮")];
    lines.push(panelRow(this.theme, ` ${this.theme.bold(`${run.agent} [${run.id.slice(0, 10)}] (${run.status})`)}`, width));
    lines.push(
      this.row(
        `Turns ${run.turns}/${run.turnBudget} · Tokens ${run.tokens?.total ?? 0} · Tools ${run.toolCalls?.length ?? 0} · ${run.runtime}`,
        width,
        "muted",
      ),
    );
    lines.push(panelBorder(this.theme, width, "├", "┤"));

    const visible = all.slice(this.scrollOffset, this.scrollOffset + viewport);
    for (const line of visible) lines.push(this.row(line, width));
    if (visible.length === 0) lines.push(this.row("(waiting for output)", width, "muted"));

    lines.push(panelBorder(this.theme, width, "├", "┤"));
    const prompt = canSteer(run) ? `› ${this.model.input}` : `(read-only: ${steerBlockedReason(run)})`;
    lines.push(this.row(prompt, width, canSteer(run) ? "toolOutput" : "muted"));
    if (this.status) lines.push(this.row(this.status, width, "muted"));
    lines.push(
      this.row(
        `Type to steer • Enter send • ↑↓/PgUp/PgDn scroll • Esc back  ${this.scrollOffset + 1}-${Math.min(all.length, this.scrollOffset + viewport)}/${all.length}`,
        width,
        "dim",
      ),
    );
    lines.push(panelBorder(this.theme, width, "╰", "╯"));
    return lines;
  }
}

/**
 * Opens the switcher as a full-screen overlay, falling back to a printed list without a TUI.
 */
export async function openSubagentView(
  ctx: { hasUI?: boolean; ui?: any },
  listRuns: () => RunRecord[],
  onSteer?: (runId: string, message: string) => boolean | void,
): Promise<void> {
  if (!ctx.hasUI || !ctx.ui?.custom) {
    const runs = orderRuns(listRuns());
    const summary = runs.length
      ? runs.map((run) => `${run.status === "running" ? "●" : "○"} ${run.agent} [${run.id.slice(0, 8)}] ${run.status}`).join("\n")
      : "(no subagent runs yet)";
    process.stdout.write(`\n${summary}\n`);
    return;
  }

  await ctx.ui.custom(
    (tui: any, theme: any, _keybindings: any, done: () => void) => {
      const resolveDone =
        typeof done === "function" ? done : typeof _keybindings === "function" ? _keybindings : () => {};
      return new SubagentViewComponent(
        theme || tui?.theme,
        resolveDone,
        () => tui?.requestRender?.(),
        listRuns,
        onSteer,
      );
    },
    { overlay: true },
  );
}
