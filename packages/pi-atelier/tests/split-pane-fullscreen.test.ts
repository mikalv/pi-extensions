import { HStack } from "@earendil-works/pi-tui";
import type { Component, TUI } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import {
	DEFAULT_SIDEBAR_WIDTH,
	MIN_MAIN_WIDTH,
	MIN_SIDEBAR_WIDTH,
	createSplitPaneController,
} from "../src/split-pane.js";

const rootComponent = (label = "root"): Component => ({
	render: (width: number) => [`${label}:${width}`],
	invalidate: vi.fn(),
});

function fullscreenTui(columns = 120, rows = 36) {
	const requestRender = vi.fn();
	const write = vi.fn();
	let layoutRoot: Component | undefined = rootComponent();
	const setLayoutRoot = vi.fn((component: Component | undefined) => {
		layoutRoot = component;
	});
	const tui = {
		mode: "fullscreen",
		render: vi.fn((width: number) => [`tui:${width}`]),
		requestRender,
		terminal: { columns, rows, write },
		setLayoutRoot,
		get layoutRoot(): Component | undefined {
			return layoutRoot;
		},
	} as unknown as TUI;
	return { tui, requestRender, write, setLayoutRoot, getLayoutRoot: () => layoutRoot };
}

/** Render a fullscreen layout the way pi's viewport engine does: children side by side. */
function renderViewportLayout(host: Component | undefined, columns: number): string[] {
	expect(host).toBeInstanceOf(HStack);
	const stack = host as HStack;
	// Stack children are measured through the layout engine; the plain-Container children
	// (the reserved columns spacer) render directly.
	const children = stack.children as Component[];
	const childLines = children.map((child) => child.render(columns));
	const height = Math.max(0, ...childLines.map((lines) => lines.length));
	const widths = childLines.map((lines) => Math.max(0, ...lines.map((line) => line.length)));
	const result: string[] = Array.from({ length: height }, () => "");
	let x = 0;
	childLines.forEach((lines, index) => {
		lines.forEach((line, row) => {
			result[row] = (result[row] ?? "").padEnd(x) + line;
		});
		x += widths[index] ?? 0;
	});
	return result.map((line) => line.padEnd(columns).slice(0, columns));
}

const requireHost = (root: Component | undefined): HStack => {
	expect(root).toBeInstanceOf(HStack);
	return root as HStack;
};

