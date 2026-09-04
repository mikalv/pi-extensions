import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { Type } from "@earendil-works/pi-ai";
import { listPiInstances, formatInstancesTable } from "./inspect.ts";
import { InstancesOverlay } from "./overlay.ts";

export * from "./inspect.ts";
export * from "./overlay.ts";

export default function piInstances(pi: ExtensionAPI): void {
  // 1. Tool for AI agents
  pi.registerTool({
    name: "pi_instances_list",
    description:
      "List all currently running Pi agent instances on the system, including their PID, TTY, elapsed runtime, and working directory (CWD).",
    parameters: Type.Object({}),
    execute: async () => {
      const instances = await listPiInstances();
      const table = formatInstancesTable(instances);
      return {
        content: [
          {
            type: "text",
            text: `${table}\n\nJSON:\n${JSON.stringify(instances, null, 2)}`,
          },
        ],
        details: { instances, total: instances.length },
      };
    },
  });

  // 2. Slash command handler
  const commandHandler = async (_args: string, ctx: ExtensionCommandContext) => {
    const instances = await listPiInstances();

    if (!ctx.hasUI) {
      console.log(formatInstancesTable(instances));
      return;
    }

    try {
      await ctx.ui.custom<void>(
        async (_tui, _theme, _keybindings, done) => {
          const overlay = new InstancesOverlay(instances, () => listPiInstances());
          overlay.onClose = done;
          return overlay as any;
        },
        {
          overlay: true,
          overlayOptions: {
            width: "85%",
            minWidth: 65,
            maxHeight: "85%",
            anchor: "top-center",
            margin: { top: 1, left: 2, right: 2 },
          },
        },
      );
    } catch {
      ctx.ui.notify(formatInstancesTable(instances), "info");
    }
  };

  pi.registerCommand("instances", {
    description: "List alle kjørende Pi-instanser og deres CWD.",
    handler: commandHandler,
  });

  pi.registerCommand("pi-ps", {
    description: "Alias for /instances: List alle kjørende Pi-instanser og deres CWD.",
    handler: commandHandler,
  });
}
