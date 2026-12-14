import { createAssistantMessageEventStream, type Model, type ToolCall } from "@earendil-works/pi-ai";
import { bool, obj, str } from "@earendil-works/pi-schema";
import { describe, expect, it, vi } from "vitest";
import { runAgentLoop } from "../src/agent-loop.ts";
import { declareToolsForModel, parseToolControl } from "../src/tool-control.ts";
import { ToolJobManager } from "../src/tool-jobs.ts";
import type {
	AgentContext,
	AgentEvent,
	AgentLoopConfig,
	AgentMessage,
	AgentTool,
	AgentToolCallOutcome,
	AgentToolResult,
	ToolJobFileStore,
} from "../src/types.ts";

const noopControl = (name: string): AgentTool => ({
	name,
	label: name,
	description: name,
	parameters: obj({}),
	execute: async () => ({ content: [{ type: "text", text: name }], details: {} }),
});

function model() {
	return {
		id: "test-model",
		name: "Test",
		api: "unknown",
		provider: "test",
		baseUrl: "",
		reasoning: false,
		input: [],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 0,
		maxTokens: 0,
	} satisfies Model<any>;
}

function assistantWith(toolCalls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>) {
	return async () => {
		const stream = createAssistantMessageEventStream();
		queueMicrotask(() => {
			stream.push({
				type: "done",
				reason: "toolUse",
				message: {
					role: "assistant",
					content: toolCalls.map(
						(call): ToolCall => ({
							type: "toolCall",
							...call,
							arguments: call.arguments as ToolCall["arguments"],
						}),
					),
					api: "unknown",
					provider: "test",
					model: "test-model",
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "toolUse",
					timestamp: Date.now(),
				},
			});
		});
		return stream;
	};
}

