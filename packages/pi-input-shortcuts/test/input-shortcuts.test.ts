import { describe, expect, it } from "bun:test";
import { RegisterStore } from "../src/registers.ts";
import { UndoRedoBuffer } from "../src/undo-redo.ts";
import { MODULES, UNIPI_EVENTS, INPUT_SHORTCUTS_COMMANDS, emitEvent } from "../src/unipi-compat.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("RegisterStore", () => {
	it("roundtrips stash and numbered registers with persistence", () => {
		const dir = mkdtempSync(join(tmpdir(), "is-reg-"));
		try {
			const a = new RegisterStore(dir);
			a.setStash("stashed text");
			a.setRegister(3, "register 3 content");

			// New instance over the same dir must see persisted values
			const b = new RegisterStore(dir);
			expect(b.getStash()).toBe("stashed text");
			expect(b.getRegister(3)).toBe("register 3 content");
			expect(b.getRegister(0)).toBe("");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("sets a register back to empty by writing an empty string", () => {
		const dir = mkdtempSync(join(tmpdir(), "is-clear-"));
		try {
			const store = new RegisterStore(dir);
			store.setRegister(1, "one");
			store.setRegister(1, "");
			expect(store.getRegister(1)).toBe("");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("UndoRedoBuffer", () => {
	it("snapshots, undoes, and redoes text", async () => {
		const buf = new UndoRedoBuffer();
		buf.snapshot("hello");
		await new Promise((r) => setTimeout(r, 20));
		buf.snapshot("hello world");
		await new Promise((r) => setTimeout(r, 20));

		const undo1 = buf.undo("hello world");
		expect(undo1.ok).toBe(true);
		expect(undo1.text).toBe("hello");

		const redo1 = buf.redo(undo1.text);
		expect(redo1.ok).toBe(true);
		expect(redo1.text).toBe("hello world");
	});

	it("reports failure when nothing to undo", async () => {
		const buf = new UndoRedoBuffer();
		const result = buf.undo("current");
		expect(result.ok).toBe(false);
	});
});

describe("unipi-compat", () => {
	it("exposes the four upstream constants the extension needs", () => {
		expect(MODULES.INPUT_SHORTCUTS).toBe("@pi-unipi/input-shortcuts");
		expect(UNIPI_EVENTS.MODULE_READY).toBe("unipi:module:ready");
		expect(INPUT_SHORTCUTS_COMMANDS.STASH_SETTINGS).toBe("stash-settings");
	});

	it("emitEvent emits via pi.events and returns true", () => {
		const emitted: Array<{ name: string; payload: unknown }> = [];
		const fakePi = {
			events: {
				emit: (name: string, payload: unknown) => {
					emitted.push({ name, payload });
				},
			},
		};
		const ok = emitEvent(fakePi, "test:event", { a: 1 });
		expect(ok).toBe(true);
		expect(emitted).toEqual([{ name: "test:event", payload: { a: 1 } }]);
	});

	it("emitEvent swallows emitter errors and returns false", () => {
		const brokenPi = {
			events: {
				emit: () => {
					throw new Error("no emitter");
				},
			},
		};
		expect(emitEvent(brokenPi, "x", {})).toBe(false);
	});
});