describe("fullscreen layout integration", () => {
	it("wraps the layout root and reserves the sidebar width beside it", () => {
		const h = fullscreenTui();
		const split = createSplitPaneController();

		split.attach(h.tui);
		split.show();

		expect(h.setLayoutRoot).toHaveBeenCalledOnce();
		const host = requireHost(h.getLayoutRoot());
		expect(host).toBeInstanceOf(HStack);
		expect(host.children).toHaveLength(2);
		// First child is the original root.
		expect(host.children[0]).toBeDefined();
		expect(host.children[0]!.render(200)).toEqual(["root:200"]);
		// Second child is the reserved-columns spacer.
		expect(renderViewportLayout(host, 120)[0]!.slice(120 - DEFAULT_SIDEBAR_WIDTH)).toBe(
			" ".repeat(DEFAULT_SIDEBAR_WIDTH),
		);
		// The main pane gets the remaining width when laid out manually.
		expect(host.children[0]).toBeDefined();
		expect(host.children[0]!.render(120 - DEFAULT_SIDEBAR_WIDTH)).toEqual([
			`root:${120 - DEFAULT_SIDEBAR_WIDTH}`,
		]);
	});

	it("updates reserved columns when the sidebar width changes and clears them on hide", () => {
		const h = fullscreenTui();
		const split = createSplitPaneController();
		split.attach(h.tui);
		split.show();
		const host = requireHost(h.getLayoutRoot());

		split.setSidebarWidth(36);
		expect(renderViewportLayout(host, 120)[0]!.slice(120 - 36)).toBe(" ".repeat(36));

		split.hide();
		expect(host.children[1]!.render(120)).toEqual([]);
	});

	it("restores the original layout root on dispose and tolerates remounts", () => {
		const h = fullscreenTui();
		const original = h.getLayoutRoot();
		const split = createSplitPaneController();
		split.attach(h.tui);
		split.show();
		expect(h.getLayoutRoot()).not.toBe(original);

		split.dispose();
		expect(h.getLayoutRoot()).toBe(original);
		expect(h.getLayoutRoot()?.render(120)).toEqual(["root:120"]);

		// Attaching again after dispose creates a fresh wrap without errors.
		expect(() => split.attach(h.tui)).toThrow(/disposed/);
	});

	it("reattaches to a replacement fullscreen TUI without throwing", () => {
		const first = fullscreenTui();
		const second = fullscreenTui();
		const split = createSplitPaneController();
		const originalRoot = first.getLayoutRoot();
		split.attach(first.tui);
		split.show();
		expect(first.getLayoutRoot()).toBeInstanceOf(HStack);

		expect(() => split.attach(second.tui)).not.toThrow();
		// The first TUI's original layout root is restored.
		expect(first.getLayoutRoot()).toBe(originalRoot);
		expect(second.setLayoutRoot).toHaveBeenCalledOnce();
		const secondHost = requireHost(second.getLayoutRoot());
		expect(secondHost).toBeInstanceOf(HStack);
		expect(secondHost.children).toHaveLength(2);
		expect(renderViewportLayout(secondHost, 120)[0]!.slice(120 - DEFAULT_SIDEBAR_WIDTH)).toBe(
			" ".repeat(DEFAULT_SIDEBAR_WIDTH),
		);
	});

	it("warns but still renders the overlay when no layout root is mounted", () => {
		const warnings: string[] = [];
		let layoutRoot: Component | undefined;
		const tui = {
			mode: "fullscreen",
			render: vi.fn((width: number) => [`tui:${width}`]),
			requestRender: vi.fn(),
			terminal: { columns: 120, rows: 36, write: vi.fn() },
			setLayoutRoot: vi.fn((component: Component | undefined) => {
				layoutRoot = component;
			}),
		} as unknown as TUI;
		const split = createSplitPaneController({ onWarning: (message) => warnings.push(message) });

		split.attach(tui);
		split.show();

		expect(warnings.at(-1)).toContain("layout root");
		expect(split.isEnabled()).toBe(true);
		expect(split.isVisibleAtWidth(120)).toBe(true);
	});

	it("supports arrow-key resize against a fullscreen TUI", () => {
		const h = fullscreenTui();
		let input: ((data: string) => { consume?: boolean } | undefined) | undefined;
		const split = createSplitPaneController({
			subscribeInput: (handler) => {
				input = handler;
				return () => undefined;
			},
		});
		split.attach(h.tui);
		split.show();

		expect(split.beginResize()).toBe(true);
		expect(h.write).toHaveBeenCalledWith("\u001b[?1002h\u001b[?1006h");
		expect(input?.("\u001b[D")).toEqual({ consume: true });
		expect(split.getSidebarWidth()).toBe(45);
		split.finishResize();
		expect(h.write).toHaveBeenLastCalledWith("\u001b[?1006l\u001b[?1002l");

		const host = requireHost(h.getLayoutRoot());
		expect(host.children[1]!.render(120)).toEqual([" ".repeat(45)]);
	});

	it("clamps to the effective width for narrow fullscreen terminals", () => {
		const h = fullscreenTui(100);
		const split = createSplitPaneController();
		split.attach(h.tui);
		split.show();
		const host = requireHost(h.getLayoutRoot());

		split.setSidebarWidth(72);
		// 100 - 64 minimum main = 36 effective columns.
		expect(host.children[1]!.render(100)).toEqual([" ".repeat(36)]);
		expect(split.overlayOptions()).toMatchObject({ width: 36 });

		// At one column below the minimum, the spacer reserves no columns.
		const narrow = MIN_MAIN_WIDTH + MIN_SIDEBAR_WIDTH - 1;
		(h.tui.terminal as { columns: number }).columns = narrow;
		expect(host.children[1]!.render(narrow)).toEqual([]);
	});
});
