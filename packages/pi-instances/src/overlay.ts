import type { PiInstance } from "./inspect.ts";
import { formatInstancesTable } from "./inspect.ts";

export class InstancesOverlay {
  onClose?: () => void;
  requestRender?: () => void;
  private instances: PiInstance[];
  private refreshing = false;

  constructor(
    initialInstances: PiInstance[],
    private refreshFn: () => Promise<PiInstance[]>,
  ) {
    this.instances = initialInstances;
  }

  handleInput(data: string): void {
    if (data === "r" || data === "R") {
      if (this.refreshing) return;
      this.refreshing = true;
      this.requestRender?.();
      void this.refreshFn()
        .then((updated) => {
          this.instances = updated;
        })
        .finally(() => {
          this.refreshing = false;
          this.requestRender?.();
        });
    } else if (
      data === "q" ||
      data === "Q" ||
      data === "\x1b" || // Esc
      data === "\r" || // Enter
      data === "\n"
    ) {
      this.onClose?.();
    }
  }

  render(width: number): string[] {
    const lines: string[] = [];
    const title = ` Pi Aktive Instanser (${this.instances.length}) ${this.refreshing ? " [oppdaterer...]" : ""}`;
    const headerBorder = "─".repeat(Math.max(40, Math.min(width - 4, 85)));

    lines.push(title);
    lines.push(headerBorder);

    const table = formatInstancesTable(this.instances);
    for (const row of table.split("\n")) {
      lines.push(row);
    }

    lines.push(headerBorder);
    lines.push(" [r] Oppdater   [q / Esc / Enter] Lukk");

    return lines;
  }
}
