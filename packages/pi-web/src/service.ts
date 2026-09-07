import net from "node:net";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";

export interface PiWebInstance {
  pid: number;
  port: number;
  url: string;
  startedAt: string;
  cwd?: string;
}

export function getStateDir(): string {
  const dir = path.join(os.homedir(), ".pi", "agent", "state");
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

export function getLogsDir(): string {
  const dir = path.join(os.homedir(), ".pi", "agent", "logs");
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

export function getStateFilePath(): string {
  return path.join(getStateDir(), "pi-web.json");
}

export function getLockFilePath(): string {
  return path.join(getStateDir(), "pi-web.lock");
}

export function getLogFilePath(): string {
  return path.join(getLogsDir(), "pi-web.log");
}

/**
 * Check if a TCP port is currently available on the specified host.
 */
export async function isPortAvailable(port: number, host = "127.0.0.1"): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => {
      resolve(false);
    });
    server.once("listening", () => {
      server.close(() => resolve(true));
    });
    server.listen(port, host);
  });
}

/**
 * Find the first available port in a range, or fallback to an ephemeral port.
 */
export async function findAvailablePort(
  startPort = 30141,
  maxPort = 30199,
  host = "127.0.0.1",
): Promise<number> {
  for (let p = startPort; p <= maxPort; p++) {
    if (await isPortAvailable(p, host)) {
      return p;
    }
  }

  // Fallback to random ephemeral port
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.once("listening", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      server.close(() => resolve(port));
    });
    server.listen(0, host);
  });
}

/**
 * Ping an HTTP URL with a short timeout to see if it responds.
 */
export async function pingHttp(url: string, timeoutMs = 800): Promise<boolean> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const response = await fetch(url, {
      method: "GET",
      signal: controller.signal,
      headers: { "user-agent": "pi-web-healthcheck" },
    });
    clearTimeout(timer);
    return response.status >= 200 && response.status < 500;
  } catch {
    return false;
  }
}

/**
 * Check if a process with the given PID is running.
 */
export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Get the currently running Pi Web instance if one is active.
 * Cleans up stale state files automatically.
 */
export async function getRunningInstance(): Promise<PiWebInstance | null> {
  const statePath = getStateFilePath();
  if (!fs.existsSync(statePath)) {
    return null;
  }

  let data: PiWebInstance;
  try {
    const raw = fs.readFileSync(statePath, "utf8");
    data = JSON.parse(raw) as PiWebInstance;
  } catch {
    try {
      fs.unlinkSync(statePath);
    } catch {}
    return null;
  }

  if (!data.pid || !data.port) {
    try {
      fs.unlinkSync(statePath);
    } catch {}
    return null;
  }

  if (!isPidAlive(data.pid)) {
    try {
      fs.unlinkSync(statePath);
    } catch {}
    return null;
  }

  // Process is alive; verify it's responding on HTTP
  const alive = await pingHttp(data.url, 1000);
  if (!alive) {
    // Process exists but hasn't responded yet (might be booting)
    return data;
  }

  return data;
}

/**
 * Acquire a file lock to serialize startup across concurrent Pi sessions.
 */
async function acquireLock(maxWaitMs = 15000): Promise<() => void> {
  const lockFile = getLockFilePath();
  const startTime = Date.now();

  while (Date.now() - startTime < maxWaitMs) {
    try {
      // wx flag fails if file exists
      const fd = fs.openSync(lockFile, "wx");
      fs.writeSync(fd, `${process.pid}\n${Date.now()}`);
      fs.closeSync(fd);

      return () => {
        try {
          fs.unlinkSync(lockFile);
        } catch {}
      };
    } catch (err: any) {
      if (err.code === "EEXIST") {
        // Check if lock file is stale (> 20 seconds old)
        try {
          const stats = fs.statSync(lockFile);
          if (Date.now() - stats.mtimeMs > 20000) {
            fs.unlinkSync(lockFile);
            continue;
          }
        } catch {}

        await new Promise((r) => setTimeout(r, 200));
        continue;
      }
      throw err;
    }
  }

  throw new Error(`Timeout acquiring lock for pi-web startup (${lockFile})`);
}

