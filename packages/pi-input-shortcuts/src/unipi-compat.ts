/**
 * Minimal unipi-core replacement for vendored input-shortcuts.
 *
 * The upstream package depends on @pi-unipi/core for four things; this local
 * module provides exactly those without pulling the whole unipi suite:
 *  - MODULES.INPUT_SHORTCUTS (module name constant)
 *  - UNIPI_EVENTS.MODULE_READY (event name constant)
 *  - INPUT_SHORTCUTS_COMMANDS.STASH_SETTINGS (command name constant)
 *  - emitEvent (safe pi.events.emit wrapper)
 */

/** Module names (subset — only what this package needs). */
export const MODULES = {
	INPUT_SHORTCUTS: "@pi-unipi/input-shortcuts",
} as const;

/** Event names (subset). */
export const UNIPI_EVENTS = {
	MODULE_READY: "unipi:module:ready",
} as const;

/** Input-shortcuts command names. */
export const INPUT_SHORTCUTS_COMMANDS = {
	STASH_SETTINGS: "stash-settings",
} as const;

/** Emit a unipi-style event via pi.events (safe wrapper). Returns true if emitted. */
export function emitEvent(
	pi: { events: { emit: (name: string, payload: unknown) => void } },
	eventName: string,
	payload: unknown,
): boolean {
	try {
		pi.events.emit(eventName, payload);
		return true;
	} catch {
		return false;
	}
}
