import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  PERMISSION_BUNDLES,
  applyPermissionBundles,
  getBundle,
  getProjectPermissionConfigPath,
  orderBashRules,
  readProjectPermissionConfig,
} from "../src/permissions.js";

async function project(): Promise<string> {
  return await mkdtemp(join(tmpdir(), "perm-setup-"));
}

describe("orderBashRules", () => {
  test("puts the catch-all first and denies last so a deny beats a broader allow", () => {
    const ordered = orderBashRules({
      "rm -rf *": "deny",
      "rg *": "allow",
      "*": "ask",
      "git push *": "ask",
    });
    expect(Object.keys(ordered)).toEqual(["*", "git push *", "rg *", "rm -rf *"]);
  });

  test("a deny written as an object is still sorted last", () => {
    const ordered = orderBashRules({
      "npm *": { action: "deny", reason: "Use pnpm instead" },
      "npm test *": "allow",
    });
    expect(Object.keys(ordered)).toEqual(["npm test *", "npm *"]);
  });
});

describe("bundles", () => {
  test("every bundle rule is a recognised action", () => {
    for (const bundle of PERMISSION_BUNDLES) {
      for (const rule of Object.values(bundle.bash)) {
        const action = typeof rule === "string" ? rule : rule.action;
        expect(["allow", "ask", "deny"]).toContain(action);
      }
    }
  });

  test("an unknown id is rejected with the available ids", async () => {
    const cwd = await project();
    await expect(applyPermissionBundles(cwd, ["nope"])).rejects.toThrow(/Unknown permission bundle/);
  });
});

describe("applyPermissionBundles", () => {
  test("writes the project-scoped policy where pi-permission-system reads it", async () => {
    const cwd = await project();
    const result = await applyPermissionBundles(cwd, ["read-only"]);

    expect(result.path).toBe(join(cwd, ".pi", "extensions", "pi-permission-system", "config.json"));
    const written = JSON.parse(await readFile(result.path, "utf-8"));
    expect(written.permission.bash["git status"]).toBe("allow");
    expect(written.permission.bash["rg *"]).toBe("allow");
  });

  test("leaves the catch-all alone so the default is never widened", async () => {
    const cwd = await project();
    const result = await applyPermissionBundles(cwd, ["read-only"]);
    expect(result.bash["*"]).toBeUndefined();
  });

  test("keeps rules already in the project policy and lets a bundle win a collision", async () => {
    const cwd = await project();
    const path = getProjectPermissionConfigPath(cwd);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(
      path,
      JSON.stringify({
        permission: { bash: { "*": "ask", "curl *": "deny", "rg *": "ask" } },
      }),
    );

    const result = await applyPermissionBundles(cwd, ["read-only"]);
    expect(result.bash["curl *"]).toBe("deny");
    expect(result.bash["rg *"]).toBe("allow");
    expect(Object.keys(result.bash)[0]).toBe("*");
    expect(Object.keys(result.bash).at(-1)).toBe("curl *");
  });

  test("applying several bundles merges them and preserves unrelated config keys", async () => {
    const cwd = await project();
    const path = getProjectPermissionConfigPath(cwd);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify({ debugLog: true, permission: { "*": "ask" } }));

    const result = await applyPermissionBundles(cwd, ["read-only", "npm", "guardrails"]);
    expect(result.applied).toEqual(["read-only", "npm", "guardrails"]);
    expect(result.bash["npm install *"]).toBe("allow");
    expect(result.bash["rm -rf *"]).toBe("deny");

    const written = JSON.parse(await readFile(result.path, "utf-8"));
    expect(written.debugLog).toBe(true);
    expect(written.permission["*"]).toBe("ask");
  });

  test("a second run is additive rather than replacing the policy", async () => {
    const cwd = await project();
    await applyPermissionBundles(cwd, ["read-only"]);
    const second = await applyPermissionBundles(cwd, ["build-test"]);

    expect(second.bash["git status"]).toBe("allow");
    expect(second.bash["bun test *"]).toBe("allow");
  });

  test("an unreadable policy is treated as empty instead of throwing", async () => {
    const cwd = await project();
    const path = getProjectPermissionConfigPath(cwd);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, "{ not json");

    expect(await readProjectPermissionConfig(cwd)).toEqual({});
    const result = await applyPermissionBundles(cwd, ["read-only"]);
    expect(result.bash["rg *"]).toBe("allow");
  });

  test("getBundle resolves a known id and rejects nothing else silently", () => {
    expect(getBundle("read-only")?.label).toBe("Safe read-only commands");
    expect(getBundle("missing")).toBeUndefined();
  });
});
