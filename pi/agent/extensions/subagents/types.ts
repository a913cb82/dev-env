export type AgentStatus =
	| "queued"
	| "starting"
	| "thinking"
	| "running_tool"
	| "idle"
	| "completed"
	| "failed"
	| "cancelled";

export interface UsageSummary {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	totalTokens: number;
	cost: number;
}

export interface AgentRecord {
	version: 1;
	runId: string;
	parentRunId: string;
	/** Previous parent when a reload adoption re-parented an orphan. */
	adoptedFrom?: string;
	rootRunId: string;
	sessionId: string;
	sessionFile?: string;
	pid?: number;
	/** Linux /proc start time used to reject stale PID reuse during cleanup. */
	pidStartTime?: string;
	name: string;
	task: string;
	cwd: string;
	model: string;
	thinking: string;
	tools?: string[];
	depth: number;
	maxDepth: number;
	status: AgentStatus;
	/** Fresh on each agent_start; scopes parent-owned result/UI markers to one execution. */
	executionId?: string;
	/** Set once this child's result has been delivered to the parent session. */
	resultsDelivered?: boolean;
	activity?: string;
	currentTool?: string;
	latestText?: string;
	error?: string;
	usage: UsageSummary;
	startedAt: string;
	updatedAt: string;
	finishedAt?: string;
}

export interface SubagentSettings {
	/** Runtime provenance: a depth flag overrides file limits throughout its subtree. */
	maxDepthFlagOverride?: boolean;
	defaultModel?: string;
	defaultThinking?: string;
	maxDepth: number;
	maxConcurrency: number;
	/** Maximum UTF-16 code units per child RPC stdout record (default 64 Mi). */
	rpcMaxLineChars?: number;
	/** Bound on a single control RPC call to a running child, ms (default 15000). */
	rpcRequestTimeoutMs?: number;
	/** Bound on child RPC startup, spawn to first acknowledged command, ms (default 30000). */
	rpcStartupTimeoutMs?: number;
	/** Prune delivered terminal runs older than this many days (default 14). */
	pruneDeliveredAfterDays?: number;
	/** Always keep this many newest delivered candidates (default 50). */
	pruneDeliveredKeep?: number;
	/** Prune undelivered terminal runs older than this many days (default 30, 0 disables). */
	pruneUndeliveredAfterDays?: number;
	/** Keep this many newest undelivered runs; excess oldest go past the cap grace floor (default 500, 0 disables). */
	pruneUndeliveredKeep?: number;
	/** Abort a run after this many assistant turns (0 disables). Counts every assistant turn in the process, including steered follow-ups; resumes start a fresh process and counter. */
	maxTurns?: number;
	/** Turns past maxTurns before abort: at maxTurns the run gets one wrap-up steer, past maxTurns+graceTurns it is cancelled. Default 5. */
	graceTurns?: number;
	/** Hide uncollected terminal rows once they have been terminal for this many minutes (default 10). Display only; records and audits are untouched. */
	hideUncollectedAfterMinutes?: number;
}

export interface SpawnAgentInput {
	task: string;
	name?: string;
	cwd?: string;
	model?: string;
	thinking?: string;
	tools?: string[];
	/** Tree depth budget. Root sessions only; descendants inherit and can never raise it. */
	maxDepth?: number;
}

/** How a parent message is delivered to a subagent. Maps to pi's native
 * steering (`steer`: redirect current work, delivered before the next LLM
 * call) and follow-up (`followUp`: queued until current work finishes)
 * queueing. Transported as `prompt` + `streamingBehavior` so an idle child
 * starts a turn instead of stranding the message in a queue no run drains. */
export type SubagentMessageMode = "steer" | "followUp" | "interrupt";

/** One filename-safe token shared by registry sidecars, audit logs, and mesh sockets. */
export function sanitizeRunId(runId: string): string {
	return runId.replace(/[^a-zA-Z0-9._-]/g, "_");
}

export function isUsageSummary(value: unknown): value is UsageSummary {
	if (!value || typeof value !== "object") return false;
	const usage = value as Record<string, unknown>;
	return ["input", "output", "cacheRead", "cacheWrite", "totalTokens", "cost"].every(
		(field) => typeof usage[field] === "number" && Number.isFinite(usage[field] as number) && (usage[field] as number) >= 0,
	);
}

export function normalizeMessageMode(value: unknown): SubagentMessageMode {
	if (value === undefined) return "steer";
	if (value === "steer" || value === "followUp" || value === "interrupt") return value;
	throw new Error(`Subagent message mode must be "steer", "followUp", or "interrupt", got ${JSON.stringify(value)}`);
}

export const EMPTY_USAGE: UsageSummary = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: 0,
};
