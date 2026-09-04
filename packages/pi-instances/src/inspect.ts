import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import path from "node:path";

const execFileAsync = promisify(execFile);

export interface PiInstance {
  pid: number;
  tty: string;
  elapsed: string;
  cwd: string;
  isCurrent: boolean;
  args: string;
}

export interface RawProcessInfo {
  pid: number;
  tty: string;
  elapsed: string;
  ucomm: string;
  comm: string;
  args: string;
}

/**
 * Parses output from `ps -A -o pid=,tty=,etime=,ucomm=,comm=,args=`
 */
export function parsePsOutput(stdout: string): RawProcessInfo[] {
  const lines = stdout.split("\n");
  const results: RawProcessInfo[] = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    // Fields: pid, tty, etime, ucomm, comm, args...
    const parts = line.split(/\s+/);
    if (parts.length < 5) continue;

    const pid = Number.parseInt(parts[0], 10);
    if (Number.isNaN(pid)) continue;

    const tty = parts[1];
    const elapsed = parts[2];
    const ucomm = parts[3];
    const comm = parts[4];
    const args = parts.slice(5).join(" ");

    results.push({ pid, tty, elapsed, ucomm, comm, args });
  }

  return results;
}

/**
 * Determines if a process record represents a Pi instance.
 */
export function isPiProcess(proc: RawProcessInfo): boolean {
  // If comm or ucomm is literally "pi"
  if (proc.comm === "pi" || proc.ucomm === "pi") {
    return true;
  }

  // If command arguments start with "pi " or are exactly "pi"
  if (proc.args === "pi" || proc.args.startsWith("pi ") || proc.args.startsWith("pi\t")) {
    return true;
  }

  // If arguments invoke a pi binary (e.g. /opt/homebrew/bin/pi or .bin/pi)
  // but ignore grep/rg/lsof/test processes inspecting pi
  const lowerArgs = proc.args.toLowerCase();
  if (lowerArgs.includes("grep") || lowerArgs.includes("lsof") || lowerArgs.includes("awk")) {
    return false;
  }

  if (/\b(?:bin\/pi|node\s+.*?\/pi|bun\s+.*?\/pi)\b/.test(proc.args)) {
    return true;
  }

  return false;
}

/**
 * Parses macOS `lsof -a -p <pids> -d cwd -Fn` output.
 */
export function parseLsofCwdOutput(stdout: string): Map<number, string> {
  const map = new Map<number, string>();
  let currentPid: number | null = null;

  for (const line of stdout.split("\n")) {
    if (line.startsWith("p")) {
      const parsed = Number.parseInt(line.slice(1), 10);
      currentPid = Number.isNaN(parsed) ? null : parsed;
    } else if (line.startsWith("n") && currentPid !== null) {
      map.set(currentPid, line.slice(1));
    }
  }

  return map;
}

/**
 * Resolves CWDs for a list of PIDs across macOS and Linux.
 */
export async function resolveCwds(pids: number[]): Promise<Map<number, string>> {
  const map = new Map<number, string>();
  if (pids.length === 0) return map;

  if (process.platform === "linux") {
    for (const pid of pids) {
      try {
        const link = fs.readlinkSync(`/proc/${pid}/cwd`);
        map.set(pid, link);
      } catch {
        map.set(pid, "(ukjent)");
      }
    }
    return map;
  }

  // macOS / BSD via lsof
  try {
    const pidArg = pids.join(",");
    const { stdout } = await execFileAsync("lsof", ["-a", "-p", pidArg, "-d", "cwd", "-Fn"]);
    return parseLsofCwdOutput(stdout);
  } catch {
    // Fallback: try individual lsof if batch fails
    for (const pid of pids) {
      try {
        const { stdout } = await execFileAsync("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"]);
        const singleMap = parseLsofCwdOutput(stdout);
        const resolved = singleMap.get(pid);
        if (resolved) map.set(pid, resolved);
      } catch {
        // Process might have terminated
      }
    }
  }

  return map;
}

/**
 * Lists all running Pi instances on the host.
 */
export async function listPiInstances(currentPid = process.pid): Promise<PiInstance[]> {
  try {
    const { stdout: psStdout } = await execFileAsync("ps", [
      "-A",
      "-o",
      "pid=,tty=,etime=,ucomm=,comm=,args=",
    ]);

    const procs = parsePsOutput(psStdout);
    const piProcs = procs.filter(isPiProcess);

    if (piProcs.length === 0) {
      return [];
    }

    const pids = piProcs.map((p) => p.pid);
    const cwdMap = await resolveCwds(pids);

    return piProcs
      .map((proc) => {
        const isCurrent = proc.pid === currentPid || proc.pid === process.ppid;
        return {
          pid: proc.pid,
          tty: proc.tty,
          elapsed: proc.elapsed,
          cwd: cwdMap.get(proc.pid) || "(ukjent)",
          isCurrent,
          args: proc.args || proc.comm,
        };
      })
      .sort((a, b) => a.pid - b.pid);
  } catch (error) {
    console.error("Failed to inspect running Pi instances:", error);
    return [];
  }
}

/**
 * Formats Pi instances into a terminal-friendly table.
 */
export function formatInstancesTable(instances: PiInstance[]): string {
  if (instances.length === 0) {
    return "Ingen aktive Pi-instanser funnet.";
  }

  const lines: string[] = [];
  lines.push("PID     TTY       ELAPSED      CWD");
  lines.push("─".repeat(70));

  for (const inst of instances) {
    const marker = inst.isCurrent ? " * (denne)" : "";
    const pidStr = String(inst.pid).padEnd(7);
    const ttyStr = inst.tty.padEnd(9);
    const timeStr = inst.elapsed.padEnd(12);
    lines.push(`${pidStr} ${ttyStr} ${timeStr} ${inst.cwd}${marker}`);
  }

  return lines.join("\n");
}
