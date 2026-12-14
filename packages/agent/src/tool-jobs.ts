/**
 * In-memory background tool jobs: ids, auto-detach, abort control, retained results,
 * and log-file hooks. The core is browser-safe; apps provide job file storage.
 */

import { ABORT_JOB_TOOL_NAME, AWAIT_JOB_TOOL_NAME } from "./tool-control.ts";
import type {
	AgentToolCall,
	AgentToolCallOutcome,
	AgentToolJobContext,
	AgentToolResult,
	ToolCallBlocking,
	ToolJobAbortResult,
	ToolJobEvent,
	ToolJobFileHandle,
	ToolJobFileStore,
	ToolJobFiles,
	ToolJobInfo,
	ToolJobStatus,
	ToolJobStream,
	ToolJobWaitResult,
} from "./types.ts";

/** Use the same public job status union internally. */
type JobStatus = ToolJobStatus;

const DEFAULT_JOB_PREFIX_CHARS = 4;

export function validateAutoBackgroundAfterMs(value: number): number {
	if (!Number.isFinite(value) || value < 0) {
		throw new Error("autoBackgroundAfterMs must be a finite number >= 0");
	}
	return value;
}

export interface ToolJobRawOutcome {
	result: AgentToolResult<any>;
	isError: boolean;
	durationMs: number;
}

export interface ToolJobSpec {
	toolCall: AgentToolCall;
	/** Validated arguments without the reserved control property. */
	args: unknown;
	blocking: ToolCallBlocking;
	runSignal?: AbortSignal;
	autoBackgroundAfterMs: number;
	execute(input: {
		signal: AbortSignal;
		job: AgentToolJobContext;
		onUpdate: (partialResult: AgentToolResult<any>) => Promise<void> | void;
	}): Promise<ToolJobRawOutcome>;
	finalize(
		raw: ToolJobRawOutcome,
		input: { signal: AbortSignal; jobId: string; blocking: ToolCallBlocking },
	): Promise<AgentToolCallOutcome>;
	onModelUpdate(partialResult: AgentToolResult<any>): Promise<void> | void;
}

export type ManagedToolJobResult =
	| { kind: "completed"; outcome: AgentToolCallOutcome }
	| { kind: "background"; job: ToolJobInfo; result: AgentToolResult<any> };

interface PendingWrite {
	stream: ToolJobStream;
	data: Uint8Array;
}

interface JobRecord {
	readonly spec: ToolJobSpec;
	readonly blocking: ToolCallBlocking;
	id: string;
	status: JobStatus;
	readonly startedAt: number;
	finishedAt?: number;
	durationMs?: number;
	readonly controller: AbortController;
	exposed: boolean;
	suppressed: boolean;
	cancelRequested: boolean;
	preventExposure: boolean;
	internalOutcomeReady: boolean;
	modelResolved: boolean;
	terminal: boolean;
	resolveModel?: (result: ManagedToolJobResult) => void;
	filesPromise?: Promise<ToolJobFileHandle | undefined>;
	fileHandle?: ToolJobFileHandle;
	filesError?: string;
	pendingWrites: PendingWrite[];
	discarded: boolean;
	outcome?: AgentToolCallOutcome;
	waiters: Set<() => void>;
	eventQueue: Promise<void>;
	jobContext?: AgentToolJobContext;
	timer?: ReturnType<typeof setTimeout>;
	unlinkRunSignal?: () => void;
}

export interface ToolJobManagerOptions {
	fileStore?: ToolJobFileStore;
	onError?: (error: unknown, event?: ToolJobEvent) => void;
}

function isoNow(): number {
	return Date.now();
}

function randomPrefix(): string {
	const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
	if (typeof globalThis.crypto?.getRandomValues === "function") {
		const bytes = new Uint8Array(DEFAULT_JOB_PREFIX_CHARS);
		globalThis.crypto.getRandomValues(bytes);
		let value = "j";
		for (const byte of bytes) value += alphabet[byte % alphabet.length];
		return value;
	}
	let value = "j";
	for (let i = 0; i < DEFAULT_JOB_PREFIX_CHARS; i++) {
		value += alphabet[Math.floor(Math.random() * alphabet.length)];
	}
	return value;
}

