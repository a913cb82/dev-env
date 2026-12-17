import {
	appendFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { isUsageSummary, sanitizeRunId } from "./types.ts";
import type { AgentRecord, AgentStatus, SubagentMessageMode } from "./types.ts";

const TERMINAL = new Set<AgentStatus>(["completed", "failed", "cancelled"]);
const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 5_000;

interface CancellationMarker {
	version: 1;
	runId: string;
	cancelledAt: string;
	error?: string;
}

export function isTerminalStatus(status: AgentStatus): boolean {
	return TERMINAL.has(status);
}

/** True while a run finished its own turn but still waits for live descendants. */
export function isWaitingForChildren(record: Pick<AgentRecord, "status" | "activity">): boolean {
	return record.status === "idle" && record.activity === "waiting for children";
}

export function registryDir(agentDir: string): string {
	return join(agentDir, "subagents", "runs");
}

function recordPath(agentDir: string, runId: string): string {
	return join(registryDir(agentDir), `${sanitizeRunId(runId)}.json`);
}

function markerPath(agentDir: string, runId: string, kind: "cancelled" | "closed"): string {
	return join(registryDir(agentDir), `${sanitizeRunId(runId)}.${kind}`);
}

function atomicWrite(target: string, contents: string): void {
	const temporary = `${target}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
	writeFileSync(temporary, contents, { encoding: "utf8", mode: 0o600 });
	try {
		renameSync(temporary, target);
	} catch (error) {
		rmSync(temporary, { force: true });
		throw error;
	}
}

function writeCancellationMarker(agentDir: string, record: AgentRecord): void {
	const target = markerPath(agentDir, record.runId, "cancelled");
	if (existsSync(target)) return;
	const marker: CancellationMarker = {
		version: 1,
		runId: record.runId,
		cancelledAt: record.finishedAt ?? new Date().toISOString(),
		error: record.error,
	};
	atomicWrite(target, `${JSON.stringify(marker)}\n`);
}

function readCancellationMarker(agentDir: string, runId: string, entries?: ReadonlySet<string>): CancellationMarker | undefined {
	const target = markerPath(agentDir, runId, "cancelled");
	if (entries ? !entries.has(basename(target)) : !existsSync(target)) return undefined;
	try {
		const value = JSON.parse(readFileSync(target, "utf8")) as Partial<CancellationMarker>;
		if (value.version === 1 && value.runId === runId && typeof value.cancelledAt === "string") {
			return value as CancellationMarker;
		}
	} catch {
		// The marker's existence is enough to keep cancellation monotonic.
	}
	return { version: 1, runId, cancelledAt: new Date().toISOString(), error: "Cancelled" };
}

type ResultStateFlag = "resultsDelivered";

/** Stable per-execution identity shared by observation and delivery keys. */
export function executionResultKey(record: Pick<AgentRecord, "runId" | "executionId" | "finishedAt" | "updatedAt">): string {
	return JSON.stringify([record.runId, record.executionId ?? record.finishedAt ?? record.updatedAt]);
}

/** Durable per-viewer observation: viewing a result dismisses it for that
 * viewer only, across reloads and transcript loss. The file stores the exact
 * observation key (immune to later record rewrites); a new execution gets a
 * new file and resurfaces. Never a claim: delivery state is untouched. */
export function markFooterDismissed(agentDir: string, record: Pick<AgentRecord, "runId" | "executionId">, viewerRunId: string, key: string): void {
	mkdirSync(registryDir(agentDir), { recursive: true, mode: 0o700 });
	atomicWrite(
		join(registryDir(agentDir), `${sanitizeRunId(record.runId)}.${sanitizeRunId(record.executionId ?? "legacy")}.footerDismissed.${sanitizeRunId(viewerRunId)}`),
		`${key}\n`,
	);
	bumpGeneration(agentDir);
}

/** Stored observation keys dismissed by this viewer. */
export function listFooterDismissed(agentDir: string, viewerRunId: string): string[] {
	const dir = registryDir(agentDir);
	const suffix = `.footerDismissed.${sanitizeRunId(viewerRunId)}`;
	let entries: string[];
	try {
		entries = readdirSync(dir);
	} catch {
		return [];
	}
	const keys: string[] = [];
	for (const name of entries) {
		if (!name.endsWith(suffix)) continue;
		try {
			if (statSync(join(dir, name)).isDirectory()) continue;
			const key = readFileSync(join(dir, name), "utf8").trim();
			if (key) keys.push(key);
		} catch {
			// Vanished or unreadable mid-scan; the next restore retries.
		}
	}
	return keys;
}

function resultStatePath(agentDir: string, record: AgentRecord, flag: ResultStateFlag): string {
	return join(registryDir(agentDir), `${sanitizeRunId(record.runId)}.${sanitizeRunId(record.executionId ?? "legacy")}.${flag}`);
}

/**
 * Parent/UI writes must never replace the execution owner's JSON snapshot.
 * Each flag is an independent monotonic fact scoped to the observed execution,
 * so even a delayed cross-process write cannot mark a newer turn or regress it.
 */
export function markRecordResultState(agentDir: string, record: AgentRecord, flag: ResultStateFlag): void {
	mkdirSync(registryDir(agentDir), { recursive: true, mode: 0o700 });
	atomicWrite(resultStatePath(agentDir, record, flag), "true\n");
	bumpGeneration(agentDir);
}

function applyMarkers(agentDir: string, record: AgentRecord, entries?: ReadonlySet<string>): AgentRecord {
	const present = entries ? (target: string) => entries.has(basename(target)) : existsSync;
	let result = record;
	if (present(resultStatePath(agentDir, record, "resultsDelivered"))) {
		result = { ...result, resultsDelivered: true };
	}
	const cancellation = readCancellationMarker(agentDir, record.runId, entries);
	if (cancellation) {
		result = {
			...result,
			status: "cancelled",
			activity: "cancelled",
			currentTool: undefined,
			error: cancellation.error ?? result.error ?? "Cancelled",
			finishedAt: cancellation.cancelledAt,
			updatedAt:
				Date.parse(result.updatedAt) > Date.parse(cancellation.cancelledAt)
					? result.updatedAt
					: cancellation.cancelledAt,
		};
	}
	if (present(markerPath(agentDir, record.runId, "closed"))) {
		result = { ...result, pid: undefined, pidStartTime: undefined };
	}
	return result;
}

/**
 * Persist an execution-owner record atomically. Parent/UI flags must use
 * markRecordResultState instead. Result flags, cancellation and close markers are
 * separate monotonic facts, so a stale writer in another process cannot undo
 * these facts by replacing the JSON record later (within the same execution).
 */
export function saveRecord(agentDir: string, record: AgentRecord): AgentRecord {
	const dir = registryDir(agentDir);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	if (record.status === "cancelled") writeCancellationMarker(agentDir, record);
	const saved = applyMarkers(agentDir, record);
	atomicWrite(recordPath(agentDir, record.runId), `${JSON.stringify(saved)}\n`);
	bumpGeneration(agentDir);
	return saved;
}

/** Mark a child PID as permanently cleared before writing its final record. */
export function clearRecordPid(agentDir: string, record: AgentRecord): AgentRecord {
	const dir = registryDir(agentDir);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const target = markerPath(agentDir, record.runId, "closed");
	if (!existsSync(target)) atomicWrite(target, `${new Date().toISOString()}\n`);
	return saveRecord(agentDir, { ...record, pid: undefined, pidStartTime: undefined });
}

export function isRecordCancelled(agentDir: string, runId: string): boolean {
	return existsSync(markerPath(agentDir, runId, "cancelled"));
}

/** Drop the cancellation marker so an accepted message resumes the run as a
 * new execution. Only call when a message was actually accepted for delivery
 * (senders queue behind the concurrency slot first); a concurrent cancel
 * re-creates the marker and still wins. */
export function clearRecordCancellation(agentDir: string, runId: string): void {
	rmSync(markerPath(agentDir, runId, "cancelled"), { force: true });
	bumpGeneration(agentDir);
}

/** Drop the closed marker so a resumed execution can record its new PID.
 * Only call after the previous process is fully reaped; otherwise a late
 * close from the old process would re-create the marker and strip the new PID. */
export function clearRecordClosedMarker(agentDir: string, runId: string): void {
	rmSync(markerPath(agentDir, runId, "closed"), { force: true });
	bumpGeneration(agentDir);
}

export interface ReloadInterruptMarker {
	version: 1;
	runId: string;
	/** Execution that was running when the reload hit (absent for never-started runs). */
	executionId?: string;
	parentRunId: string;
	interruptedAt: string;
	reason: "reload";
}

function reloadInterruptPath(agentDir: string, runId: string): string {
	return join(registryDir(agentDir), `${sanitizeRunId(runId)}.reloadInterrupted`);
}

export interface MeshOfflineMarker {
	version: 1;
	runId: string;
	offlineAt: string;
	error: string;
	/** Consecutive failed bind attempts (drives retry backoff). */
	attempts: number;
}

function meshOfflinePath(agentDir: string, runId: string): string {
	return join(registryDir(agentDir), `${sanitizeRunId(runId)}.mesh-offline`);
}

/** Record that this run's mesh socket failed to bind. Headless sessions
 * (RPC children) have no UI to warn through, so the marker makes deafness
 * visible to the parent tree instead of failing silently. */
export function markMeshOffline(agentDir: string, runId: string, error: string, attempts: number): MeshOfflineMarker {
	mkdirSync(registryDir(agentDir), { recursive: true, mode: 0o700 });
	const marker: MeshOfflineMarker = {
		version: 1,
		runId,
		offlineAt: new Date().toISOString(),
		error,
		attempts,
	};
	atomicWrite(meshOfflinePath(agentDir, runId), `${JSON.stringify(marker)}\n`);
	return marker;
}

/** Clear the mesh-offline marker after a successful bind. */
export function clearMeshOffline(agentDir: string, runId: string): void {
	rmSync(meshOfflinePath(agentDir, runId), { force: true });
}

function interruptingPath(agentDir: string, runId: string): string {
	return join(registryDir(agentDir), `${sanitizeRunId(runId)}.interrupting`);
}

/** Mark an owned run's current turn as aborted by a supervision-line
 * interrupt. The aborted settle is then a pause (the target continues with the
 * interrupt text), not a terminal cancellation. The parent monitor clears the
 * marker on that settle; resume and shutdown clear it defensively, and prune
 * sweeps an orphan marker left by a dead target. */
export function markInterrupting(agentDir: string, runId: string): void {
	mkdirSync(registryDir(agentDir), { recursive: true, mode: 0o700 });
	const target = interruptingPath(agentDir, runId);
	if (existsSync(target)) return;
	atomicWrite(target, "true\n");
}

export function isInterrupting(agentDir: string, runId: string): boolean {
	return existsSync(interruptingPath(agentDir, runId));
}

export function clearInterrupting(agentDir: string, runId: string): void {
	rmSync(interruptingPath(agentDir, runId), { force: true });
}

/** Display-only hide gate for uncollected terminal rows: hide once the row
 * has been terminal for hideAfterMinutes. Collected rows vanish through
 * the claim path; this covers the rest. Age comes from the record alone,
 * so every session (including a fresh one after reload) decides the same.
 * Records, audits, and sidecars stay untouched; explicit targets bypass.
 * A corrupt or missing timestamp never hides (conservative). */
export interface UncollectedHideGate {
	hideAfterMinutes: number;
}
export function hideUncollectedRow(record: Pick<AgentRecord, "finishedAt" | "updatedAt">, nowMs: number, gate: UncollectedHideGate): boolean {
	if (!(gate.hideAfterMinutes >= 0)) return false;
	const finishedMs = Date.parse(record.finishedAt ?? record.updatedAt);
	if (Number.isNaN(finishedMs)) return false;
	return nowMs - finishedMs >= gate.hideAfterMinutes * 60_000;
}

/** Read this run's mesh-offline marker (absent or corrupt reads as undefined). */
export function readMeshOffline(agentDir: string, runId: string): MeshOfflineMarker | undefined {
	try {
		const value = JSON.parse(readFileSync(meshOfflinePath(agentDir, runId), "utf8")) as Partial<MeshOfflineMarker>;
		if (value?.version === 1 && value.runId === runId && typeof value.offlineAt === "string" && typeof value.error === "string" && typeof value.attempts === "number") {
			return value as MeshOfflineMarker;
		}
	} catch {
		// Absent or corrupt.
	}
	return undefined;
}

/** Mark a run as interrupted by a session reload so the next session_start can
 * resume it from its transcript. Only the interrupted execution may claim it:
 * the marker records the execution id (absent for never-started runs). */
export function markReloadInterrupted(agentDir: string, record: AgentRecord): ReloadInterruptMarker {
	mkdirSync(registryDir(agentDir), { recursive: true, mode: 0o700 });
	const marker: ReloadInterruptMarker = {
		version: 1,
		runId: record.runId,
		executionId: record.executionId,
		parentRunId: record.parentRunId,
		interruptedAt: new Date().toISOString(),
		reason: "reload",
	};
	atomicWrite(reloadInterruptPath(agentDir, record.runId), `${JSON.stringify(marker)}\n`);
	bumpGeneration(agentDir);
	return marker;
}

function readReloadInterruptFile(target: string, runId: string): ReloadInterruptMarker | undefined {
	try {
		const value = JSON.parse(readFileSync(target, "utf8")) as Partial<ReloadInterruptMarker>;
		if (value?.version === 1 && value.runId === runId && typeof value.interruptedAt === "string") {
			return value as ReloadInterruptMarker;
		}
	} catch {
		// A corrupt marker is unclaimable; fall through to removal.
	}
	try {
		rmSync(target, { force: true });
	} catch {
		// Best effort.
	}
	return undefined;
}

export function readReloadInterrupted(agentDir: string, runId: string): ReloadInterruptMarker | undefined {
	const target = reloadInterruptPath(agentDir, runId);
	if (!existsSync(target)) return undefined;
	return readReloadInterruptFile(target, runId);
}

/** Every valid reload-interrupt marker in this registry. */
export function listReloadInterrupted(agentDir: string): ReloadInterruptMarker[] {
	const dir = registryDir(agentDir);
	if (!existsSync(dir)) return [];
	let entries: string[];
	try {
		entries = readdirSync(dir);
	} catch {
		return [];
	}
	const markers: ReloadInterruptMarker[] = [];
	for (const name of entries) {
		if (!name.endsWith(".reloadInterrupted")) continue;
		const target = join(dir, name);
		try {
			if (statSync(target).isDirectory()) continue;
			const value = JSON.parse(readFileSync(target, "utf8")) as Partial<ReloadInterruptMarker>;
			if (value?.version === 1 && typeof value.runId === "string" && typeof value.interruptedAt === "string") {
				markers.push(value as ReloadInterruptMarker);
				continue;
			}
		} catch {
			// Corrupt marker below.
		}
		try {
			rmSync(target, { force: true });
		} catch {
			// Best effort.
		}
	}
	return markers;
}

/** Drop the reload-interrupt marker so the run is never auto-resumed.
 * Call when the interruption is consumed (any resume path) or superseded
 * (explicit user cancellation). */
export function clearReloadInterrupted(agentDir: string, runId: string): void {
	rmSync(reloadInterruptPath(agentDir, runId), { force: true });
	bumpGeneration(agentDir);
}

function sleepAsync(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomToken(): string {
	return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

/** Serialize the launch/cancel decision for one run across Pi processes.
 * Async: waiting contenders yield the event loop (5ms naps) instead of
 * spin-blocking it, so TUI input, timers and I/O keep flowing while a lock
 * is held. mkdir remains the atomic arbiter; semantics are unchanged. */
export async function withRecordLock<T>(agentDir: string, runId: string, operation: () => T | Promise<T>): Promise<T> {
	const dir = registryDir(agentDir);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const lock = join(dir, `${sanitizeRunId(runId)}.lock`);
	const token = `${process.pid}-${randomToken()}`;
	const deadline = Date.now() + LOCK_WAIT_MS;
	while (true) {
		try {
			mkdirSync(lock, { mode: 0o700 });
			try {
				writeFileSync(join(lock, "owner"), `${token}\n`, { encoding: "utf8", mode: 0o600 });
			} catch (error) {
				rmSync(lock, { recursive: true, force: true });
				throw error;
			}
			break;
		} catch (error: any) {
			if (error?.code !== "EEXIST") throw error;
			let stale = false;
			try {
				const age = Date.now() - statSync(lock).mtimeMs;
				if (age > LOCK_STALE_MS) stale = true;
				else {
					const owner = Number(readFileSync(join(lock, "owner"), "utf8").trim().split("-", 1)[0]);
					stale = Number.isInteger(owner) && owner > 0 && !isProcessAlive(owner);
				}
			} catch {
				// A creator may be between mkdir and writing owner. Give it time.
			}
			if (stale) {
				const quarantine = `${lock}.stale-${process.pid}-${randomToken()}`;
				try {
					renameSync(lock, quarantine);
					rmSync(quarantine, { recursive: true, force: true });
				} catch {
					// Another contender replaced or removed the stale lock.
				}
				continue;
			}
			if (Date.now() >= deadline) throw new Error(`Timed out waiting for subagent record lock: ${runId}`);
			await sleepAsync(5);
		}
	}
	try {
		return await operation();
	} finally {
		try {
			if (readFileSync(join(lock, "owner"), "utf8").trim() === token) {
				rmSync(lock, { recursive: true, force: true });
			}
		} catch {
			// A stale-lock recovery may already have moved this lock aside.
		}
	}
}

function isRecord(value: unknown): value is AgentRecord {
	if (!value || typeof value !== "object") return false;
	const item = value as Partial<AgentRecord>;
	return (
		item.version === 1 &&
		typeof item.runId === "string" &&
		typeof item.parentRunId === "string" &&
		typeof item.rootRunId === "string" &&
		typeof item.sessionId === "string" &&
		typeof item.name === "string" &&
		typeof item.task === "string" &&
		typeof item.cwd === "string" &&
		typeof item.model === "string" &&
		typeof item.thinking === "string" &&
		typeof item.depth === "number" &&
		typeof item.maxDepth === "number" &&
		typeof item.status === "string" &&
		isUsageSummary(item.usage) &&
		(item.pid === undefined || (typeof item.pid === "number" && Number.isInteger(item.pid) && item.pid > 0)) &&
		(item.tools === undefined || (Array.isArray(item.tools) && item.tools.every((tool) => typeof tool === "string"))) &&
		(item.resultsDelivered === undefined || typeof item.resultsDelivered === "boolean") &&
		(item.executionId === undefined || typeof item.executionId === "string") &&
		(item.adoptedFrom === undefined || typeof item.adoptedFrom === "string") &&
		(item.sessionFile === undefined || typeof item.sessionFile === "string") &&
		typeof item.startedAt === "string" &&
		typeof item.updatedAt === "string"
	);
}

export function isProcessAlive(pid: number | undefined): boolean {
	if (!pid || pid < 1) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function reconcileDeadProcess(record: AgentRecord): AgentRecord {
	if (TERMINAL.has(record.status) || !record.pid || isProcessAlive(record.pid)) return record;
	return {
		...record,
		status: "failed",
		activity: "process exited unexpectedly",
		error: record.error ?? "Subagent process is no longer running",
		// Reuse the last write stamp: a synthetic terminal time that changes on
		// every read would keep changing the result key and re-notify forever.
		finishedAt: record.finishedAt ?? record.updatedAt,
	};
}

export function readRecords(agentDir: string): AgentRecord[] {
	const dir = registryDir(agentDir);
	if (!existsSync(dir)) return [];
	const names = readdirSync(dir);
	const entries = new Set(names);
	const records: AgentRecord[] = [];
	for (const name of names) {
		if (!name.endsWith(".json")) continue;
		try {
			const value: unknown = JSON.parse(readFileSync(join(dir, name), "utf8"));
			if (!isRecord(value)) continue;
			records.push(reconcileDeadProcess(applyMarkers(agentDir, value, entries)));
		} catch {
			// A malformed or half-cleaned record must not break the whole footer.
		}
	}
	return records;
}

/** Generation-guarded shared record cache (perf).
 *
 * Pure-read hot paths (widget ticks, tool_result, checks, delivery) share
 * one scan per registry state instead of re-reading hundreds of files each.
 * Every record/marker mutation in this file bumps a generation token after
 * the write, so readers in other processes or module instances (each with
 * their own in-memory Map) observe the change. Directory mtime cannot serve
 * here: rapid successive writes routinely share one mtime stamp.
 * Same-process readers additionally invalidate explicitly (no I/O needed).
 * Lock dirs deliberately do NOT bump the generation: taking a lock changes
 * no record, so polls keep hitting the cache while contended.
 *
 * The returned array is shared: callers must treat it as frozen (filter/map
 * freely, never mutate in place). Write paths (spawn/cancel/resume/publish)
 * keep using readRecords directly.
 */
interface RecordCacheEntry {
	generation: string;
	records: AgentRecord[];
}
const recordCache = new Map<string, RecordCacheEntry>();
let recordCacheHits = 0;
let recordCacheMisses = 0;
let generationCounter = 0;

function generationPath(agentDir: string): string {
	return join(registryDir(agentDir), ".cache-generation");
}

function readGeneration(agentDir: string): string {
	try {
		return readFileSync(generationPath(agentDir), "utf8");
	} catch {
		return "";
	}
}

/** Current registry mutation token; changes on every record/marker write. */
export function recordGeneration(agentDir: string): string {
	return readGeneration(agentDir);
}

/** Record a mutation for cross-process readers. Called after the write it
 * describes, never before: a reader must not cache pre-write records under
 * a post-write token. The token is unique per bump, so no read-modify-write
 * race can lose an invalidation. */
function bumpGeneration(agentDir: string): void {
	mkdirSync(registryDir(agentDir), { recursive: true, mode: 0o700 });
	generationCounter++;
	atomicWrite(
		generationPath(agentDir),
		`${process.pid}-${Date.now()}-${generationCounter}-${Math.random().toString(16).slice(2)}\n`,
	);
	invalidateRecordCache(agentDir);
}

export function getCachedRecords(agentDir: string): AgentRecord[] {
	const generation = readGeneration(agentDir);
	const hit = recordCache.get(agentDir);
	if (hit && hit.generation === generation) {
		recordCacheHits++;
		const current = refreshLiveness(hit.records);
		// Persist a derived death so later hits reuse the same failed view
		// instead of allocating and kill-probing the dead pid forever.
		if (current !== hit.records) hit.records = current;
		return current;
	}
	recordCacheMisses++;
	const records = readRecords(agentDir);
	recordCache.set(agentDir, { generation, records });
	return records;
}

/** Drop cached scans: one directory, or the whole cache when omitted. */
export function invalidateRecordCache(agentDir?: string): void {
	if (agentDir === undefined) recordCache.clear();
	else recordCache.delete(agentDir);
}

/** Test/observability helper: cache size and hit/miss totals. */
export function recordCacheDebug(): { entries: number; hits: number; misses: number } {
	return { entries: recordCache.size, hits: recordCacheHits, misses: recordCacheMisses };
}

/**
 * Re-derive volatile liveness on every access. File state (records, markers)
 * is covered by the generation guard, but process death is invisible to it:
 * a crashed child must read as failed on the very next access, not only
 * after some unrelated registry write. Kill-probes are ~microseconds and
 * only run for non-terminal records holding a pid (usually none or few).
 * Returns the same reference when nothing flipped.
 */
function refreshLiveness(records: AgentRecord[]): AgentRecord[] {
	let out: AgentRecord[] | undefined;
	for (let index = 0; index < records.length; index++) {
		const record = records[index]!;
		const current = reconcileDeadProcess(record);
		if (current === record) {
			if (out) out.push(record);
		} else {
			if (!out) out = records.slice(0, index);
			out.push(current);
		}
	}
	return out ?? records;
}

export interface PruneOptions {
	/** Delete delivered terminal records older than this. Default 14 days. */
	olderThanMs?: number;
	/** Always keep this many newest candidates. Default 50. */
	keepMinimum?: number;
	/** Reap undelivered terminal runs older than this (0 disables). Default 30 days. */
	undeliveredAfterMs?: number;
	/** Keep this many newest undelivered runs (0 disables the cap). Default 500. */
	undeliveredKeep?: number;
	/** The count cap never reaps runs younger than this. Default 7 days. */
	capGraceMs?: number;
	/** Clock override (tests). Default Date.now(). */
	now?: number;
}

export interface PruneResult {
	pruned: string[];
	kept: number;
}

const DEFAULT_PRUNE_OLDER_THAN_MS = 14 * 24 * 3600 * 1000;
const DEFAULT_PRUNE_KEEP_MINIMUM = 50;
const DEFAULT_PRUNE_UNDELIVERED_AFTER_MS = 30 * 24 * 3600 * 1000;
const DEFAULT_PRUNE_UNDELIVERED_KEEP = 500;
const DEFAULT_PRUNE_CAP_GRACE_MS = 7 * 24 * 3600 * 1000;

/** Known sidecar suffixes prunable alongside a record. Locks (.lock dirs)
 * and in-flight atomic writes (.tmp-) are never touched. */
function isPrunableSidecar(name: string): boolean {
	if (name.includes(".tmp-")) return false;
	return (
		name.endsWith(".cancelled") ||
		name.endsWith(".closed") ||
		name.endsWith(".reloadInterrupted") ||
		name.endsWith(".resultsDelivered") ||
		name.includes(".footerDismissed.") ||
		name.endsWith(".pending.json") ||
		name.endsWith(".messages.json") ||
		name.endsWith(".mesh-offline") ||
		name.endsWith(".interrupting")
	);
}

export interface PendingAgentMessage {
	id: string;
	from: string;
	mode: SubagentMessageMode;
	text: string;
	createdAt: string;
}

function pendingPath(agentDir: string, runId: string): string {
	return join(registryDir(agentDir), `${sanitizeRunId(runId)}.pending.json`);
}

function isValidMessageLog(value: unknown): value is AgentMessageLog {
	if (!value || typeof value !== "object") return false;
	const message = value as Record<string, unknown>;
	return (
		typeof message.from === "string" &&
		(message.mode === "steer" || message.mode === "followUp") &&
		typeof message.text === "string" &&
		typeof message.createdAt === "string"
	);
}

function isValidPendingMessage(value: unknown): value is PendingAgentMessage {
	if (!value || typeof value !== "object") return false;
	const message = value as Record<string, unknown>;
	return (
		typeof message.id === "string" &&
		typeof message.from === "string" &&
		(message.mode === "steer" || message.mode === "followUp") &&
		typeof message.text === "string" &&
		typeof message.createdAt === "string"
	);
}

function makePendingMessage(message: { from: string; mode: SubagentMessageMode; text: string }): PendingAgentMessage {
	return {
		...message,
		mode: message.mode === "followUp" ? "followUp" : "steer",
		id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
		createdAt: new Date().toISOString(),
	};
}

function appendPendingMessage(agentDir: string, runId: string, entry: PendingAgentMessage): void {
	mkdirSync(registryDir(agentDir), { recursive: true, mode: 0o700 });
	const target = pendingPath(agentDir, runId);
	let queued: PendingAgentMessage[] = [];
	try {
		const existing = JSON.parse(readFileSync(target, "utf8"));
		if (Array.isArray(existing)) queued = existing.filter(isValidPendingMessage);
	} catch {
		// Absent or corrupt: a corrupt queue is replaced, never merged.
	}
	queued.push(entry);
	atomicWrite(target, `${JSON.stringify(queued)}\n`);
}

/** Park a message for a queued run; its launcher drains the queue at startup. */
export async function queuePendingMessage(
	agentDir: string,
	runId: string,
	message: { from: string; mode: SubagentMessageMode; text: string },
): Promise<PendingAgentMessage> {
	const entry = makePendingMessage(message);
	await withRecordLock(agentDir, runId, () => appendPendingMessage(agentDir, runId, entry));
	return entry;
}

/** Park only while the run is still queued (not yet started), under the same
 * lock the launch path takes before spawning. Returns undefined when the run
 * already left the queue so the caller can deliver over a live channel. */
export async function queuePendingMessageIfQueued(
	agentDir: string,
	runId: string,
	message: { from: string; mode: SubagentMessageMode; text: string },
): Promise<PendingAgentMessage | undefined> {
	const entry = makePendingMessage(message);
	const parked = await withRecordLock(agentDir, runId, () => {
		const current = readRecords(agentDir).find((record) => record.runId === runId);
		if (!current || current.status !== "queued") return false;
		appendPendingMessage(agentDir, runId, entry);
		return true;
	});
	return parked ? entry : undefined;
}

/** Take and remove every parked message for a run, oldest first. */
export async function drainPendingMessages(agentDir: string, runId: string): Promise<PendingAgentMessage[]> {
	return withRecordLock(agentDir, runId, () => {
		const target = pendingPath(agentDir, runId);
		let queued: PendingAgentMessage[] = [];
		try {
			const existing = JSON.parse(readFileSync(target, "utf8"));
			if (Array.isArray(existing)) queued = existing.filter(isValidPendingMessage);
		} catch {
			return [];
		}
		try {
			rmSync(target, { force: true });
		} catch {
			// A concurrent drain won; the messages are already taken.
		}
		queued.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
		return queued;
	});
}

function recordAgeStamp(record: AgentRecord): number {
	const stamp = Date.parse(record.finishedAt ?? record.updatedAt);
	// Unparseable timestamps sort newest: never prune what we cannot age.
	return Number.isFinite(stamp) ? stamp : Number.MAX_SAFE_INTEGER;
}

/**
 * Bound runs-dir growth: delete delivered terminal records older than
 * `olderThanMs` (keeping the newest `keepMinimum`), and reap undelivered
 * terminal runs older than `undeliveredAfterMs` or beyond the newest
 * `undeliveredKeep` (the cap never takes runs younger than `capGraceMs`).
 * Running children and queued work are never touched. An undelivered result
 * older than the threshold has no live claimant — no pi session lives that
 * long — so reaping it cannot destroy a result anyone will still read.
 * Sidecars of pruned runs and orphan sidecars (markers whose record JSON
 * is already gone) go with them.
 * Best-effort: never throws for I/O races (concurrent child writes).
 */
export function pruneRecords(agentDir: string, options: PruneOptions = {}): PruneResult {
	const olderThanMs = options.olderThanMs ?? DEFAULT_PRUNE_OLDER_THAN_MS;
	const keepMinimum = Math.max(0, options.keepMinimum ?? DEFAULT_PRUNE_KEEP_MINIMUM);
	const undeliveredAfterMs = options.undeliveredAfterMs ?? DEFAULT_PRUNE_UNDELIVERED_AFTER_MS;
	const undeliveredKeep = Math.max(0, options.undeliveredKeep ?? DEFAULT_PRUNE_UNDELIVERED_KEEP);
	const capGraceMs = options.capGraceMs ?? DEFAULT_PRUNE_CAP_GRACE_MS;
	const now = options.now ?? Date.now();
	let records: AgentRecord[];
	try {
		records = getCachedRecords(agentDir);
	} catch {
		return { pruned: [], kept: 0 };
	}
	// Keep-minimums apply per root tree: several sessions share one registry
	// (this box runs a lab session beside the dev session), and one busy
	// tree must not evict another tree's newest runs. Age thresholds stay
	// global (age never competes).
	const groupByRoot = (rows: AgentRecord[]): Map<string, AgentRecord[]> => {
		const groups = new Map<string, AgentRecord[]>();
		for (const record of rows) {
			const list = groups.get(record.rootRunId) ?? [];
			list.push(record);
			groups.set(record.rootRunId, list);
		}
		return groups;
	};
	const byAge = (a: AgentRecord, b: AgentRecord) => recordAgeStamp(a) - recordAgeStamp(b);
	const candidates = records
		.filter((record) => isTerminalStatus(record.status) && record.resultsDelivered === true);
	const doomed: AgentRecord[] = [];
	for (const [, group] of groupByRoot(candidates)) {
		const sorted = [...group].sort(byAge);
		const keepFrom = Math.max(0, sorted.length - keepMinimum);
		for (const record of sorted.slice(0, keepFrom)) {
			if (now - recordAgeStamp(record) > olderThanMs) doomed.push(record);
		}
	}
	const undelivered = records
		.filter((record) => isTerminalStatus(record.status) && record.resultsDelivered !== true);
	const doomedIds = new Set(doomed.map((record) => record.runId));
	if (undeliveredAfterMs > 0) {
		for (const record of undelivered) {
			if (now - recordAgeStamp(record) > undeliveredAfterMs) doomedIds.add(record.runId);
		}
	}
	if (undeliveredKeep > 0) {
		for (const [, group] of groupByRoot(undelivered)) {
			const sorted = [...group].sort(byAge);
			if (sorted.length > undeliveredKeep) {
				for (const record of sorted.slice(0, sorted.length - undeliveredKeep)) {
					if (now - recordAgeStamp(record) > capGraceMs) doomedIds.add(record.runId);
				}
			}
		}
	}
	// A terminal parent with live descendants keeps its record: grandchildren
	// outlive their parents now, and pruning the parent would strand them
	// with no wake target when they finish.
	const liveParents = new Set<string>();
	for (const record of records) {
		if (!isTerminalStatus(record.status)) liveParents.add(record.parentRunId);
	}
	for (const runId of [...doomedIds]) {
		if (liveParents.has(runId)) doomedIds.delete(runId);
	}
	const doomedAll = records.filter((record) => doomedIds.has(record.runId));
	const dir = registryDir(agentDir);
	let mutated = false;
	let entries: string[];
	try {
		entries = readdirSync(dir);
	} catch {
		return { pruned: [], kept: candidates.length + undelivered.length };
	}
	const liveJson = new Set(
		entries.filter((name) => name.endsWith(".json")).map((name) => name.slice(0, -5)),
	);
	const removeFile = (name: string) => {
		try {
			const target = join(dir, name);
			if (statSync(target).isDirectory()) return;
			rmSync(target, { force: true });
			mutated = true;
		} catch {
			// Concurrent writer (child settle, lock recovery) won the race.
		}
	};
	for (const record of doomedAll) {
		const prefix = `${sanitizeRunId(record.runId)}.`;
		for (const name of entries) {
			if (name === `${prefix.slice(0, -1)}.json` || (name.startsWith(prefix) && isPrunableSidecar(name))) {
				removeFile(name);
				liveJson.delete(name.slice(0, -5));
			}
		}
	}
	// Orphan sweep: sidecars whose record JSON is absent (crash leftovers).
	// Sanitized ids never contain dots, so the dot-delimited layout is unambiguous.
	const ownerOfSidecar = (name: string): string => {
		for (const suffix of [".resultsDelivered", ".pending.json", ".messages.json"]) {
			if (name.endsWith(suffix)) return name.slice(0, -suffix.length);
		}
		if (name.includes(".footerDismissed.")) return name.slice(0, name.lastIndexOf(".footerDismissed.")).split(".")[0]!;
		return name.split(".")[0]!;
	};
	for (const name of entries) {
		if (!isPrunableSidecar(name)) continue;
		if (!liveJson.has(ownerOfSidecar(name))) removeFile(name);
	}
	if (doomedAll.length > 0 || mutated) bumpGeneration(agentDir);
	const retained = candidates.length + undelivered.length - doomedAll.length;
	return { pruned: doomedAll.map((record) => record.runId), kept: retained };
}

const byStartedAt = (a: AgentRecord, b: AgentRecord) =>
	Date.parse(a.startedAt) - Date.parse(b.startedAt) || a.runId.localeCompare(b.runId);

export function descendantsOf(records: readonly AgentRecord[], parentRunId: string): AgentRecord[] {
	const children = new Map<string, AgentRecord[]>();
	for (const record of records) {
		const list = children.get(record.parentRunId) ?? [];
		list.push(record);
		children.set(record.parentRunId, list);
	}
	for (const list of children.values()) {
		list.sort(byStartedAt);
	}
	const result: AgentRecord[] = [];
	const visited = new Set<string>([parentRunId]);
	const visit = (parent: string) => {
		for (const child of children.get(parent) ?? []) {
			if (visited.has(child.runId)) continue;
			visited.add(child.runId);
			result.push(child);
			visit(child.runId);
		}
	};
	visit(parentRunId);
	return result;
}

/** Resolve exact identities first, then an unambiguous run-ID prefix. */
export function resolveAgentRecord(records: readonly AgentRecord[], target: string): AgentRecord {
	const value = target.trim();
	const exact = value ? records.filter((record) => record.runId === value || record.sessionId === value || record.name === value) : [];
	const matches = exact.length > 0 ? exact : value ? records.filter((record) => record.runId.startsWith(value)) : [];
	if (matches.length === 0) throw new Error(`No subagent matches "${value}".`);
	if (matches.length > 1) {
		throw new Error(`"${value}" is ambiguous; matches: ${matches.map((record) => `${record.name} (${record.runId})`).join(", ")}`);
	}
	return matches[0]!;
}

export function childrenOf(records: readonly AgentRecord[], parentRunId: string): AgentRecord[] {
	const result = records.filter((record) => record.parentRunId === parentRunId);
	result.sort(byStartedAt);
	return result;
}

/** Where work addressed to a failed node goes: climb past failed ancestors to
 * the nearest healthy record, or to the root session when none is left. */
export interface ForwardTarget {
	runId: string;
	record?: AgentRecord;
	/** Failed nodes the message passed through, starting at the target. */
	failed: AgentRecord[];
}

export function forwardTargetForFailed(records: readonly AgentRecord[], record: AgentRecord): ForwardTarget {
	const byId = new Map(records.map((item) => [item.runId, item]));
	const failed: AgentRecord[] = [];
	const visited = new Set<string>();
	let current: AgentRecord | undefined = record;
	while (current && current.status === "failed" && !visited.has(current.runId)) {
		visited.add(current.runId);
		failed.push(current);
		if (current.parentRunId === current.rootRunId) return { runId: current.rootRunId, failed };
		current = byId.get(current.parentRunId);
	}
	if (current && current.status !== "failed") return { runId: current.runId, record: current, failed };
	return { runId: record.rootRunId, failed };
}

/** Whether a sibling already carries this exact name. Terminal records count:
 * they still resolve by path, so a duplicate would turn every same-name
 * target ambiguous. Parent/child duplicates are fine (different paths). */
export function siblingNameTaken(records: readonly AgentRecord[], parentRunId: string, name: string): boolean {
	return records.some((record) => record.parentRunId === parentRunId && record.name === name);
}

/** Owner-side guard: skip recording when another writer saved since our last
 * publish. Our own settle already wrote this execution's terminal status, so
 * only a foreign updatedAt means a self-report or a newer execution owns the
 * record now — a stale monitor must not clobber it nor clear its pid. */
export function shouldSkipOwnerWrite(disk: AgentRecord, memory: AgentRecord): boolean {
	return disk.updatedAt !== memory.updatedAt;
}

/** First free sibling name: the desired name, else `name-2`, `name-3`, ...
 * Used for adoption names where failing is not an option. */
export function uniqueSiblingName(records: readonly AgentRecord[], parentRunId: string, desired: string): string {
	if (!siblingNameTaken(records, parentRunId, desired)) return desired;
	let counter = 2;
	while (siblingNameTaken(records, parentRunId, `${desired}-${counter}`)) counter++;
	return `${desired}-${counter}`;
}

export interface AgentPathContext {
	anchorRunId: string;
	rootRunId: string;
	target: string;
}

export interface ResolvedAgentTarget {
	runId: string;
	record?: AgentRecord;
}

function matchPathSegment(candidates: readonly AgentRecord[], segment: string, path: string): AgentRecord {
	const exact = candidates.filter(
		(record) => record.runId === segment || record.sessionId === segment || record.name === segment,
	);
	const matches = exact.length > 0 ? exact : candidates.filter((record) => record.runId.startsWith(segment));
	if (matches.length === 0) throw new Error(`No subagent matches "${segment}" in path "${path}".`);
	if (matches.length > 1) {
		throw new Error(`"${segment}" is ambiguous in path "${path}"; matches: ${matches.map((record) => `${record.name} (${record.runId})`).join(", ")}`);
	}
	return matches[0]!;
}

/**
 * Resolve a tree-wide target to a runId. Absolute paths start at the root
 * session (`/a/b`); relative paths start at the anchor (`me/child`, `..`,
 * `../../grandparent`, `./sibling`, `../sibling`). A bare name keeps the
 * legacy subtree search and falls back to siblings (`sibling` shortens
 * `../sibling`). The root session itself has no record, so paths that land
 * on it resolve to a bare runId. Targeting the anchor always throws.
 */
export function resolveAgentPath(records: readonly AgentRecord[], context: AgentPathContext): ResolvedAgentTarget {
	const value = context.target.trim();
	if (!value) throw new Error("Empty subagent path.");
	const byId = new Map(records.map((record) => [record.runId, record]));
	const nodeOf = (runId: string): ResolvedAgentTarget =>
		runId === context.rootRunId ? { runId } : { runId, record: byId.get(runId) };
	const finish = (runId: string): ResolvedAgentTarget => {
		if (runId === context.anchorRunId) throw new Error(`Cannot target this session itself ("${value}").`);
		return nodeOf(runId);
	};
	const stepUp = (current: string): string => {
		if (current === context.rootRunId) throw new Error(`Path "${value}" escapes above the root session.`);
		const record = byId.get(current);
		if (!record) throw new Error(`No subagent matches "${current}" in path "${value}".`);
		return record.parentRunId;
	};
	if (!value.includes("/")) {
		if (value === "me" || value === ".") return finish(context.anchorRunId);
		if (value === "..") return finish(stepUp(context.anchorRunId));
		try {
			const record = resolveAgentRecord(descendantsOf(records, context.anchorRunId), value);
			return finish(record.runId);
		} catch (error) {
			if (!/no subagent matches/i.test(String((error as Error)?.message ?? error))) throw error;
		}
		// Bare-name sibling sugar: `sibling` shortens `../sibling`.
		const anchor = byId.get(context.anchorRunId);
		if (!anchor) throw new Error(`No subagent matches "${value}".`);
		return finish(matchPathSegment(childrenOf(records, anchor.parentRunId), value, value).runId);
	}
	if (value !== "/" && (value.endsWith("/") || value.includes("//"))) {
		throw new Error(`Malformed subagent path "${value}".`);
	}
	if (value === "/") return finish(context.rootRunId);
	const absolute = value.startsWith("/");
	const segments = value.split("/").slice(absolute ? 1 : 0);
	let current = absolute ? context.rootRunId : context.anchorRunId;
	for (const segment of segments) {
		if (segment === ".") continue;
		if (segment === "me") current = context.anchorRunId;
		else if (segment === "..") current = stepUp(current);
		else current = matchPathSegment(childrenOf(records, current), segment, value).runId;
	}
	return finish(current);
}

export interface AgentMessageLog {
	from: string;
	mode: SubagentMessageMode;
	text: string;
	createdAt: string;
}

const MESSAGE_LOG_TEXT_CAP = 1000;

function messagesPath(agentDir: string, runId: string): string {
	return join(registryDir(agentDir), `${sanitizeRunId(runId)}.messages.json`);
}

/** Append-only audit of cross messages received by a run. Lock-free: one
 * JSON line per message (O_APPEND, atomic for small writes), so a busy
 * session's own record writes can never starve or time out a receipt.
 * Never touches the record JSON (owned by the parent process). */
export async function appendAgentMessage(
	agentDir: string,
	runId: string,
	message: { from: string; mode: SubagentMessageMode; text: string },
): Promise<void> {
	const entry: AgentMessageLog = {
		...message,
		mode: message.mode === "followUp" ? "followUp" : "steer",
		text: message.text.length <= MESSAGE_LOG_TEXT_CAP ? message.text : `${message.text.slice(0, MESSAGE_LOG_TEXT_CAP - 1)}…`,
		createdAt: new Date().toISOString(),
	};
	mkdirSync(registryDir(agentDir), { recursive: true, mode: 0o700 });
	appendFileSync(messagesPath(agentDir, runId), `${JSON.stringify(entry)}\n`, { encoding: "utf8", mode: 0o600 });
}

/** Read a run's cross-message audit log. Accepts the legacy whole-array
 * format, JSON-lines, and mixes of the two; corrupt lines are skipped
 * while valid entries are kept. Absent reads as empty. */
export function readAgentMessages(agentDir: string, runId: string): AgentMessageLog[] {
	let raw: string;
	try {
		raw = readFileSync(messagesPath(agentDir, runId), "utf8");
	} catch {
		return [];
	}
	const out: AgentMessageLog[] = [];
	const pushValue = (value: unknown) => {
		if (Array.isArray(value)) {
			for (const entry of value) if (isValidMessageLog(entry)) out.push(entry);
		} else if (isValidMessageLog(value)) out.push(value);
	};
	try {
		pushValue(JSON.parse(raw));
		if (out.length > 0 || raw.trimStart().startsWith("[")) return out;
	} catch {
		// Not a single blob: fall through to line parsing.
	}
	for (const line of raw.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			pushValue(JSON.parse(trimmed));
		} catch {
			// Corrupt line: skipped, valid entries kept.
		}
	}
	return out;
}

export function relativeDepths(records: readonly AgentRecord[], parentRunId: string): Map<string, number> {
	const depths = new Map<string, number>();
	const byParent = new Map<string, AgentRecord[]>();
	for (const record of records) {
		const list = byParent.get(record.parentRunId) ?? [];
		list.push(record);
		byParent.set(record.parentRunId, list);
	}
	const visited = new Set<string>([parentRunId]);
	const visit = (parent: string, depth: number) => {
		for (const child of byParent.get(parent) ?? []) {
			if (visited.has(child.runId)) continue;
			visited.add(child.runId);
			depths.set(child.runId, depth);
			visit(child.runId, depth + 1);
		}
	};
	visit(parentRunId, 0);
	return depths;
}
