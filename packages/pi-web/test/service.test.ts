import { describe, it, expect } from "bun:test";
import net from "node:net";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {
  isPortAvailable,
  findAvailablePort,
  getRunningInstance,
  getStateFilePath,
  isPidAlive,
} from "../src/service";

describe("pi-web service", () => {
  it("detects available ports", async () => {
    // Port 0 will pick an ephemeral port, so finding an available port should work
    const port = await findAvailablePort(39120, 39150);
    expect(port).toBeGreaterThanOrEqual(39120);
    expect(await isPortAvailable(port)).toBe(true);
  });

  it("skips occupied ports when searching for an available port", async () => {
    const testPort = 39160;
    // Occupy testPort
    const server = net.createServer();
    await new Promise<void>((resolve) => {
      server.listen(testPort, "127.0.0.1", () => resolve());
    });

    try {
      expect(await isPortAvailable(testPort)).toBe(false);

      // findAvailablePort starting at testPort should skip it and choose testPort + 1
      const chosen = await findAvailablePort(testPort, testPort + 10);
      expect(chosen).toBeGreaterThan(testPort);
      expect(await isPortAvailable(chosen)).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("identifies living vs non-existent PIDs", () => {
    expect(isPidAlive(process.pid)).toBe(true);
    expect(isPidAlive(999999999)).toBe(false);
  });

  it("cleans up stale state files where PID no longer exists", async () => {
    const stateFile = getStateFilePath();
    const fakeState = {
      pid: 999999999,
      port: 30141,
      url: "http://127.0.0.1:30141",
      startedAt: new Date().toISOString(),
    };

    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify(fakeState), "utf8");

    const instance = await getRunningInstance();
    expect(instance).toBeNull();
    // Stale file should have been unlinked
    expect(fs.existsSync(stateFile)).toBe(false);
  });
});
