import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, type Component, type TUI } from "@earendil-works/pi-tui";
import { newProgressSyncState, subtreeBusy, syncTerminalProgress, type ProgressSyncState } from "./progress.ts";
import { descendantsOf, executionResultKey, getCachedRecords, hideUncollectedRow, isTerminalStatus, listFooterDismissed, recordGeneration, type UncollectedHideGate } from "./registry.ts";
import type { AgentRecord } from "./types.ts";

/** How often the live activity line is refreshed. 2s: the line is passive
 * status, and every tick runs on the TUI thread (select/copy stutter if hot).
 * Freshness is exact anyway: every registry mutation writes a new generation
 * token, which the shared record cache reads on every tick. */
export const POLL_MS = 2000;

interface FooterRow {
	left: string;
	right: string;
}

/** Compact active duration: `12s`, `5m36s`, `1h2m`. */
export function formatActiveDuration(ms: number | undefined | null): string {
	if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "";
	const secs = Math.floor(ms / 1000);
	if (secs < 60) return `${secs}s`;
	const mins = Math.floor(secs / 60);
	const rest = secs % 60;
	if (mins < 60) return `${mins}m${rest}s`;
	return `${Math.floor(mins / 60)}h${mins % 60}m`;
}

/** How long this record has been active: live rows run to `now`, terminal
 *  rows freeze at their finish stamp. */
export function activeDurationMs(record: AgentRecord, now: number = Date.now()): number | undefined {
	const started = Date.parse(record.startedAt);
	if (!Number.isFinite(started)) return undefined;
	const ended = isTerminalStatus(record.status)
		? Date.parse(record.finishedAt ?? record.updatedAt)
		: now;
	if (!Number.isFinite(ended)) return undefined;
	return Math.max(0, ended - started);
}

function alignRow(row: FooterRow, width: number): string {
	if (width <= 0) return "";
	const rightW = visibleWidth(row.right);
	if (rightW === 0) return truncateToWidth(row.left, width, "…");
	if (rightW >= width) return truncateToWidth(row.right, width, "…");
	const leftBudget = width - rightW - 1;
	const left = leftBudget > 0 ? truncateToWidth(row.left, leftBudget, "…") : "";
	const leftW = visibleWidth(left);
	const gap = Math.max(1, width - leftW - rightW);
	return `${left}${" ".repeat(gap)}${row.right}`;
}

function statusIcon(record: AgentRecord): string {
	switch (record.status) {
		case "completed":
			return "✓";
		case "cancelled":
		case "failed":
			return "✗";
		case "queued":
			return "◌";
		case "idle":
		default:
			return "●";
	}
}

function statusColor(record: AgentRecord): "success" | "error" | "accent" | "dim" {
	if (record.status === "completed") return "success";
	if (record.status === "failed") return "error";
	if (record.status === "cancelled" || record.status === "idle") return "dim";
	return "accent";
}

/**
 * Passive subagent status footer. Shows one indented line per descendant whose
 * result the parent has not consumed yet: running children, plus finished ones
 * whose report is still outstanding. A child disappears the moment its result
 * is delivered to its direct parent (resultsDelivered) — i.e. once the parent
 * has read it. No interaction: control flow is the tools, not the UI.
 */
export class SubagentStatusWidget implements Component {
	private rows: FooterRow[] = [];
	private lastKey = "";
	private timer: ReturnType<typeof setInterval>;

	constructor(
		private readonly tui: TUI,
		private theme: Theme,
		private readonly agentDir: string,
		private readonly currentRunId: string,
		private readonly hide: {
			hideAfterMinutes?: number;
		} = {},
		private readonly progressSources: {
			showTerminalProgress(): boolean;
			isMainDriving(): boolean;
		} = {
			showTerminalProgress: () => false,
			isMainDriving: () => false,
		},
	) {
		this.progress = newProgressSyncState();
		// Pi is idle at session start; clear any assertion a pre-reload
		// widget left on so a cancelled-while-reloading subtree cannot stick
		// the tab spinner on with nothing to re-assert it.
		try {
			if (this.progressSources.showTerminalProgress()) this.tui.terminal?.setProgress(false);
		} catch {
			// Best effort.
		}
		this.refresh();
		this.timer = setInterval(() => this.refresh(), POLL_MS);
		this.timer.unref?.();
	}

