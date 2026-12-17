import { isProcessAlive, isTerminalStatus, readRecords, saveRecord } from "./registry.ts";
import type { SpawnContext } from "./spawn-agent.ts";
import { deliverMessage } from "./delivery.ts";
import { EMPTY_USAGE, type AgentRecord, type UsageSummary } from "./types.ts";
export { shouldSkipOwnerWrite } from "./registry.ts";

/** Self-reported completion for orphaned subagents.
 *
 * A healthy parent process owns our monitor, even when its session finished
 * its own turn and waits for live descendants (it stays alive and its monitor
 * wakes it when direct children finish). Only when that parent cannot
 * receive — failed/crashed or its process is gone — does no live monitor own
 * this turn. Then the session finalizes its own record at its terminal settle
 * (never while descendants still run) and wakes the nearest healthy ancestor
 * (or resumes a settled parent from transcript, because process liveness is
 * only an optimisation for terminal runs, never part of the semantics).
 * Ownership and claiming never move.
 */

export type SelfSettleStatus = "completed" | "failed" | "cancelled";

export interface SettleSummary {
	status: SelfSettleStatus;
	finalText: string;
	usage: UsageSummary;
}

interface TranscriptMessage {
	role?: unknown;
	content?: Array<{ type?: unknown; text?: unknown }> | unknown;
	usage?: {
		input?: unknown;
		output?: unknown;
		cacheRead?: unknown;
		cacheWrite?: unknown;
		totalTokens?: unknown;
		cost?: unknown;
	} | null;
}

export interface SettleEventLike {
	outcome?: unknown;
	continue?: boolean;
	context?: {
		pendingMessages?: unknown;
		contextMessages?: TranscriptMessage[] | unknown;
	} | null;
}

function num(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

/** Extract completion state from a settle event: outcome maps to status, the
 * final text is the last assistant message, usage sums every assistant turn
 * (the transcript is the full history, so the sum is exact). Never throws. */
export function summarizeSettleEvent(event: SettleEventLike): SettleSummary {
	const usage: UsageSummary = { ...EMPTY_USAGE };
	let finalText = "(no output)";
	try {
		const messages = event?.context?.contextMessages;
		if (Array.isArray(messages)) {
			for (const message of messages) {
				if (!message || typeof message !== "object" || (message as TranscriptMessage).role !== "assistant") continue;
				const item = message as TranscriptMessage;
				const content = Array.isArray(item.content) ? item.content : [];
				const text = content
					.filter((part) => part && typeof part === "object" && part.type === "text" && typeof part.text === "string")
					.map((part) => part.text as string)
					.join("\n");
				if (text) finalText = text;
				if (item.usage && typeof item.usage === "object") {
					const turn = item.usage;
					usage.input += num(turn.input);
					usage.output += num(turn.output);
					usage.cacheRead += num(turn.cacheRead);
					usage.cacheWrite += num(turn.cacheWrite);
					usage.totalTokens += num(turn.totalTokens);
					const cost = turn.cost;
					usage.cost += num(typeof cost === "number" ? cost : (cost as { total?: unknown } | null)?.total);
				}
			}
		}
	} catch {
		// A malformed event still settles; fields keep their fallbacks.
	}
	const outcome = (event as { outcome?: unknown } | null)?.outcome;
	const status: SelfSettleStatus = outcome === "aborted" ? "cancelled" : outcome === "error" ? "failed" : "completed";
	return { status, finalText, usage };
}

/** Write our own terminal record: status, text, exact usage, finish stamp.
 * Keeps the pid until the process actually exits (the parent monitor clears
 * it); it proves this settled session is still alive for in-place wakes.
 * Always overwrites: this settle is the freshest data, and a stale owner
 * monitor must not win (it skips terminal on-disk records). Returns
 * "written" or "missing". */
export function finalizeOwnRun(agentDir: string, runId: string, summary: SettleSummary): "written" | "missing" {
	const current = readRecords(agentDir).find((record) => record.runId === runId);
	if (!current) return "missing";
	const now = new Date().toISOString();
	saveRecord(agentDir, {
		...current,
		status: summary.status,
		activity: summary.status,
		latestText: summary.finalText,
		usage: summary.usage,
		currentTool: undefined,
		error:
			summary.status === "completed"
				? current.error
				: (current.error ?? (summary.status === "cancelled" ? "Subagent was aborted" : "Subagent failed")),
		finishedAt: current.finishedAt ?? now,
		updatedAt: now,
	});
	return "written";
}

export interface WakeDeps {
	agentDir: string;
	ownRunId: string;
	/** False when the resumer's gate is full: a queued wake with no live
	 * process to drain it would stick forever, so skip instead. */
	canLaunch: () => boolean;
	buildContext: (parent: AgentRecord) => SpawnContext;
}

/** Wake a settled parent with our result notification. The parent resumes
 * from its transcript (same run, same owner) and collects our already
 * finalized record. Liveness, not status, decides: a waiting or
 * settled-but-lingering parent owns its turn (its monitor and mesh server are
 * up, so the owner path delivers), and resuming it too would run two writers
 * on one session. Only a terminal parent with no live process is resumed. */
export async function maybeWakeParent(deps: WakeDeps): Promise<"resumed" | "parent-live" | "forwarded" | "offline" | "no-parent" | "missing" | "gate-full" | "resume-failed"> {
	const rows = readRecords(deps.agentDir);
	const own = rows.find((record) => record.runId === deps.ownRunId);
	if (!own) return "missing";
	const parent = rows.find((record) => record.runId === own.parentRunId);
	if (!parent) return "no-parent";
	const forwarding = parent.status === "failed";
	if (!forwarding && (!isTerminalStatus(parent.status) || (!!parent.pid && isProcessAlive(parent.pid)))) {
		// The live parent process owns its turn: its monitor wakes it on our
		// settle, so a second in-process wake would run two writers.
		return "parent-live";
	}
	const wakeText =
		`Subagent ${own.name} finished (${own.status}, run ${own.runId.slice(0, 8)}). ` +
		`Use check_subagents to read its result.`;
	let result;
	try {
		result = await deliverMessage({
			agentDir: deps.agentDir,
			fromRunId: deps.ownRunId,
			target: parent,
			rootRunId: own.rootRunId,
			text: wakeText,
			mode: "steer",
			meshWaitMs: 1500,
			resume: { canLaunch: deps.canLaunch, buildContext: deps.buildContext },
		});
	} catch {
		return "offline";
	}
	switch (result.kind) {
		case "root":
		case "self":
			return result.kind === "root" ? "forwarded" : "offline";
		case "delivered":
		case "queued":
			return forwarding ? "forwarded" : "parent-live";
		case "resumed":
			return "resumed";
		case "gate-full":
			return "gate-full";
		case "resume-failed":
			return "resume-failed";
		case "failed":
		case "unreachable":
		case "offline":
			return "offline";
	}
}
