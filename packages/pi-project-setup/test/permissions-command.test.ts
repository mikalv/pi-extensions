import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handlePermissionsCommand } from "../src/index.js";

function ctx() {
  const notices: Array<{ message: string; level: string }> = [];
  return {
    notices,
    ui: { notify: (message: string, level: string) => notices.push({ message, level }) },
    hasUI: true,
  };
}

describe("handlePermissionsCommand", () => {
  test("lists the bundles and names the file it would write", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "perm-cmd-"));
    const c = ctx();
    const output = await handlePermissionsCommand("--list", c, { cwd });

    expect(output).toContain("read-only");
    expect(output).toContain("guardrails");
    expect(output).toContain(join(cwd, ".pi", "extensions", "pi-permission-system", "config.json"));
    expect(c.notices[0]?.message).toContain("apply with");
  });

  test("no argument shows the same listing", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "perm-cmd-"));
    const output = await handlePermissionsCommand("", ctx(), { cwd });
    expect(output).toContain("Permission bundles");
  });

  test("applying bundles writes the policy and reports each rule", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "perm-cmd-"));
    const c = ctx();
    const output = await handlePermissionsCommand("--apply read-only,guardrails", c, { cwd });

    expect(output).toContain("Wrote ");
    expect(output).toContain("rg * → allow");
    expect(output).toContain("rm -rf * → deny");
    expect(c.notices[0]?.level).toBe("info");

    const written = JSON.parse(
      await readFile(join(cwd, ".pi", "extensions", "pi-permission-system", "config.json"), "utf-8"),
    );
    expect(written.permission.bash["git status"]).toBe("allow");
  });

  test("an unknown bundle is reported as an error rather than written", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "perm-cmd-"));
    const c = ctx();
    const output = await handlePermissionsCommand("--apply nope", c, { cwd });

    expect(output).toContain("Unknown permission bundle");
    expect(c.notices[0]?.level).toBe("error");
  });

  test("an unrecognised argument explains the two accepted forms", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "perm-cmd-"));
    const output = await handlePermissionsCommand("--wat", ctx(), { cwd });
    expect(output).toContain("--list or --apply");
  });
});