	setTheme(theme: Theme): void {
		this.theme = theme;
		this.refresh();
	}

	/** Outstanding descendants: not yet read by their direct parent. */
	private dismissedCache: { generation: string | undefined; keys: Set<string> } = { generation: undefined, keys: new Set() };

	/** Runs I dismissed, memoized on the registry generation token so idle
	 * refreshes scan nothing while rapid writes cannot hide behind one mtime. */
	private dismissedByMe(): Set<string> {
		const generation = recordGeneration(this.agentDir);
		if (generation !== this.dismissedCache.generation) {
			try {
				this.dismissedCache = { generation, keys: new Set(listFooterDismissed(this.agentDir, this.currentRunId)) };
			} catch {
				// Keep the stale set; the next tick retries.
			}
		}
		return this.dismissedCache.keys;
	}

	/** True once an uncollected terminal row passes the hide gate. Delivered
	 * rows vanish through the claim path; this covers the rest. */
	private agedOut(record: AgentRecord): boolean {
		if (!isTerminalStatus(record.status)) return false;
		const gate: UncollectedHideGate = {
			hideAfterMinutes: this.hide.hideAfterMinutes ?? 10,
		};
		return hideUncollectedRow(record, Date.now(), gate);
	}
	private outstanding(records?: readonly AgentRecord[]): AgentRecord[] {
		// Runs I dismissed (viewed read-only) stay hidden across reloads, like
		// delivered ones; a new execution resurfaces under a new key.
		const dismissed = this.dismissedByMe();
		const all = records ?? getCachedRecords(this.agentDir);
		const byId = new Map(all.map((record) => [record.runId, record]));
		const visible = descendantsOf(all, this.currentRunId).filter(
			(record) => !(isTerminalStatus(record.status) && (record.resultsDelivered || dismissed.has(executionResultKey(record))))
				&& !this.agedOut(record),
		);
		// Keep every visible row's ancestry: a live grandchild must never
		// render as a root-level run after its parents are collected.
		const keep = new Set(visible.map((record) => record.runId));
		for (const record of visible) {
			let parentId = record.parentRunId;
			while (parentId && parentId !== this.currentRunId && !keep.has(parentId)) {
				const parent = byId.get(parentId);
				if (!parent) break;
				keep.add(parentId);
				parentId = parent.parentRunId;
			}
		}
		// Parent-first, family-grouped: registry order is arbitrary, so sort
		// by (direct-child family, depth) for a readable top-down tree.
		// Families and siblings both sort by creation time (oldest first);
		// names break ties.
		const familyRoot = (record: AgentRecord): string => {
			let node = record;
			const seen = new Set([node.runId]);
			for (;;) {
				const parent = byId.get(node.parentRunId);
				if (!parent || parent.runId === this.currentRunId || seen.has(parent.runId)) return node.runId;
				seen.add(parent.runId);
				node = parent;
			}
		};
		return all
			.filter((record) => keep.has(record.runId))
			.sort((a, b) => {
				const rootA = byId.get(familyRoot(a))!;
				const rootB = byId.get(familyRoot(b))!;
				const byTime = (x: string, y: string) => (x < y ? -1 : x > y ? 1 : 0);
				return byTime(rootA.startedAt, rootB.startedAt)
					|| a.depth - b.depth
					|| byTime(a.startedAt, b.startedAt)
					|| byTime(a.name, b.name);
			});
	}