/**
 * Start or reuse a single Pi Web instance.
 * Guarantees only one instance runs per machine.
 */
export async function ensurePiWebRunning(options?: {
  preferredPort?: number;
  openBrowser?: boolean;
  packageDir?: string;
  cwd?: string;
}): Promise<{ instance: PiWebInstance; justStarted: boolean }> {
  // 1. Check if already running
  const existing = await getRunningInstance();
  if (existing) {
    return { instance: existing, justStarted: false };
  }

  // 2. Acquire lock to prevent race condition between multiple concurrent sessions
  const releaseLock = await acquireLock();
  try {
    // Re-check after acquiring lock in case another session just finished starting it
    const postLockCheck = await getRunningInstance();
    if (postLockCheck) {
      return { instance: postLockCheck, justStarted: false };
    }

    const pkgDir =
      options?.packageDir ||
      path.resolve(__dirname, "..");

    const nextDir = path.join(pkgDir, ".next");
    if (!fs.existsSync(nextDir)) {
      throw new Error(
        `Pi Web build artifacts not found in ${pkgDir}/.next. Run 'pnpm run build' inside ${pkgDir} first.`,
      );
    }

    // Resolve next binary directly
    let nextBin: string;
    try {
      nextBin = require.resolve("next/dist/bin/next", { paths: [pkgDir] });
    } catch {
      nextBin = path.join(pkgDir, "node_modules", "next", "dist", "bin", "next");
    }

    // 3. Find an available port
    const port = await findAvailablePort(options?.preferredPort ?? 30141, 30199, "127.0.0.1");
    const url = `http://127.0.0.1:${port}`;

    // 4. Open log file
    const logPath = getLogFilePath();
    const logFd = fs.openSync(logPath, "a");

    // 5. Spawn background detached process
    const child = spawn(process.execPath, [nextBin, "start", "-p", String(port), "-H", "127.0.0.1"], {
      cwd: pkgDir,
      stdio: ["ignore", logFd, logFd],
      detached: true,
      env: {
        ...process.env,
        PI_WEB_HOSTNAME: "127.0.0.1",
        PORT: String(port),
      },
    });

    if (!child.pid) {
      throw new Error("Failed to spawn pi-web background process.");
    }

    child.unref();

    const instance: PiWebInstance = {
      pid: child.pid,
      port,
      url,
      startedAt: new Date().toISOString(),
      cwd: options?.cwd,
    };

    // Write state file immediately
    fs.writeFileSync(getStateFilePath(), JSON.stringify(instance, null, 2), "utf8");

    // 6. Wait for HTTP readiness (up to 15s)
    let ready = false;
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 500));
      if (!isPidAlive(child.pid)) {
        throw new Error(
          `pi-web process (PID ${child.pid}) exited prematurely. Check logs at: ${logPath}`,
        );
      }
      if (await pingHttp(url, 800)) {
        ready = true;
        break;
      }
    }

    if (!ready) {
      console.warn(`[pi-web] Process started (PID ${child.pid}), but HTTP readiness check timed out. Continuing.`);
    }

    return { instance, justStarted: true };
  } finally {
    releaseLock();
  }
}

/**
 * Stop the running Pi Web instance if one exists.
 */
export async function stopPiWeb(): Promise<{ stopped: boolean; instance?: PiWebInstance }> {
  const instance = await getRunningInstance();
  if (!instance) {
    return { stopped: false };
  }

  try {
    process.kill(instance.pid, "SIGTERM");
  } catch {}

  const statePath = getStateFilePath();
  try {
    fs.unlinkSync(statePath);
  } catch {}

  return { stopped: true, instance };
}

/**
 * Open the Pi Web UI in the default browser.
 */
export function openBrowser(url: string): void {
  const isMac = process.platform === "darwin";
  const isWindows = process.platform === "win32";

  let cmd: string;
  let args: string[];

  if (isMac) {
    cmd = "open";
    args = [url];
  } else if (isWindows) {
    cmd = process.env.ComSpec || "cmd.exe";
    args = ["/c", "start", "", url];
  } else {
    cmd = "xdg-open";
    args = [url];
  }

  const child = spawn(cmd, args, { stdio: "ignore", detached: true });
  child.unref();
}