async function runWithCalls(
	tools: AgentTool[],
	calls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>,
	options: {
		jobManager?: ToolJobManager;
		autoBackgroundAfterMs?: number;
		toolExecution?: AgentLoopConfig["toolExecution"];
		afterToolCall?: AgentLoopConfig["afterToolCall"];
		beforeToolCall?: AgentLoopConfig["beforeToolCall"];
	} = {},
): Promise<{ messages: AgentMessage[]; events: AgentEvent[] }> {
	let responseIndex = 0;
	const context: AgentContext = { messages: [], tools };
	const config: AgentLoopConfig = {
		model: model(),
		convertToLlm: (messages) => messages.filter((m) => m.role !== "system") as never,
		toolExecution: options.toolExecution,
		jobManager: options.jobManager,
		autoBackgroundAfterMs: options.autoBackgroundAfterMs,
		afterToolCall: options.afterToolCall,
		beforeToolCall: options.beforeToolCall,
	};
	const first = assistantWith(calls);
	const events: AgentEvent[] = [];
	const messages = await runAgentLoop(
		[{ role: "user", content: "go", timestamp: Date.now() }],
		context,
		config,
		async (event) => {
			events.push(event);
		},
		undefined,
		async () => {
			if (responseIndex++ === 0) return first();
			const stream = createAssistantMessageEventStream();
			queueMicrotask(() => {
				stream.push({
					type: "done",
					reason: "stop",
					message: {
						role: "assistant",
						content: [{ type: "text", text: "done" }],
						api: "unknown",
						provider: "test",
						model: "test-model",
						usage: {
							input: 0,
							output: 0,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 0,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
						stopReason: "stop",
						timestamp: Date.now(),
					},
				});
			});
			return stream;
		},
	);
	return { messages, events };
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

describe("tool job control and jobs", () => {
	it("normalizes missing and null blocking to unspecified and strips the reserved key", () => {
		expect(parseToolControl({ a: 1 })).toEqual({ args: { a: 1 }, blocking: null });
		expect(parseToolControl({ a: 1, blocking: null })).toEqual({ args: { a: 1 }, blocking: null });
		expect(parseToolControl({ a: 1, blocking: true })).toEqual({ args: { a: 1 }, blocking: true });
		expect(parseToolControl({ a: 1, blocking: false })).toEqual({ args: { a: 1 }, blocking: false });
		expect(() => parseToolControl({ blocking: "no" })).toThrow(/Invalid "blocking"/);
	});

	it("adds blocking only when both control tools are declared and rejects a reserved schema key", () => {
		const tool: AgentTool = {
			name: "t",
			label: "t",
			description: "t",
			parameters: obj({ value: str() }),
			execute: async () => ({ content: [], details: {} }),
		};
		expect(declareToolsForModel([tool], true)).toHaveLength(1);
		const declaredWithoutControls = declareToolsForModel([tool], true)[0];
		expect(
			"blocking" in (declaredWithoutControls.parameters as { properties: Record<string, unknown> }).properties,
		).toBe(false);
		const declared = declareToolsForModel([tool, noopControl("await_job"), noopControl("abort_job")], true)[0];
		expect((declared.parameters as { properties: { blocking: { type: string } } }).properties.blocking.type).toBe(
			"boolean",
		);
		const conflicting: AgentTool = {
			...tool,
			parameters: obj({ blocking: bool() }),
		};
		expect(() =>
			declareToolsForModel([conflicting, noopControl("await_job"), noopControl("abort_job")], true),
		).toThrow(/reserved parameter/);
	});

	it("returns a handle immediately for blocking:false and awaits the final result once", async () => {
		const gate = deferred<AgentToolResult<{ value: string }>>();
		let hookCalls = 0;
		let hookResult: AgentToolCallOutcome | undefined;
		const slow: AgentTool = {
			name: "slow",
			label: "slow",
			description: "slow",
			parameters: obj({ value: str() }),
			execute: async () => gate.promise,
		};
		const manager = new ToolJobManager();
		const jobEvents: string[] = [];
		manager.subscribe((event) => {
			jobEvents.push(event.type);
		});
		const { messages, events } = await runWithCalls(
			[slow, noopControl("await_job"), noopControl("abort_job")],
			[{ id: "call-1", name: "slow", arguments: { value: "x", blocking: false } }],
			{
				jobManager: manager,
				autoBackgroundAfterMs: 10_000,
				afterToolCall: async (context) => {
					hookCalls++;
					hookResult = { toolCall: context.toolCall, result: context.result, isError: context.isError };
					return undefined;
				},
			},
		);
		const toolResult = messages.find((m) => m.role === "toolResult");
		expect(
			toolResult?.role === "toolResult"
				? toolResult.content.map((c) => (c.type === "text" ? c.text : "")).join("")
				: "",
		).toContain("job");
		expect(events.some((e) => e.type === "tool_execution_end" && e.toolCallId === "call-1")).toBe(true);
		expect(hookCalls).toBe(0);
		expect(jobEvents).toEqual(["job_started"]);
		const job = manager.list()[0];
		expect(job?.status).toBe("running");
		const waiting = manager.waitForJob(job!.id, { timeoutMs: 20 });
		await expect(waiting).resolves.toMatchObject({ kind: "running" });

		gate.resolve({ content: [{ type: "text", text: "finished" }], details: { value: "done" } });
		await vi.waitFor(() => expect(manager.get(job!.id)?.status).toBe("completed"));
		expect(hookCalls).toBe(1);
		expect(hookResult?.result.details).toEqual({ value: "done" });
		const settled = await manager.waitForJob(job!.id);
		expect(settled.kind === "settled" ? settled.outcome.result.content[0] : undefined).toEqual({
			type: "text",
			text: "finished",
		});
		expect(jobEvents).toEqual(["job_started", "job_finished"]);
	});

	it("auto-detaches after the delay and still finalizes the hook once", async () => {
		const gate = deferred<AgentToolResult<undefined>>();
		let hookCalls = 0;
		let hookBlocking: unknown;
		const slow: AgentTool = {
			name: "slow",
			label: "slow",
			description: "slow",
			parameters: obj({ value: str() }),
			execute: async () => gate.promise,
		};
		const manager = new ToolJobManager();
		const { messages } = await runWithCalls(
			[slow, noopControl("await_job"), noopControl("abort_job")],
			[{ id: "call-1", name: "slow", arguments: { value: "x" } }],
			{
				jobManager: manager,
				autoBackgroundAfterMs: 15,
				afterToolCall: async (context) => {
					hookCalls++;
					hookBlocking = context.blocking;
					return undefined;
				},
			},
		);
		const toolResult = messages.find((m) => m.role === "toolResult");
		const text =
			toolResult?.role === "toolResult"
				? toolResult.content.map((c) => (c.type === "text" ? c.text : "")).join("")
				: "";
		expect(text).toContain("moved to background");
		expect(hookCalls).toBe(0);
		const job = manager.list()[0]!;
		expect(job.blocking).toBeNull();
		gate.resolve({ content: [{ type: "text", text: "done" }], details: undefined });
		await vi.waitFor(() => expect(manager.get(job.id)?.status).toBe("completed"));
		expect(hookCalls).toBe(1);
		expect(hookBlocking).toBeNull();
	});

	it("keeps blocking:true calls attached until completion and never auto-detaches", async () => {
		let hookBlocking: unknown;
		let hookJobId: string | undefined;
		const slow: AgentTool = {
			name: "slow",
			label: "slow",
			description: "slow",
			parameters: obj({ value: str() }),
			execute: async () => {
				await new Promise((resolve) => setTimeout(resolve, 35));
				return { content: [{ type: "text", text: "actual" }], details: {} };
			},
		};
		const manager = new ToolJobManager();
		const { messages } = await runWithCalls(
			[slow, noopControl("await_job"), noopControl("abort_job")],
			[{ id: "call-1", name: "slow", arguments: { value: "x", blocking: true } }],
			{
				jobManager: manager,
				autoBackgroundAfterMs: 10,
				afterToolCall: async (context) => {
					hookBlocking = context.blocking;
					hookJobId = context.jobId;
					return undefined;
				},
			},
		);
		const toolResult = messages.find((m) => m.role === "toolResult");
		const text =
			toolResult?.role === "toolResult"
				? toolResult.content.map((c) => (c.type === "text" ? c.text : "")).join("")
				: "";
		expect(text).toBe("actual");
		expect(hookBlocking).toBe(true);
		expect(hookJobId).toBeTruthy();
		expect(manager.list()).toEqual([]);
	});

	it("abort_job cancels a running job and reports cancellation", async () => {
		let aborted = false;
		const slow: AgentTool = {
			name: "slow",
			label: "slow",
			description: "slow",
			parameters: obj({ value: str() }),
			execute: async (_id, _params, signal) => {
				await new Promise<void>((resolve) => {
					signal?.addEventListener("abort", () => {
						aborted = true;
						resolve();
					});
				});
				throw new Error("aborted");
			},
		};
		const manager = new ToolJobManager();
		await runWithCalls(
			[slow, noopControl("await_job"), noopControl("abort_job")],
			[{ id: "call-1", name: "slow", arguments: { value: "x", blocking: false } }],
			{
				jobManager: manager,
				autoBackgroundAfterMs: 10_000,
			},
		);
		const job = manager.list()[0]!;
		const cancelled = await manager.cancelJob(job.id, { timeoutMs: 1000 });
		expect(aborted).toBe(true);
		expect(cancelled.kind).toBe("finished");
		expect(cancelled.kind === "finished" ? cancelled.job.status : undefined).toBe("cancelled");
		const settled = await manager.waitForJob(job.id);
		expect(settled.kind === "settled" ? settled.outcome.isError : undefined).toBe(true);
	});

	it("reset cancels exposed jobs, clears the registry, and suppresses late hooks", async () => {
		const gate = deferred<AgentToolResult<undefined>>();
		let hookCalls = 0;
		const slow: AgentTool = {
			name: "slow",
			label: "slow",
			description: "slow",
			parameters: obj({ value: str() }),
			execute: async () => gate.promise,
		};
		const manager = new ToolJobManager();
		await runWithCalls(
			[slow, noopControl("await_job"), noopControl("abort_job")],
			[{ id: "call-1", name: "slow", arguments: { value: "x", blocking: false } }],
			{
				jobManager: manager,
				autoBackgroundAfterMs: 10_000,
				afterToolCall: async () => {
					hookCalls++;
					return undefined;
				},
			},
		);
		const job = manager.list()[0]!;
		manager.reset();
		expect(manager.list()).toEqual([]);
		const waiting = await manager.waitForJob(job.id);
		expect(waiting).toMatchObject({ kind: "unknown", jobId: job.id });
		gate.resolve({ content: [], details: undefined });
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(hookCalls).toBe(0);
	});

	it("uses a file store for exposed jobs and closes logs on completion", async () => {
		let closed = false;
		const fileStore: ToolJobFileStore = {
			async createJobFiles() {
				return {
					id: "jtest-1",
					files: {
						directory: "/tmp/fake",
						inputPath: "/tmp/fake/input.json",
						stdoutPath: "/tmp/fake/stdout.log",
						stderrPath: "/tmp/fake/stderr.log",
					},
					write: () => {},
					close: async () => {
						closed = true;
						return undefined;
					},
					discard: async () => {},
				};
			},
		};
		const gate = deferred<AgentToolResult<undefined>>();
		const slow: AgentTool = {
			name: "slow",
			label: "slow",
			description: "slow",
			parameters: obj({ value: str() }),
			execute: async () => gate.promise,
		};
		const manager = new ToolJobManager({ fileStore });
		await runWithCalls(
			[slow, noopControl("await_job"), noopControl("abort_job")],
			[{ id: "call-1", name: "slow", arguments: { value: "x", blocking: false } }],
			{
				jobManager: manager,
				autoBackgroundAfterMs: 50,
			},
		);
		const job = manager.list()[0]!;
		expect(job.id).toBe("jtest-1");
		expect(job.files?.stdoutPath).toBe("/tmp/fake/stdout.log");
		gate.resolve({ content: [], details: undefined });
		await vi.waitFor(() => expect(manager.get(job.id)?.status).toBe("completed"));
		expect(closed).toBe(true);
	});
});
