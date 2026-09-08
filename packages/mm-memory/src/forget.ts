import { isProviderAllowed, loadMemoryConfig, type MemoryConfig } from "./config.js";
import { normalizeRecallHits } from "./documents.js";
import { resolveCollection } from "./memory.js";
import { escapePrismQuery, PrismApiError, PrismClient } from "./prism-client.js";

export interface ForgetInput {
	/** Exact document ID to delete (e.g. ltm_acd2289a579644dd6107db35). Highest priority and safest. */
	id?: string;
	/** Text to search for (fallback if id is not known). If this looks like an ID (e.g. ltm_...), it is treated as an ID. */
	text?: string;
	/** Optional project to scope the search or verify the document belongs to. */
	project?: string;
	/** Scope/collection to delete from: "memories" (default) or "sessions". */
	scope?: "memories" | "sessions";
}

export interface ForgetOptions {
	cwd?: string;
	currentProvider?: string;
	config?: MemoryConfig;
	client?: PrismClient;
}

export interface ForgetResult {
	success: boolean;
	id?: string;
	text?: string;
	collection?: string;
	deleted?: boolean;
	error?: string;
}

const ID_PATTERN = /^ltm_[a-f0-9]+$/i;

export async function forgetMemory(
	input: ForgetInput,
	options?: ForgetOptions,
): Promise<ForgetResult> {
	const rawId = input.id?.trim() || "";
	const rawText = input.text?.trim() || "";

	let targetId = rawId;
	if (!targetId && rawText && (ID_PATTERN.test(rawText) || (rawText.startsWith("ltm_") && !rawText.includes(" ")))) {
		targetId = rawText;
	}

	if (!targetId && !rawText) {
		return {
			success: false,
			error: "Either 'id' or 'text' must be provided to delete a memory",
		};
	}

	const config = options?.config ?? loadMemoryConfig(options?.cwd);
	const currentProvider = options?.currentProvider;
	const access = isProviderAllowed(currentProvider, config);
	if (!access.allowed) {
		return {
			success: false,
			error: `[LTM Data Governance] ${access.reason}`,
		};
	}

	const collection = resolveCollection(config, input.scope ?? "memories");
	const client = options?.client ?? new PrismClient(config.connection);

	if (targetId) {
		let doc: any;
		try {
			doc = await client.getDocument(collection, targetId);
		} catch (err) {
			if (err instanceof PrismApiError && err.status === 404) {
				return {
					success: false,
					error: `No memory found with id: ${targetId}`,
				};
			}
			if (err instanceof Error && err.message.includes("404")) {
				return {
					success: false,
					error: `No memory found with id: ${targetId}`,
				};
			}
			return {
				success: false,
				error: `Failed to retrieve memory ${targetId}: ${err instanceof Error ? err.message : String(err)}`,
			};
		}

		const fields = doc?.fields ?? doc?.document ?? doc ?? {};
		const docProject = typeof fields.project === "string" ? fields.project : undefined;
		const docText =
			typeof fields.text === "string"
				? fields.text
				: typeof fields.content === "string"
					? fields.content
					: "";

		if (input.project && docProject && docProject !== input.project) {
			return {
				success: false,
				error: `Memory ${targetId} belongs to project '${docProject}', not '${input.project}'`,
			};
		}

		try {
			await client.deleteDocument(collection, targetId);
			return {
				success: true,
				id: targetId,
				text: docText,
				collection,
				deleted: true,
			};
		} catch (deleteError) {
			return {
				success: false,
				id: targetId,
				error: `Failed to delete memory (id: ${targetId}): ${deleteError instanceof Error ? deleteError.message : String(deleteError)}`,
			};
		}
	}

	// Fallback to text search
	const escapedQuery = escapePrismQuery(rawText);
	let searchResult: unknown;
	try {
		searchResult = await client.search(collection, {
			query: escapedQuery,
			limit: 10,
		});
	} catch (searchError) {
		return {
			success: false,
			error: `Search error while finding memory to delete: ${searchError instanceof Error ? searchError.message : String(searchError)}`,
		};
	}

	let hits = normalizeRecallHits(searchResult, 10);
	if (hits.length === 0) {
		return {
			success: false,
			error: `No memory found matching: "${rawText}"`,
		};
	}

	if (input.project) {
		hits = hits.filter((h) => h.project === input.project);
		if (hits.length === 0) {
			return {
				success: false,
				error: `No memory found matching: "${rawText}" in project "${input.project}"`,
			};
		}
	}

	const hit = hits[0];
	try {
		await client.deleteDocument(collection, hit.id);
		return {
			success: true,
			id: hit.id,
			text: hit.text,
			collection,
			deleted: true,
		};
	} catch (deleteError) {
		return {
			success: false,
			id: hit.id,
			error: `Failed to delete memory (id: ${hit.id}): ${deleteError instanceof Error ? deleteError.message : String(deleteError)}`,
		};
	}
}
