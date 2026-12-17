import { HStack, matchesKey } from "@earendil-works/pi-tui";
import type { Component, OverlayOptions, TUI } from "@earendil-works/pi-tui";

const ENABLE_MOUSE = "\u001b[?1002h\u001b[?1006h";
const DISABLE_MOUSE = "\u001b[?1006l\u001b[?1002l";
const SGR_MOUSE = /^\u001b\[<(\d+);(\d+);(\d+)([Mm])$/;

export interface SgrMouseEvent {
	button: number;
	x: number;
	y: number;
	release: boolean;
	motion: boolean;
}

export function parseSgrMouseEvent(data: string): SgrMouseEvent | undefined {
	const match = data.match(SGR_MOUSE);
	if (!match) return undefined;
	const button = Number(match[1]);
	const x = Number(match[2]);
	const y = Number(match[3]);
	if (![button, x, y].every(Number.isFinite) || x < 1 || y < 1) return undefined;
	return { button, x, y, release: match[4] === "m", motion: (button & 32) !== 0 };
}

export const DEFAULT_SIDEBAR_WIDTH = 44;
export const MIN_SIDEBAR_WIDTH = 28;
export const MAX_SIDEBAR_WIDTH = 72;
export const MIN_MAIN_WIDTH = 64;

type RenderFunction = TUI["render"];

/**
 * A fullscreen TUI that renders through the viewport layout engine
 * (`setLayoutRoot` + per-frame layout) instead of `TUI.render(width)`.
 */
type ViewportLayoutTui = TUI & {
	setLayoutRoot(component: Component | undefined): void;
};

const asViewportLayoutTui = (candidate: TUI | undefined): ViewportLayoutTui | undefined => {
	if (!candidate) return undefined;
	const maybe = candidate as TUI & { mode?: unknown; setLayoutRoot?: unknown };
	if (maybe.mode !== "fullscreen" || typeof maybe.setLayoutRoot !== "function") return undefined;
	return candidate as ViewportLayoutTui;
};

/** Read the layout root pi mounted on a fullscreen TUI (public at runtime, private in types). */
const readLayoutRoot = (tui: ViewportLayoutTui): Component | undefined => {
	const root = (tui as TUI & { layoutRoot?: unknown }).layoutRoot;
	return typeof (root as Component | undefined)?.render === "function" ? (root as Component) : undefined;
};

/**
 * Spacer whose measured width reserves the docked sidebar's columns inside a fullscreen
 * layout root. The viewport layout engine re-measures this component every frame, so
 * terminal resizes, drag resizes, and show/hide all apply on the next render.
 */
const createReservedColumns = (getReservedWidth: () => number): Component => ({
	render: () => {
		const columns = Math.max(0, Math.trunc(getReservedWidth()));
		return columns > 0 ? [" ".repeat(columns)] : [];
	},
	invalidate: () => undefined,
});

export interface SplitPaneControllerOptions {
	defaultSidebarWidth?: number;
	minSidebarWidth?: number;
	maxSidebarWidth?: number;
	minMainWidth?: number;
	onError?(error: unknown): void;
	subscribeInput?(handler: (data: string) => { consume?: boolean; data?: string } | undefined): () => void;
	onResizeChange?(resizing: boolean): void;
	onWarning?(message: string): void;
}

export interface SplitPaneController {
	attach(tui: TUI): void;
	show(): void;
	hide(): void;
	setSidebarWidth(width: number): void;
	getSidebarWidth(): number;
	isEnabled(): boolean;
	isVisibleAtWidth(terminalWidth: number): boolean;
	beginResize(): boolean;
	finishResize(): void;
	cancelResize(): void;
	isResizing(): boolean;
	overlayOptions(): OverlayOptions;
	requestRender(): void;
	dispose(): void;
}

export function createSplitPaneController(options: SplitPaneControllerOptions = {}): SplitPaneController {
	const minimumSidebar = Math.max(
		1,
		finiteInteger(options.minSidebarWidth ?? MIN_SIDEBAR_WIDTH, MIN_SIDEBAR_WIDTH),
	);
	const maximumSidebar = Math.max(
		minimumSidebar,
		finiteInteger(options.maxSidebarWidth ?? MAX_SIDEBAR_WIDTH, MAX_SIDEBAR_WIDTH),
	);
	const minimumMain = Math.max(1, finiteInteger(options.minMainWidth ?? MIN_MAIN_WIDTH, MIN_MAIN_WIDTH));
	let sidebarWidth = clamp(
		finiteInteger(options.defaultSidebarWidth ?? DEFAULT_SIDEBAR_WIDTH, DEFAULT_SIDEBAR_WIDTH),
		minimumSidebar,
		maximumSidebar,
	);
	let tui: TUI | undefined;
	let originalRender: RenderFunction | undefined;
	let wrappedRender: RenderFunction | undefined;
	let viewportTui: ViewportLayoutTui | undefined;
	let reservedRoot: Component | undefined;
	let reservedColumns: Component | undefined;
	let hostLayout: HStack | undefined;
	let enabled = false;
	let disposed = false;
	let resizing = false;
	let resizeStartWidth = sidebarWidth;
	let dragging = false;
	let unsubscribeInput: (() => void) | undefined;
	let mouseReportingEnabled = false;
	let controller: SplitPaneController;

	const safely = (action: () => unknown) => {
		try {
			const result = action();
			if (result && typeof (result as PromiseLike<unknown>).then === "function") {
				void Promise.resolve(result).catch(() => undefined);
			}
		} catch {
			// Cleanup and error reporting are best effort; continue with remaining actions.
		}
	};

	const visibleAt = (terminalWidth: number): boolean =>
		enabled && Number.isFinite(terminalWidth) && terminalWidth >= minimumMain + minimumSidebar;

	const effectiveSidebarWidth = (terminalWidth: number): number => {
		if (!visibleAt(terminalWidth)) return 0;
		return clamp(sidebarWidth, minimumSidebar, Math.min(maximumSidebar, terminalWidth - minimumMain));
	};

	const overlayLayout: OverlayOptions = {
		anchor: "top-right",
		width: sidebarWidth,
		maxHeight: "100%",
		margin: 0,
		nonCapturing: true,
		visible: (terminalWidth) => visibleAt(terminalWidth),
	};

	const syncOverlayWidth = (terminalWidth = tui?.terminal.columns) => {
		const effectiveWidth = terminalWidth === undefined ? 0 : effectiveSidebarWidth(terminalWidth);
		overlayLayout.width = effectiveWidth > 0 ? effectiveWidth : sidebarWidth;
	};

	const requestRender = () => tui?.requestRender();

	const stopResize = (restore: boolean) => {
		if (!resizing && !mouseReportingEnabled && !unsubscribeInput) return;
		if (restore) sidebarWidth = resizeStartWidth;
		syncOverlayWidth();
		const shouldDisableMouse = mouseReportingEnabled;
		const unsubscribe = unsubscribeInput;
		dragging = false;
		resizing = false;
		mouseReportingEnabled = false;
		unsubscribeInput = undefined;
		if (shouldDisableMouse) safely(() => tui?.terminal.write(DISABLE_MOUSE));
		if (unsubscribe) safely(unsubscribe);
		safely(() => options.onResizeChange?.(false));
		safely(requestRender);
	};

	const reconcileResizeWidth = (terminalWidth: number) => {
		if (!resizing) return;
		if (!visibleAt(terminalWidth)) {
			stopResize(true);
			return;
		}
		const effectiveMax = Math.min(maximumSidebar, terminalWidth - minimumMain);
		sidebarWidth = clamp(sidebarWidth, minimumSidebar, Math.max(minimumSidebar, effectiveMax));
	};

	const restoreClassicRender = () => {
		if (tui && originalRender && tui.render === wrappedRender) {
			tui.render = originalRender;
		}
		originalRender = undefined;
		wrappedRender = undefined;
	};

	const restoreViewportLayout = () => {
		const viewport = viewportTui;
		const host = hostLayout;
		const root = reservedRoot;
		viewportTui = undefined;
		reservedRoot = undefined;
		reservedColumns = undefined;
		hostLayout = undefined;
		if (!viewport || !host) return;
		// Restore the root pi mounted unless it was replaced after a remount.
		if (readLayoutRoot(viewport) === host) {
			safely(() => viewport.setLayoutRoot(root));
		}
	};

	const attach = (nextTui: TUI) => {
		if (disposed) throw new Error("Cannot attach a disposed split pane");
		if (tui === nextTui) return;
		if (tui) {
			// Tolerate a recreated TUI (for example after a tui-mode switch) instead of
			// refusing to attach again.
			stopResize(true);
			restoreClassicRender();
			restoreViewportLayout();
			tui = undefined;
		}
		tui = nextTui;
		const viewport = asViewportLayoutTui(nextTui);
		if (viewport) {
			const root = readLayoutRoot(viewport);
			if (!root) {
				// Fullscreen TUI without a mounted layout root: the sidebar overlay still
				// renders, but no columns can be reserved underneath it.
				options.onWarning?.("Pi Atelier could not reserve sidebar columns: no layout root is mounted");
				requestRender();
				return;
			}
			const columns = createReservedColumns(() => effectiveSidebarWidth(tui?.terminal.columns ?? 0));
			const nextHost = new HStack(
				[
					{ component: root, basis: 0, grow: 1, shrink: 1, minSize: 1 },
					{ component: columns, basis: "auto" },
				],
				{ gap: 0 },
			);
			try {
				viewport.setLayoutRoot(nextHost);
			} catch (error) {
				options.onError?.(error);
				requestRender();
				return;
			}
			viewportTui = viewport;
			reservedRoot = root;
			reservedColumns = columns;
			hostLayout = nextHost;
		} else {
			originalRender = nextTui.render;
			const previousRender = nextTui.render;
			wrappedRender = function (this: TUI, terminalWidth: number): readonly string[] {
				reconcileResizeWidth(terminalWidth);
				const reserved = effectiveSidebarWidth(terminalWidth);
				syncOverlayWidth(terminalWidth);
				try {
					return previousRender.call(nextTui, terminalWidth - reserved);
				} catch (error) {
					stopResize(true);
					enabled = false;
					safely(() => options.onError?.(error));
					return previousRender.call(nextTui, terminalWidth);
				}
			};
			nextTui.render = wrappedRender;
		}
		requestRender();
	};

	const handleResizeInput = (data: string): { consume?: boolean; data?: string } | undefined => {
		const mouse = parseSgrMouseEvent(data);
		if (mouse) {
			if (mouse.release) {
				if (dragging) stopResize(false);
				return { consume: true };
			}
			if (!mouse.motion && (mouse.button & 3) === 0 && (mouse.button & 64) === 0) {
				const dividerX = (tui?.terminal.columns ?? 0) - sidebarWidth + 1;
				if (Math.abs(mouse.x - dividerX) <= 1) dragging = true;
				return { consume: true };
			}
			if (mouse.motion && dragging && tui) {
				const proposed = tui.terminal.columns - mouse.x + 1;
				const effectiveMax = Math.min(maximumSidebar, tui.terminal.columns - minimumMain);
				sidebarWidth = clamp(proposed, minimumSidebar, Math.max(minimumSidebar, effectiveMax));
				syncOverlayWidth();
				requestRender();
			}
			return { consume: true };
		}
		if (matchesKey(data, "shift+left")) {
			controller.setSidebarWidth(sidebarWidth + 4);
			return { consume: true };
		}
		if (matchesKey(data, "shift+right")) {
			controller.setSidebarWidth(sidebarWidth - 4);
			return { consume: true };
		}
		if (matchesKey(data, "left")) {
			controller.setSidebarWidth(sidebarWidth + 1);
			return { consume: true };
		}
		if (matchesKey(data, "right")) {
			controller.setSidebarWidth(sidebarWidth - 1);
			return { consume: true };
		}
		if (matchesKey(data, "enter")) {
			stopResize(false);
			return { consume: true };
		}
		if (matchesKey(data, "escape")) {
			stopResize(true);
			return { consume: true };
		}
		return undefined;
	};

	controller = {
		attach,
		show() {
			if (disposed || enabled) return;
			enabled = true;
			syncOverlayWidth();
			requestRender();
		},
		hide() {
			stopResize(true);
			if (!enabled) return;
			enabled = false;
			requestRender();
		},
		setSidebarWidth(width) {
			const next = clamp(finiteInteger(width, sidebarWidth), minimumSidebar, maximumSidebar);
			if (next === sidebarWidth) return;
			sidebarWidth = next;
			syncOverlayWidth();
			requestRender();
		},
		getSidebarWidth: () => sidebarWidth,
		beginResize() {
			if (resizing) return true;
			if (!tui || !enabled) {
				options.onWarning?.("Atelier sidebar is not ready to resize");
				return false;
			}
			if (!visibleAt(tui.terminal.columns)) {
				options.onWarning?.("Terminal is too narrow to resize the Atelier sidebar");
				return false;
			}
			if (!options.subscribeInput) {
				options.onWarning?.("Terminal input is unavailable for sidebar resizing");
				return false;
			}
			sidebarWidth = effectiveSidebarWidth(tui.terminal.columns);
			syncOverlayWidth();
			resizeStartWidth = sidebarWidth;
			dragging = false;
			resizing = true;
			try {
				unsubscribeInput = options.subscribeInput(handleResizeInput);
				mouseReportingEnabled = true;
				tui.terminal.write(ENABLE_MOUSE);
				options.onResizeChange?.(true);
				requestRender();
				return true;
			} catch (error) {
				stopResize(true);
				safely(() => options.onError?.(error));
				return false;
			}
		},
		finishResize: () => stopResize(false),
		cancelResize: () => stopResize(true),
		isResizing: () => resizing,
		isEnabled: () => enabled,
		isVisibleAtWidth: visibleAt,
		overlayOptions: () => overlayLayout,
		requestRender,
		dispose() {
			if (disposed) return;
			stopResize(true);
			disposed = true;
			enabled = false;
			restoreClassicRender();
			restoreViewportLayout();
			tui?.requestRender();
			tui = undefined;
		},
	};
	return controller;
}

const finiteInteger = (value: number, fallback: number): number =>
	Number.isFinite(value) ? Math.trunc(value) : fallback;

const clamp = (value: number, minimum: number, maximum: number): number =>
	Math.min(maximum, Math.max(minimum, value));
