import { describe, it, expect } from "bun:test";
import { forgetMemory } from "../src/forget.ts";
import { PrismApiError } from "../src/prism-client.ts";

describe("forgetMemory", () => {
	it("deletes a document directly by id when id is provided", async () => {
		const deletedIds: string[] = [];
		const mockClient: any = {
			async getDocument(collection: string, id: string) {
				if (id === "ltm_1234567890ab") {
					return {
						id: "ltm_1234567890ab",
						fields: {
							text: "Target memory content",
							project: "rproxy.it",
							kind: "insight",
						},
					};
				}
				throw new PrismApiError(404, "Not found", `/collections/${collection}/documents/${id}`);
			},
			async deleteDocument(collection: string, id: string) {
				deletedIds.push(id);
				return { ok: true };
			},
			async search() {
				throw new Error("search should not be called when id is provided");
			},
		};

		const result = await forgetMemory(
			{ id: "ltm_1234567890ab" },
			{ client: mockClient, cwd: "/tmp/rproxy.it" },
		);

		expect(result.success).toBe(true);
		expect(result.id).toBe("ltm_1234567890ab");
		expect(result.text).toBe("Target memory content");
		expect(deletedIds).toEqual(["ltm_1234567890ab"]);
	});

	it("returns an error if document id is not found (404)", async () => {
		const mockClient: any = {
			async getDocument(collection: string, id: string) {
				throw new PrismApiError(404, "Not found", `/collections/${collection}/documents/${id}`);
			},
			async deleteDocument() {
				throw new Error("deleteDocument should not be called");
			},
		};

		const result = await forgetMemory(
			{ id: "ltm_nonexistent" },
			{ client: mockClient, cwd: "/tmp/rproxy.it" },
		);

		expect(result.success).toBe(false);
		expect(result.error).toContain("No memory found with id: ltm_nonexistent");
	});

	it("auto-detects an ltm_ document id passed in the text parameter", async () => {
		const deletedIds: string[] = [];
		const mockClient: any = {
			async getDocument(collection: string, id: string) {
				if (id === "ltm_acd2289a579644dd6107db35") {
					return {
						id: "ltm_acd2289a579644dd6107db35",
						fields: {
							text: "rproxy duplicate memory",
							project: "rproxy.it",
						},
					};
				}
				throw new PrismApiError(404, "Not found", `/collections/${collection}/documents/${id}`);
			},
			async deleteDocument(collection: string, id: string) {
				deletedIds.push(id);
				return { ok: true };
			},
			async search() {
				throw new Error("search should not be called for auto-detected document IDs");
			},
		};

		// Caller accidentally or intentionally passed the ID in the 'text' field
		const result = await forgetMemory(
			{ text: "ltm_acd2289a579644dd6107db35" },
			{ client: mockClient, cwd: "/tmp/rproxy.it" },
		);

		expect(result.success).toBe(true);
		expect(result.id).toBe("ltm_acd2289a579644dd6107db35");
		expect(result.text).toBe("rproxy duplicate memory");
		expect(deletedIds).toEqual(["ltm_acd2289a579644dd6107db35"]);
	});

	it("guards against project mismatch when project is specified", async () => {
		const mockClient: any = {
			async getDocument() {
				return {
					id: "ltm_harness_phase0",
					fields: {
						text: "Phase 0 implementation underway. Phoenix umbrella...",
						project: "harness",
					},
				};
			},
			async deleteDocument() {
				throw new Error("deleteDocument must not be called on project mismatch");
			},
		};

		const result = await forgetMemory(
			{ id: "ltm_harness_phase0", project: "rproxy.it" },
			{ client: mockClient, cwd: "/tmp/rproxy.it" },
		);

		expect(result.success).toBe(false);
		expect(result.error).toContain("belongs to project 'harness', not 'rproxy.it'");
	});

	it("filters search results by project when deleting by text", async () => {
		const deletedIds: string[] = [];
		const mockClient: any = {
			async search() {
				return {
					results: [
						{
							id: "ltm_unrelated_harness",
							score: 0.95,
							fields: {
								id: "ltm_unrelated_harness",
								text: "Phase 0 implementation underway. Phoenix umbrella set up at repo root...",
								project: "harness",
							},
						},
						{
							id: "ltm_intended_rproxy",
							score: 0.88,
							fields: {
								id: "ltm_intended_rproxy",
								text: "Phoenix prod deploy runbook: systemd rproxy-v2 reads...",
								project: "rproxy.it",
							},
						},
					],
				};
			},
			async deleteDocument(collection: string, id: string) {
				deletedIds.push(id);
				return { ok: true };
			},
		};

		const result = await forgetMemory(
			{ text: "Phoenix deploy", project: "rproxy.it" },
			{ client: mockClient, cwd: "/tmp/rproxy.it" },
		);

		expect(result.success).toBe(true);
		expect(result.id).toBe("ltm_intended_rproxy");
		expect(deletedIds).toEqual(["ltm_intended_rproxy"]);
		expect(deletedIds).not.toContain("ltm_unrelated_harness");
	});

	it("fails if neither id nor text is provided", async () => {
		const result = await forgetMemory({}, { cwd: "/tmp/rproxy.it" });
		expect(result.success).toBe(false);
		expect(result.error).toContain("Either 'id' or 'text' must be provided");
	});

	it("respects data governance allowedProviders rules", async () => {
		const config: any = {
			connection: { baseUrl: "http://127.0.0.1:3080", timeoutMs: 5000 },
			memoriesCollection: "ltm-memories",
			sessionsCollection: "ltm-sessions",
			allowedProviders: ["ollama", "vllm"],
		};

		const result = await forgetMemory(
			{ id: "ltm_1234567890ab" },
			{ config, currentProvider: "anthropic" },
		);

		expect(result.success).toBe(false);
		expect(result.error).toContain("[LTM Data Governance]");
	});

	it("deletes from sessions collection when scope is 'sessions'", async () => {
		let targetedCollection = "";
		const mockClient: any = {
			async getDocument(collection: string, _id: string) {
				targetedCollection = collection;
				return { id: "ltm_session_1", fields: { text: "Session note" } };
			},
			async deleteDocument(collection: string, _id: string) {
				targetedCollection = collection;
				return { ok: true };
			},
		};

		const result = await forgetMemory(
			{ id: "ltm_session_1", scope: "sessions" },
			{ client: mockClient, cwd: "/tmp/rproxy.it" },
		);

		expect(result.success).toBe(true);
		expect(targetedCollection).toBe("ltm-sessions");
	});
});
