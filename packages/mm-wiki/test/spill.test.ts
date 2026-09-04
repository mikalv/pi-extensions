import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { WikiStore } from "../src/store.ts";

const LIMIT = 4096;

function page(sections: number, sectionBytes: number): string {
	const filler = "x".repeat(sectionBytes);
	const body = Array.from({ length: sections }, (_, index) => `## section ${index}\n\n${filler}\n`).join("\n");
	return `---\nname: spill\ndescription: spill test page\nsources: [pi]\n---\n\n${body}`;
}

async function newStore(): Promise<WikiStore> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "wiki-spill-"));
	const store = new WikiStore(root, LIMIT);
	await store.initialize();
	return store;
}

test("an append that would overflow archives the earliest sections instead of failing", async () => {
	const store = await newStore();
	const archived: Array<{ path: string; sections: number; text: string }> = [];
	store.archiver = async (input) => {
		archived.push(input);
	};

	const created = await store.write("/topics/spill.md", page(6, 400), "new");
	expect(created.ok).toBe(true);

	const addition = `## section 6\n\n${"y".repeat(2000)}\n`;
	const extended = await store.append("/topics/spill.md", addition, created.ok ? created.version : "");
	expect(extended.ok).toBe(true);
	expect(extended.ok && extended.size).toBeLessThanOrEqual(LIMIT);

	expect(archived).toHaveLength(1);
	expect(archived[0].path).toBe("/topics/spill.md");
	expect(archived[0].text).toContain("## section 0");

	const after = await store.read("/topics/spill.md");
	expect(after?.content).toContain("> Archived to long-term memory:");
	expect(after?.content).toContain("## section 6");
	expect(after?.content).not.toContain("## section 0");
});

test("a second overflow accumulates the archived count in one marker", async () => {
	const store = await newStore();
	let calls = 0;
	store.archiver = async () => {
		calls += 1;
	};

	const created = await store.write("/topics/spill.md", page(6, 400), "new");
	expect(created.ok).toBe(true);

	let version = created.ok ? created.version : "";
	for (const tag of ["a", "b"]) {
		const result = await store.append("/topics/spill.md", `## extra ${tag}\n\n${"z".repeat(2000)}\n`, version);
		expect(result.ok).toBe(true);
		version = result.ok ? result.version : "";
	}

	expect(calls).toBe(2);
	const after = await store.read("/topics/spill.md");
	const markers = (after?.content ?? "").split("\n").filter((line) => line.startsWith("> Archived to long-term memory:"));
	expect(markers).toHaveLength(1);
});

test("without an archiver an oversized write is still rejected", async () => {
	const store = await newStore();
	await expect(store.write("/topics/spill.md", page(20, 400), "new")).rejects.toThrow(/maximum is 4096 bytes/);
});

test("spills bullet-list pages without headings when oversized", async () => {
	const store = await newStore();
	const archived: Array<{ path: string; sections: number; text: string }> = [];
	store.archiver = async (input) => {
		archived.push(input);
	};

	// Create a bullet-list page (e.g. observational memory area page)
	const bullets = Array.from({ length: 30 }, (_, index) => `- [stated] bullet item ${index}: ${"x".repeat(100)}`).join("\n");
	const initialPage = `---\nname: bullet-area\ndescription: bullet area test page\nsources: [pi, om]\n---\n\n${bullets}`;

	const created = await store.write("/areas/bullet-area.md", initialPage, "new");
	expect(created.ok).toBe(true);

	// Append more bullets that push it over the 4096 byte limit
	const addition = Array.from({ length: 20 }, (_, index) => `- [stated] extra bullet ${index}: ${"y".repeat(100)}`).join("\n");
	const extended = await store.append("/areas/bullet-area.md", addition, created.ok ? created.version : "");
	expect(extended.ok).toBe(true);
	expect(extended.ok && extended.size).toBeLessThanOrEqual(LIMIT);

	expect(archived).toHaveLength(1);
	expect(archived[0].path).toBe("/areas/bullet-area.md");
	expect(archived[0].text).toContain("bullet item 0");

	const after = await store.read("/areas/bullet-area.md");
	expect(after?.content).toContain("> Archived to long-term memory:");
	expect(after?.content).toContain("extra bullet");
	expect(after?.content).not.toContain("bullet item 0");
});