function formatDelay(delayMs: number): string {
	if (delayMs < 1000) return `${delayMs} milliseconds`;
	const seconds = delayMs / 1000;
	return `${Number.isInteger(seconds) ? seconds : Number(seconds.toFixed(2))} seconds`;
}

function cancelledResult(message: string): AgentToolResult<any> {
	return { content: [{ type: "text", text: message }], details: {} };
}

function createHandleResult(record: JobRecord, delayMs: number): AgentToolResult<any> {
	const id = record.id;
	const intro =
		record.blocking === null
			? `Job ${id} moved to background after ${formatDelay(delayMs)} because it was still running.`
			: `Job ${id} started in the background.`;
	const lines = [intro, `Tool: ${record.spec.toolCall.name}`];
	const files = record.fileHandle?.files;
	if (files) {
		lines.push(`Logs: ${files.directory}`);
		lines.push(`  stdout: ${files.stdoutPath}`);
		lines.push(`  stderr: ${files.stderrPath}`);
		lines.push(`  input: ${files.inputPath}`);
	} else if (record.filesError) {
		lines.push(`Logs unavailable: ${record.filesError}`);
	}
	lines.push(
		`Output and errors arrive automatically. Use ${AWAIT_JOB_TOOL_NAME} with job_id "${id}" only to pause until it settles, ${ABORT_JOB_TOOL_NAME} to cancel it, or read the logs while it runs.`,
	);
	return {
		content: [{ type: "text", text: lines.join("\n") }],
		details: {
			jobHandle: true,
			jobId: id,
			toolName: record.spec.toolCall.name,
			status: record.status,
			blocking: record.blocking,
			...(files ? { files } : {}),
			...(record.filesError ? { filesError: record.filesError } : {}),
		},
	};
}

export class ToolJobManager {
	private readonly records = new Map<string, JobRecord>();
	private readonly activeRecords = new Set<JobRecord>();
	private readonly listeners = new Set<(event: ToolJobEvent) => Promise<void> | void>();
	/** Tool calls currently managed by a job, used to give tools their job context. */
	private readonly contextsByToolCallId = new Map<string, AgentToolJobContext>();
	private readonly fileStore?: ToolJobFileStore;
	private readonly onError?: (error: unknown, event?: ToolJobEvent) => void;
	private readonly prefix: string;
	private counter = 0;
	private disposed = false;
	private generation = 0;

	constructor(options: ToolJobManagerOptions = {}) {
		this.fileStore = options.fileStore;
		this.onError = options.onError;
		this.prefix = randomPrefix();
	}

