import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { Type } from "@earendil-works/pi-ai";
import fs from "node:fs";
import {
  ensurePiWebRunning,
  getRunningInstance,
  stopPiWeb,
  openBrowser,
  getLogFilePath,
  getStateFilePath,
} from "./service.ts";

export default function piWebExtension(pi: ExtensionAPI): void {
  // 1. Tool for AI agents
  pi.registerTool({
    name: "pi_web_status",
    description:
      "Get the running status and URL of the local Pi Web UI server. Returns whether Pi Web is active, its port, URL, and PID.",
    parameters: Type.Object({}),
    execute: async () => {
      const instance = await getRunningInstance();
      if (!instance) {
        return {
          content: [
            {
              type: "text",
              text: "Pi Web is not currently running. It can be started by the user with the '/web' slash command.",
            },
          ],
          details: { running: false },
        };
      }

      return {
        content: [
          {
            type: "text",
            text: `Pi Web is running at ${instance.url} (PID ${instance.pid}, port ${instance.port}). Started at: ${instance.startedAt}`,
          },
        ],
        details: { running: true, instance },
      };
    },
  });

  // 2. Slash command /web
  pi.registerCommand("web", {
    description: "Manage local Pi Web UI: /web [open|start|stop|status|logs]",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      const sub = (args || "").trim().toLowerCase();

      switch (sub) {
        case "stop": {
          const result = await stopPiWeb();
          const msg = result.stopped
            ? `Stopped Pi Web (PID ${result.instance?.pid}).`
            : "Pi Web is not currently running.";
          if (ctx.hasUI) {
            ctx.ui.notify(msg, result.stopped ? "info" : "warning");
          } else {
            console.log(msg);
          }
          return;
        }

        case "status": {
          const instance = await getRunningInstance();
          if (!instance) {
            const msg = "Pi Web is stopped.\nStart it with `/web` or `/web start`.";
            if (ctx.hasUI) {
              ctx.ui.notify(msg, "info");
            } else {
              console.log(msg);
            }
            return;
          }

          const msg = `Pi Web is running:\n• URL: ${instance.url}\n• Port: ${instance.port}\n• PID: ${instance.pid}\n• Started: ${instance.startedAt}\n• Log: ${getLogFilePath()}`;
          if (ctx.hasUI) {
            ctx.ui.notify(msg, "info");
          } else {
            console.log(msg);
          }
          return;
        }

        case "logs": {
          const logPath = getLogFilePath();
          if (!fs.existsSync(logPath)) {
            const msg = "No log file found yet.";
            if (ctx.hasUI) ctx.ui.notify(msg, "warning");
            else console.log(msg);
            return;
          }

          try {
            const content = fs.readFileSync(logPath, "utf8");
            const lines = content.trim().split("\n");
            const tail = lines.slice(-25).join("\n");
            const msg = `Last 25 log lines (${logPath}):\n\n${tail}`;
            if (ctx.hasUI) {
              ctx.ui.notify(msg, "info");
            } else {
              console.log(msg);
            }
          } catch (err: any) {
            const msg = `Failed to read logs: ${err.message}`;
            if (ctx.hasUI) ctx.ui.notify(msg, "error");
            else console.error(msg);
          }
          return;
        }

        case "start": {
          try {
            const { instance, justStarted } = await ensurePiWebRunning({
              cwd: ctx.cwd,
            });
            const msg = justStarted
              ? `Pi Web started at ${instance.url} (PID ${instance.pid})`
              : `Pi Web is already running at ${instance.url} (PID ${instance.pid})`;

            if (ctx.hasUI) {
              ctx.ui.notify(msg, "info");
            } else {
              console.log(msg);
            }
          } catch (err: any) {
            const msg = `Failed to start Pi Web: ${err.message}`;
            if (ctx.hasUI) ctx.ui.notify(msg, "error");
            else console.error(msg);
          }
          return;
        }

        case "open":
        default: {
          try {
            const { instance, justStarted } = await ensurePiWebRunning({
              cwd: ctx.cwd,
            });

            // Target URL: include current working directory if available
            let targetUrl = instance.url;
            if (ctx.cwd) {
              targetUrl = `${instance.url}?cwd=${encodeURIComponent(ctx.cwd)}`;
            }

            openBrowser(targetUrl);

            const msg = justStarted
              ? `Started and opened Pi Web at ${instance.url}`
              : `Opened Pi Web at ${instance.url}`;

            if (ctx.hasUI) {
              ctx.ui.notify(msg, "info");
            } else {
              console.log(msg);
            }
          } catch (err: any) {
            const msg = `Failed to open Pi Web: ${err.message}`;
            if (ctx.hasUI) ctx.ui.notify(msg, "error");
            else console.error(msg);
          }
          return;
        }
      }
    },
  });

  // Alias /pi-web
  pi.registerCommand("pi-web", {
    description: "Alias for /web",
    handler: async (args, ctx) => {
      // Forward to /web
      const webCmd = (pi as any).commands?.get?.("web") || (pi as any).commands?.["web"];
      if (webCmd?.handler) {
        return webCmd.handler(args, ctx);
      }
    },
  });
}
