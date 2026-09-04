import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

const PERMISSION_EXTENSION_ID = "pi-permission-system";

export type BashAction = "allow" | "ask" | "deny";

/** A deny may carry a reason, which pi-permission-system shows in the refusal. */
export type BashRule = BashAction | { action: BashAction; reason?: string };

export interface PermissionBundle {
  id: string;
  label: string;
  description: string;
  bash: Record<string, BashRule>;
}

/**
 * Curated command groups, so a project policy can be assembled without hand-writing patterns.
 *
 * A pattern ending in " *" also matches the bare command, so `git log *` covers plain `git log`.
 */
export const PERMISSION_BUNDLES: readonly PermissionBundle[] = [
  {
    id: "read-only",
    label: "Safe read-only commands",
    description: "Inspection that cannot change the working tree.",
    bash: {
      "git status": "allow",
      "git diff *": "allow",
      "git log *": "allow",
      "git show *": "allow",
      "git branch": "allow",
      "rg *": "allow",
      "ls *": "allow",
      "wc *": "allow",
      "head *": "allow",
      "tail *": "allow",
      pwd: "allow",
    },
  },
  {
    id: "build-test",
    label: "Build and test",
    description: "Runs project code, so less innocent than the readers.",
    bash: {
      "bun test *": "allow",
      "bun run *": "allow",
      "bun install": "allow",
      "tsc *": "allow",
    },
  },
  {
    id: "npm",
    label: "npm in this repo",
    description: "For repos that are npm-based despite a global pnpm-only rule.",
    bash: {
      "npm install *": "allow",
      "npm ci": "allow",
      "npm run *": "allow",
      "npm test *": "allow",
    },
  },
  {
    id: "guardrails",
    label: "Guardrails",
    description: "Denies and prompts that outrank every allow above.",
    bash: {
      "rm -rf *": "deny",
      "git push *": "ask",
      "git reset --hard *": "ask",
    },
  },
];

export function getProjectPermissionConfigPath(cwd: string): string {
  return join(cwd, ".pi", "extensions", PERMISSION_EXTENSION_ID, "config.json");
}

export function getBundle(id: string): PermissionBundle | undefined {
  return PERMISSION_BUNDLES.find((bundle) => bundle.id === id);
}

function actionOf(rule: BashRule): BashAction {
  return typeof rule === "string" ? rule : rule.action;
}

/**
 * Serializes a pattern map so the later-wins matcher yields the intended outcome: the catch-all
 * first, then prompts, then approvals, then denies — a deny therefore beats any broader allow.
 */
export function orderBashRules(rules: Record<string, BashRule>): Record<string, BashRule> {
  const rank: Record<BashAction, number> = { ask: 1, allow: 2, deny: 3 };
  const entries = Object.entries(rules).sort(([patternA, ruleA], [patternB, ruleB]) => {
    if (patternA === "*") return -1;
    if (patternB === "*") return 1;
    return rank[actionOf(ruleA)] - rank[actionOf(ruleB)];
  });
  return Object.fromEntries(entries);
}

export async function readProjectPermissionConfig(cwd: string): Promise<Record<string, unknown>> {
  try {
    const raw = await readFile(getProjectPermissionConfigPath(cwd), "utf-8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    // No project policy yet, or one that cannot be parsed; treat it as empty and rewrite.
    return {};
  }
}

export interface ApplyBundlesResult {
  path: string;
  bash: Record<string, BashRule>;
  applied: string[];
}

/**
 * Merges the named bundles into the project's permission policy and writes it atomically.
 *
 * Existing rules are kept, and a bundle wins on a pattern collision. The catch-all is left
 * untouched, so this only pre-approves commands and never widens the default.
 */
export async function applyPermissionBundles(
  cwd: string,
  bundleIds: string[],
): Promise<ApplyBundlesResult> {
  const bundles = bundleIds.map((id) => {
    const bundle = getBundle(id);
    if (!bundle) {
      throw new Error(
        `Unknown permission bundle '${id}'. Available: ${PERMISSION_BUNDLES.map((b) => b.id).join(", ")}`,
      );
    }
    return bundle;
  });

  const config = await readProjectPermissionConfig(cwd);
  const permission = (
    config.permission && typeof config.permission === "object" ? config.permission : {}
  ) as Record<string, unknown>;
  const existingBash = (
    permission.bash && typeof permission.bash === "object" ? permission.bash : {}
  ) as Record<string, BashRule>;

  const merged: Record<string, BashRule> = { ...existingBash };
  for (const bundle of bundles) {
    Object.assign(merged, bundle.bash);
  }
  const bash = orderBashRules(merged);

  const next = { ...config, permission: { ...permission, bash } };
  const path = getProjectPermissionConfigPath(cwd);
  const dir = dirname(path);
  await mkdir(dir, { recursive: true });

  const temp = join(dir, `.config.json.tmp.${randomUUID()}`);
  try {
    await writeFile(temp, `${JSON.stringify(next, null, 2)}\n`, "utf-8");
    await rename(temp, path);
  } catch (err) {
    await rm(temp, { force: true }).catch(() => {});
    throw err;
  }

  return { path, bash, applied: bundles.map((bundle) => bundle.id) };
}