	/** Subscribe to background job lifecycle events. Returns an unsubscribe function. */
	subscribe(listener: (event: ToolJobEvent) => Promise<void> | void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	/** All currently known (exposed) jobs, in creation order. */
	list(): ToolJobInfo[] {
		return [...this.records.values()].map((record) => this.snapshot(record));
	}

	/** Job context for the model tool call currently executing, if any. */
	getJobContext(toolCallId: string): AgentToolJobContext | undefined {
		return this.contextsByToolCallId.get(toolCallId);
	}

	/** Snapshot of one exposed job, if it exists. */
	get(jobId: string): ToolJobInfo | undefined {
		const record = this.records.get(jobId);
		return record ? this.snapshot(record) : undefined;
	}

	/**
	 * Run a prepared tool call as a job and return its model-facing outcome: either the actual
	 * result, or a background handle. Auto-detach races actual finalization against the timer.
	 */
	async runJob(spec: ToolJobSpec): Promise<ManagedToolJobResult> {
		if (this.disposed) throw new Error("Agent job manager is disposed");
		const delayMs = validateAutoBackgroundAfterMs(spec.autoBackgroundAfterMs);
		const record = this.createRecord(spec);
		const generation = this.generation;

		if (record.blocking === false) {
			await this.ensureFileHandle(record);
			if (record.suppressed || this.generation !== generation) {
				await this.cleanupUnusedFiles(record);
				return { kind: "completed", outcome: this.cancelledOutcome(record, "Job cancelled") };
			}
			record.exposed = true;
			this.records.set(record.id, record);
			await this.enqueueEvent(record, { type: "job_started", job: this.snapshot(record) });
			if (record.suppressed || this.generation !== generation) {
				await this.cleanupUnusedFiles(record);
				return { kind: "completed", outcome: this.cancelledOutcome(record, "Job cancelled") };
			}
			const result = createHandleResult(record, delayMs);
			this.startExecution(record);
			return { kind: "background", job: this.snapshot(record), result };
		}

		let resolveModel: (result: ManagedToolJobResult) => void = () => {};
		const modelPromise = new Promise<ManagedToolJobResult>((resolve) => {
			resolveModel = resolve;
		});
		record.resolveModel = resolveModel;
		record.unlinkRunSignal = this.linkRunSignal(record, spec.runSignal);

		if (record.blocking === null && delayMs > 0) {
			// The timer starts when execution begins, not while preflight or queueing runs.
			record.timer = setTimeout(() => {
				record.timer = undefined;
				void this.promote(record, delayMs);
			}, delayMs);
			this.startExecution(record);
			return modelPromise;
		}

		this.startExecution(record);
		return modelPromise;
	}

	private createRecord(spec: ToolJobSpec): JobRecord {
		this.counter++;
		const record: JobRecord = {
			spec,
			blocking: spec.blocking,
			id: `${this.prefix}-${this.counter}`,
			status: "running",
			startedAt: isoNow(),
			controller: new AbortController(),
			exposed: false,
			suppressed: false,
			cancelRequested: false,
			preventExposure: false,
			internalOutcomeReady: false,
			modelResolved: false,
			terminal: false,
			pendingWrites: [],
			discarded: false,
			waiters: new Set(),
			eventQueue: Promise.resolve(),
		};
		this.activeRecords.add(record);
		return record;
	}

	private linkRunSignal(record: JobRecord, signal: AbortSignal | undefined): (() => void) | undefined {
		if (!signal) return undefined;
		const onAbort = () => {
			record.preventExposure = true;
			record.controller.abort();
		};
		if (signal.aborted) {
			onAbort();
			return undefined;
		}
		signal.addEventListener("abort", onAbort, { once: true });
		return () => signal.removeEventListener("abort", onAbort);
	}

	private unlinkRunSignal(record: JobRecord): void {
		record.unlinkRunSignal?.();
		record.unlinkRunSignal = undefined;
	}

	private clearTimer(record: JobRecord): void {
		if (record.timer !== undefined) {
			clearTimeout(record.timer);
			record.timer = undefined;
		}
	}

	private startExecution(record: JobRecord): void {
		const jobContext: AgentToolJobContext = {
			get id() {
				return record.id;
			},
			get attached() {
				return !record.exposed;
			},
			ensureFiles: async () => (await this.ensureFileHandle(record))?.files,
			writeOutput: (stream, data) => {
				if (record.blocking === true || record.suppressed || record.discarded) return;
				if (record.fileHandle === undefined) {
					record.pendingWrites.push({ stream, data: Uint8Array.from(data) });
					void this.ensureFileHandle(record);
					return;
				}
				record.fileHandle.write(stream, data);
			},
		};
		record.jobContext = jobContext;
		this.contextsByToolCallId.set(record.spec.toolCall.id, jobContext);
		const onUpdate = (partialResult: AgentToolResult<any>): Promise<void> | void => {
			if (record.suppressed) return;
			if (record.exposed) {
				return this.enqueueEvent(record, {
					type: "job_update",
					job: this.snapshot(record),
					partialResult,
				});
			}
			return record.spec.onModelUpdate(partialResult);
		};
		void (async () => {
			let raw: ToolJobRawOutcome;
			try {
				raw = await record.spec.execute({
					signal: record.controller.signal,
					job: jobContext,
					onUpdate,
				});
			} catch (error) {
				raw = {
					result: {
						content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
						details: {},
					},
					isError: true,
					durationMs: Math.max(0, isoNow() - record.startedAt),
				};
			}
			record.durationMs = raw.durationMs;
			await this.finishRaw(record, raw);
		})();
	}

	private async finishRaw(record: JobRecord, raw: ToolJobRawOutcome): Promise<void> {
		this.clearTimer(record);
		this.unlinkRunSignal(record);
		if (record.suppressed) {
			const outcome: AgentToolCallOutcome = {
				toolCall: record.spec.toolCall,
				result: {
					content: [{ type: "text", text: "Job cancelled" }],
					details: {},
				},
				isError: true,
				durationMs: raw.durationMs,
			};
			record.outcome = outcome;
			record.internalOutcomeReady = true;
			record.status = "cancelled";
			record.finishedAt = isoNow();
			if (record.exposed) await this.closeFiles(record);
			else await this.cleanupUnusedFiles(record);
			record.terminal = true;
			this.resolveModel(record, { kind: "completed", outcome });
			this.notifyWaiters(record);
			this.activeRecords.delete(record);
			this.releaseJobContext(record);
			return;
		}

		const cancelled = record.cancelRequested;
		const rawForFinalize: ToolJobRawOutcome = cancelled
			? {
					result: cancelledResult("Job was cancelled"),
					isError: true,
					durationMs: raw.durationMs,
				}
			: raw;
		let outcome: AgentToolCallOutcome;
		try {
			outcome = await record.spec.finalize(rawForFinalize, {
				signal: record.controller.signal,
				jobId: record.id,
				blocking: record.blocking,
			});
		} catch (error) {
			outcome = {
				toolCall: record.spec.toolCall,
				result:
					rawForFinalize.result.content.length > 0
						? rawForFinalize.result
						: {
								content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
								details: {},
							},
				isError: true,
				durationMs: rawForFinalize.durationMs,
			};
		}
		if (record.suppressed) {
			// The session was replaced while finalization hooks ran; do not publish stale events.
			record.outcome = outcome;
			record.internalOutcomeReady = true;
			record.status = "cancelled";
			record.finishedAt = isoNow();
			if (record.exposed) await this.closeFiles(record);
			else await this.cleanupUnusedFiles(record);
			record.terminal = true;
			this.resolveModel(record, { kind: "completed", outcome });
			this.notifyWaiters(record);
			this.activeRecords.delete(record);
			this.releaseJobContext(record);
			return;
		}

		record.outcome = outcome;
		record.internalOutcomeReady = true;
		record.status = cancelled ? "cancelled" : "completed";
		record.finishedAt = isoNow();
		record.durationMs = outcome.durationMs ?? raw.durationMs;

		if (record.exposed) {
			await this.closeFiles(record);
			await this.enqueueEvent(record, {
				type: "job_finished",
				job: this.snapshot(record),
				result: outcome.result,
				isError: outcome.isError,
			});
			record.terminal = true;
			this.notifyWaiters(record);
			this.activeRecords.delete(record);
			this.releaseJobContext(record);
			return;
		}

		await this.cleanupUnusedFiles(record);
		record.terminal = true;
		this.resolveModel(record, { kind: "completed", outcome });
		this.activeRecords.delete(record);
		this.releaseJobContext(record);
	}

	private resolveModel(record: JobRecord, result: ManagedToolJobResult): void {
		if (record.modelResolved) return;
		record.modelResolved = true;
		record.resolveModel?.(result);
	}

	private async promote(record: JobRecord, delayMs: number): Promise<void> {
		if (
			record.exposed ||
			record.internalOutcomeReady ||
			record.suppressed ||
			record.preventExposure ||
			record.modelResolved
		) {
			if (!record.exposed) await this.cleanupUnusedFiles(record);
			return;
		}
		await this.ensureFileHandle(record);
		if (
			record.exposed ||
			record.internalOutcomeReady ||
			record.suppressed ||
			record.preventExposure ||
			record.modelResolved
		) {
			if (!record.exposed) await this.cleanupUnusedFiles(record);
			return;
		}
		// Commit synchronously after the last await so completion and promotion have one winner.
		record.exposed = true;
		this.clearTimer(record);
		this.unlinkRunSignal(record);
		this.records.set(record.id, record);
		const result = createHandleResult(record, delayMs);
		await this.enqueueEvent(record, { type: "job_started", job: this.snapshot(record) });
		if (record.suppressed || record.modelResolved) return;
		this.resolveModel(record, { kind: "background", job: this.snapshot(record), result });
	}

	private async ensureFileHandle(record: JobRecord): Promise<ToolJobFileHandle | undefined> {
		if (record.blocking === true || record.suppressed || record.discarded || !this.fileStore) {
			record.pendingWrites.length = 0;
			return undefined;
		}
		if (!record.filesPromise) {
			record.filesPromise = (async () => {
				try {
					const handle = await this.fileStore!.createJobFiles({
						suggestedId: record.id,
						toolCallId: record.spec.toolCall.id,
						toolName: record.spec.toolCall.name,
						args: record.spec.args,
						blocking: record.blocking,
					});
					if (record.suppressed) {
						await handle.discard();
						return undefined;
					}
					record.id = handle.id;
					record.fileHandle = handle;
					for (const pending of record.pendingWrites.splice(0)) {
						handle.write(pending.stream, pending.data);
					}
					return handle;
				} catch (error) {
					record.filesError = error instanceof Error ? error.message : String(error);
					record.pendingWrites.length = 0;
					return undefined;
				}
			})();
		}
		return record.filesPromise;
	}

	private async closeFiles(record: JobRecord): Promise<void> {
		const handle = record.fileHandle;
		if (!handle) return;
		const error = await handle.close();
		if (error && !record.filesError) {
			record.filesError = error;
		}
	}

	private async cleanupUnusedFiles(record: JobRecord): Promise<void> {
		if (record.exposed || record.discarded) return;
		record.discarded = true;
		const handle = record.fileHandle ?? (record.filesPromise ? await record.filesPromise : undefined);
		record.fileHandle = undefined;
		if (handle) await handle.discard();
	}

	private snapshot(record: JobRecord): ToolJobInfo {
		const files: ToolJobFiles | undefined = record.fileHandle?.files;
		return {
			id: record.id,
			toolCallId: record.spec.toolCall.id,
			toolName: record.spec.toolCall.name,
			status: record.status,
			blocking: record.blocking,
			startedAt: record.startedAt,
			...(record.finishedAt === undefined ? {} : { finishedAt: record.finishedAt }),
			...(record.durationMs === undefined ? {} : { durationMs: record.durationMs }),
			...(files ? { files } : {}),
			...(record.filesError ? { filesError: record.filesError } : {}),
		};
	}

	private async enqueueEvent(record: JobRecord, event: ToolJobEvent): Promise<void> {
		record.eventQueue = record.eventQueue.then(async () => {
			if (record.suppressed) return;
			await this.emitEvent(event);
		});
		await record.eventQueue;
	}

	private async emitEvent(event: ToolJobEvent): Promise<void> {
		for (const listener of this.listeners) {
			try {
				await listener(event);
			} catch (error) {
				if (this.onError) this.onError(error, event);
				else console.error("Background job event listener failed:", error);
			}
		}
	}

	private releaseJobContext(record: JobRecord): void {
		if (record.jobContext && this.contextsByToolCallId.get(record.spec.toolCall.id) === record.jobContext) {
			this.contextsByToolCallId.delete(record.spec.toolCall.id);
		}
	}

	private notifyWaiters(record: JobRecord): void {
		for (const waiter of [...record.waiters]) waiter();
	}

	private terminalResult(record: JobRecord): ToolJobWaitResult | undefined {
		if (record.terminal && (record.status === "completed" || record.status === "cancelled") && record.outcome) {
			return {
				kind: "settled",
				job: this.snapshot(record),
				outcome: { result: record.outcome.result, isError: record.outcome.isError },
			};
		}
		return undefined;
	}

	/** Wait for a job's final result, or return "running" at the timeout. Caller abort only stops waiting. */
	waitForJob(jobId: string, options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<ToolJobWaitResult> {
		const record = this.records.get(jobId);
		if (!record) return Promise.resolve({ kind: "unknown", jobId });
		const terminal = this.terminalResult(record);
		if (terminal) return Promise.resolve(terminal);
		if (options.signal?.aborted) return Promise.reject(new Error("Operation aborted"));
		return new Promise((resolve, reject) => {
			let done = false;
			let timer: ReturnType<typeof setTimeout> | undefined;
			const finish = () => {
				if (done) return;
				done = true;
				cleanup();
				resolve(this.terminalResult(record) ?? { kind: "running", job: this.snapshot(record) });
			};
			const onAbort = () => {
				if (done) return;
				done = true;
				cleanup();
				reject(new Error("Operation aborted"));
			};
			const cleanup = () => {
				record.waiters.delete(finish);
				if (timer !== undefined) clearTimeout(timer);
				options.signal?.removeEventListener("abort", onAbort);
			};
			record.waiters.add(finish);
			options.signal?.addEventListener("abort", onAbort, { once: true });
			if (options.timeoutMs !== undefined) {
				timer = setTimeout(finish, options.timeoutMs);
			}
		});
	}

	/** Request cancellation and wait up to the timeout for the job to settle. */
	cancelJob(jobId: string, options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<ToolJobAbortResult> {
		const record = this.records.get(jobId);
		if (!record) return Promise.resolve({ kind: "unknown", jobId });
		if (options.signal?.aborted) return Promise.reject(new Error("Operation aborted"));
		if (record.terminal && (record.status === "completed" || record.status === "cancelled")) {
			return Promise.resolve({ kind: "finished", job: this.snapshot(record) });
		}
		if (record.status === "completed" || record.status === "cancelled") {
			// Finalization hooks or job_finished listeners are still settling; wait for the final snapshot.
			return this.waitForJob(jobId, options).then((result) =>
				result.kind === "settled"
					? { kind: "finished" as const, job: result.job }
					: { kind: "finished" as const, job: this.snapshot(record) },
			);
		}
		if (!record.cancelRequested) {
			record.cancelRequested = true;
			if (record.status !== "cancelling") {
				record.status = "cancelling";
				void this.enqueueEvent(record, { type: "job_update", job: this.snapshot(record) });
			}
			record.controller.abort();
		}
		return new Promise((resolve, reject) => {
			let done = false;
			let timer: ReturnType<typeof setTimeout> | undefined;
			const finish = () => {
				if (done) return;
				done = true;
				cleanup();
				const terminal = this.terminalResult(record);
				if (terminal?.kind === "settled") {
					resolve({ kind: "finished", job: terminal.job });
				} else {
					resolve({ kind: "cancelling", job: this.snapshot(record) });
				}
			};
			const onAbort = () => {
				if (done) return;
				done = true;
				cleanup();
				reject(new Error("Operation aborted"));
			};
			const cleanup = () => {
				record.waiters.delete(finish);
				if (timer !== undefined) clearTimeout(timer);
				options.signal?.removeEventListener("abort", onAbort);
			};
			record.waiters.add(finish);
			options.signal?.addEventListener("abort", onAbort, { once: true });
			if (options.timeoutMs !== undefined) {
				timer = setTimeout(finish, options.timeoutMs);
			}
		});
	}

	private cancelledOutcome(record: JobRecord, message: string): AgentToolCallOutcome {
		return {
			toolCall: record.spec.toolCall,
			result: cancelledResult(message),
			isError: true,
			durationMs: Math.max(0, isoNow() - record.startedAt),
		};
	}

	private suppressAll(): void {
		this.generation++;
		const records = [...this.activeRecords];
		this.activeRecords.clear();
		// The registry also owns logs of jobs that have already settled.
		for (const record of this.records.values()) void record.fileHandle?.discard();
		this.records.clear();
		this.contextsByToolCallId.clear();
		for (const record of records) {
			record.suppressed = true;
			this.clearTimer(record);
			this.unlinkRunSignal(record);
			record.controller.abort();
			record.status = "cancelled";
			record.finishedAt = record.finishedAt ?? isoNow();
			if (!record.outcome) {
				record.outcome = this.cancelledOutcome(record, "Job cancelled");
			}
			record.internalOutcomeReady = true;
			record.terminal = true;
			if (record.exposed) this.notifyWaiters(record);
			else void this.cleanupUnusedFiles(record);
			this.resolveModel(record, { kind: "completed", outcome: record.outcome });
		}
	}

	/** Cancel all jobs and clear the registry, keeping the manager usable for future runs. */
	reset(): void {
		this.suppressAll();
	}

	/** Cancel all jobs and permanently disable this manager. */
	dispose(): void {
		this.disposed = true;
		this.suppressAll();
		this.listeners.clear();
	}
}