	private build(records?: readonly AgentRecord[], now: number = Date.now()): FooterRow[] {
		const rows = this.outstanding(records);
		if (rows.length === 0) return [];
		// Compact box-drawing tree: roots bare, children on ├─/└─ branches,
		// deeper levels guided by │ only where a sibling follows below.
		// Rows arrive parent-first and family-grouped with siblings ordered
		// by start time then name, so branch positions are deterministic.
		const byId = new Map(rows.map((record) => [record.runId, record]));
		const isRoot = (record: AgentRecord) =>
			record.parentRunId === this.currentRunId || !byId.has(record.parentRunId);
		const lastSibling = new Map<string, string>();
		for (const record of rows) {
			if (!isRoot(record)) lastSibling.set(record.parentRunId, record.runId);
		}
		const prefixFor = (record: AgentRecord): string => {
			if (isRoot(record)) return "";
			const ancestors: AgentRecord[] = [];
			const seen = new Set<string>([record.runId]);
			let id = record.parentRunId;
			while (id && id !== this.currentRunId && !seen.has(id)) {
				const parent = byId.get(id);
				if (!parent) break;
				seen.add(id);
				ancestors.unshift(parent);
				id = parent.parentRunId;
			}
			// Guides cover every ancestor below the family root, which is bare.
			const guides = ancestors
				.slice(1)
				.map((ancestor) => (lastSibling.get(ancestor.parentRunId) === ancestor.runId ? "   " : "│  "))
				.join("");
			return guides + (lastSibling.get(record.parentRunId) === record.runId ? "└─ " : "├─ ");
		};
		return rows.map((record) => {
			const icon = this.theme.fg(statusColor(record), statusIcon(record));
			const activity = record.currentTool || record.activity || record.status;
			const adopted = record.adoptedFrom ? ` · adopted` : "";
			// Short model id (provider prefix dropped) with `:thinking`.
			const model = record.model.split("/").pop() || record.model;
			const modelLabel = record.thinking ? `${model}:${record.thinking}` : model;
			const left = `${prefixFor(record)}${icon} ${record.name} ${this.theme.fg("dim", `${modelLabel} · ${activity}${adopted}`)}`;
			const duration = formatActiveDuration(activeDurationMs(record, now));
			const right = duration ? this.theme.fg("dim", duration) : "";
			return { left, right };
		});
	}

	private readonly progress: ProgressSyncState;

	/** Sync the tab spinner at once, without rebuilding rows or rendering:
	 * OSC writes bypass the TUI, so record transitions (spawn, settle,
	 * cancel) surface instantly instead of waiting for the tree tick.
	 * Callers that already know a tracked child is working pass `knownBusy`
	 * to avoid a registry lookup. */
	pokeProgress(knownBusy?: boolean): void {
		const showProgress = this.progressSources.showTerminalProgress();
		const mainDriving = this.progressSources.isMainDriving();
		const busy = knownBusy ?? (showProgress && !mainDriving ? subtreeBusy(this.agentDir, this.currentRunId) : false);
		syncTerminalProgress(this.progress, this.tui.terminal, { showProgress, mainDriving, busy });
	}

	private refresh(): void {
		// Drive first, before the unchanged-lines early return: the setting
		// or the main session can flip with identical rows, and the tab
		// spinner must agree with the footer on every tick.
		const showProgress = this.progressSources.showTerminalProgress();
		const mainDriving = this.progressSources.isMainDriving();
		// One shared snapshot feeds both the spinner and the rows on this tick.
		const records = showProgress && !mainDriving ? getCachedRecords(this.agentDir) : undefined;
		const busy = records ? descendantsOf(records, this.currentRunId).some((record) => !isTerminalStatus(record.status)) : false;
		syncTerminalProgress(this.progress, this.tui.terminal, { showProgress, mainDriving, busy });
		const rows = this.build(records, Date.now());
		const key = rows.map((row) => `${row.left}\0${row.right}`).join("\n");
		if (key === this.lastKey) return;
		this.lastKey = key;
		this.rows = rows;
		this.tui.requestRender();
	}

	render(width: number): string[] {
		const w = Number.isFinite(width) ? Math.max(0, Math.floor(width)) : 0;
		return this.rows.map((row) => alignRow(row, w));
	}

	invalidate(): void {
		this.refresh();
	}

	dispose(): void {
		clearInterval(this.timer);
		if (this.progress.asserted) {
			try {
				this.tui.terminal?.setProgress(false);
			} catch {
				// Best effort.
			}
			this.progress.asserted = false;
		}
	}
}
