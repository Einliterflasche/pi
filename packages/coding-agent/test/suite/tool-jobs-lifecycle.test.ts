import { existsSync, readFileSync, rmSync } from "node:fs";
import { fauxAssistantMessage, fauxToolCall, getCurrentTools, type TranscriptContext } from "@earendil-works/pi-ai";
import { getJsonSchemaToolParameters } from "@earendil-works/pi-ai/api/constrained-sampling";
import type { ToolResultMessage } from "@earendil-works/pi-ai/compat";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentToolResult, ExtensionAPI, ToolDefinition } from "../../src/index.ts";
import { createHarness, getMessageText, getToolResult, type Harness } from "./harness.ts";

function textOf(result: ToolResultMessage): string {
	return result.content
		.filter((part) => part.type === "text")
		.map((part) => part.text)
		.join("");
}

function jobOutput(harness: Harness): string {
	const reports = harness.session.messages.filter(
		(message) => message.role === "custom" && message.customType === "job_result",
	);
	expect(reports).toHaveLength(1);
	return getMessageText(reports[0]);
}

function lastJobHandleText(context: TranscriptContext): string {
	for (let i = context.messages.length - 1; i >= 0; i--) {
		const message = context.messages[i];
		if (message.role !== "toolResult") continue;
		const text = message.content
			.filter((part) => part.type === "text")
			.map((part) => part.text)
			.join("");
		if (/Job j[a-z0-9-]+\b/.test(text)) return text;
	}
	throw new Error("No background job handle in transcript");
}

function parseJobHandle(text: string): { id: string; logDir?: string } {
	const idMatch = text.match(/Job (j[a-z0-9-]+)/);
	if (!idMatch) throw new Error(`No job id in: ${text}`);
	const logMatch = text.match(/Logs: ([^\n]+)/);
	return { id: idMatch[1], ...(logMatch ? { logDir: logMatch[1] } : {}) };
}

function valueRecord(value: unknown): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Expected an object");
	return value as Record<string, unknown>;
}

function jobDirectories(harness: Harness): string[] {
	const directories = new Set<string>();
	for (const event of harness.events) {
		if (event.type === "job_started") {
			const dir = valueRecord(event.job.files ?? {}).directory;
			if (typeof dir === "string") directories.add(dir);
		}
	}
	for (const message of harness.session.messages) {
		if (message.role !== "toolResult") continue;
		const files = valueRecord(message.details ?? {}).files;
		if (typeof files !== "object" || files === null) continue;
		const directory = valueRecord(files).directory;
		if (typeof directory === "string") directories.add(directory);
	}
	return [...directories];
}

const USAGE = {
	input: 10,
	output: 2,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 12,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

describe("background tool jobs end to end", () => {
	const harnesses: Harness[] = [];
	const extraCleanups: Array<() => Promise<void> | void> = [];

	afterEach(async () => {
		while (extraCleanups.length > 0) await extraCleanups.pop()?.();
		while (harnesses.length > 0) {
			const harness = harnesses.pop()!;
			for (const directory of jobDirectories(harness)) {
				rmSync(directory, { recursive: true, force: true });
			}
			harness.cleanup();
		}
	});

	it("keeps a detached job across idle and run abort, then awaits its nested result between turns", async () => {
		let releaseParent!: () => void;
		const parentGate = new Promise<void>((resolve) => {
			releaseParent = resolve;
		});
		let resolveHoldStarted!: () => void;
		const holdStarted = new Promise<void>((resolve) => {
			resolveHoldStarted = resolve;
		});
		let holdAborted = false;
		let runToolsExecutions = 0;
		const toolCallEvents: Array<{ tool: string; blocking?: boolean | null }> = [];
		const toolResultEvents: Array<{
			tool: string;
			blocking?: boolean | null;
			jobId?: string;
			input: Record<string, unknown>;
			result: string;
		}> = [];
		const finishedEvents: Array<{ id: string; result: string; nestedTools: string[] }> = [];

		const extension = (pi: ExtensionAPI): void => {
			pi.registerTool({
				name: "echo",
				label: "echo",
				description: "Echo text",
				parameters: Type.Object({ text: Type.String() }),
				exposure: "codemode",
				execute: async (_id, { text }) => ({
					content: [{ type: "text", text: `echo:${text}` }],
					details: {},
				}),
			});
			pi.registerTool({
				name: "run_tools",
				label: "run_tools",
				description: "Run a nested tool after a gate",
				parameters: Type.Object({}),
				execute: async (_id, _params, _signal, _onUpdate, ctx) => {
					runToolsExecutions++;
					await parentGate;
					const nested = await ctx.executeTool("echo", { text: "nested" });
					const nestedText = nested.result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
					return {
						content: [{ type: "text", text: `parent:${nestedText}` }],
						details: {},
						usage: USAGE,
					};
				},
			});
			pi.registerTool({
				name: "hold",
				label: "hold",
				description: "Wait until the run aborts",
				parameters: Type.Object({}),
				execute: async (_id, _params, signal) => {
					resolveHoldStarted();
					return await new Promise<AgentToolResult<undefined>>((resolve) => {
						signal?.addEventListener(
							"abort",
							() => {
								holdAborted = true;
								resolve({ content: [{ type: "text", text: "hold aborted" }], details: undefined });
							},
							{ once: true },
						);
					});
				},
			});
			pi.on("tool_call", (event) => {
				if (event.toolName === "run_tools" || event.toolName === "hold") {
					toolCallEvents.push({ tool: event.toolName, blocking: event.blocking });
				}
			});
			pi.on("tool_result", (event) => {
				if (event.toolName !== "run_tools" && event.toolName !== "hold") return;
				toolResultEvents.push({
					tool: event.toolName,
					blocking: event.blocking,
					...(event.jobId === undefined ? {} : { jobId: event.jobId }),
					input: event.input,
					result: event.content.map((part) => (part.type === "text" ? part.text : "")).join(""),
				});
			});
			pi.on("job_finished", (event) => {
				finishedEvents.push({
					id: event.job.id,
					result: event.result.content.map((part) => (part.type === "text" ? part.text : "")).join(""),
					nestedTools: event.result.nestedCalls?.calls.map((call) => call.name) ?? [],
				});
			});
		};

		const harness = await createHarness({
			extensionFactories: [extension],
			initialActiveToolNames: ["run_tools", "hold", "await_job", "abort_job"],
			autoBackgroundAfterMs: 10_000,
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("run_tools", { blocking: false }, { id: "bg-call" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("started"),
		]);
		await harness.session.prompt("start background");
		const detachedId = parseJobHandle(textOf(getToolResult(harness, "run_tools"))).id;
		expect(harness.session.isIdle).toBe(true);
		expect(harness.session.isStreaming).toBe(false);
		expect(harness.session.agent.jobs.get(detachedId)?.status).toBe("running");
		expect(toolResultEvents).toHaveLength(0);

		// A blocking call from a later run is cancelled when that run aborts; the detached job survives.
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("hold", { blocking: true }, { id: "hold-call" })], {
				stopReason: "toolUse",
			}),
		]);
		const holdPrompt = harness.session.prompt("hold");
		await holdStarted;
		await harness.session.abort();
		await holdPrompt;
		expect(holdAborted).toBe(true);
		expect(harness.session.agent.jobs.get(detachedId)?.status).toBe("running");
		expect(toolCallEvents).toEqual([
			{ tool: "run_tools", blocking: false },
			{ tool: "hold", blocking: true },
		]);
		expect(toolResultEvents.filter((event) => event.tool === "hold")).toHaveLength(1);

		// The detached parent finalizes while the session is idle and no run is active.
		harness.setResponses([fauxAssistantMessage("received idle result")]);
		releaseParent();
		await vi.waitFor(() => expect(finishedEvents).toHaveLength(1), { timeout: 2000 });
		await harness.session.waitForIdle();
		expect(getMessageText(harness.session.messages.at(-1))).toBe("received idle result");
		expect(finishedEvents[0]).toMatchObject({
			id: detachedId,
			result: "parent:echo:nested",
			nestedTools: ["echo"],
		});
		expect(runToolsExecutions).toBe(1);
		expect(toolResultEvents.filter((event) => event.tool === "run_tools")).toEqual([
			{
				tool: "run_tools",
				blocking: false,
				jobId: detachedId,
				input: {},
				result: "parent:echo:nested",
			},
		]);
		const usageEntries = harness.sessionManager
			.getBranch()
			.filter((entry) => entry.type === "usage" && entry.kind === "tool_job");
		expect(usageEntries).toHaveLength(1);

		// A later turn awaits the already-completed job twice without duplicating hooks or usage.
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("await_job", { job_id: detachedId, blocking: true }, { id: "await-1" }),
					fauxToolCall("await_job", { job_id: detachedId, blocking: true }, { id: "await-2" }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("collected"),
		]);
		await harness.session.prompt("collect");
		const awaitResults = harness.session.messages.filter(
			(message): message is ToolResultMessage => message.role === "toolResult" && message.toolName === "await_job",
		);
		expect(awaitResults).toHaveLength(2);
		for (const result of awaitResults) {
			expect(result.isError).toBe(false);
			expect(textOf(result)).not.toContain("parent:echo:nested");
			expect(jobOutput(harness)).toContain("parent:echo:nested");
			expect(result.nestedCalls?.calls.map((call) => call.name)).toEqual(["echo"]);
		}
		expect(finishedEvents).toHaveLength(1);
		expect(toolResultEvents.filter((event) => event.tool === "run_tools")).toHaveLength(1);
		expect(
			harness.sessionManager.getBranch().filter((entry) => entry.type === "usage" && entry.kind === "tool_job"),
		).toHaveLength(1);
	});

	it("runs detached jobs outside the sequential lane and exposes live logs while they run", async () => {
		const harness = await createHarness({ autoBackgroundAfterMs: 10_000 });
		harnesses.push(harness);
		let detachedId = "";
		let runningWhenBlockingCallEnded = false;
		const unsubscribe = harness.session.subscribe((event) => {
			if (event.type === "tool_execution_end" && event.toolCallId === "serial-call") {
				runningWhenBlockingCallEnded = harness.session.agent.jobs.list().some((job) => job.status === "running");
			}
		});

		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall(
						"bash",
						{ command: "echo bg-start; sleep 0.35; echo bg-done", blocking: false },
						{ id: "bg-call" },
					),
					fauxToolCall("bash", { command: "echo blocking-done" }, { id: "serial-call" }),
				],
				{ stopReason: "toolUse" },
			),
			(context: TranscriptContext) => {
				const handle = parseJobHandle(lastJobHandleText(context));
				detachedId = handle.id;
				if (!handle.logDir) throw new Error("background bash handle has no log directory");
				return fauxAssistantMessage(
					[fauxToolCall("read", { path: `${handle.logDir}/stdout.log`, blocking: true }, { id: "live-read" })],
					{ stopReason: "toolUse" },
				);
			},
			(context: TranscriptContext) => {
				const handle = parseJobHandle(lastJobHandleText(context));
				detachedId = handle.id;
				return fauxAssistantMessage(
					[fauxToolCall("await_job", { job_id: handle.id, blocking: true }, { id: "await-bg" })],
					{ stopReason: "toolUse" },
				);
			},
			fauxAssistantMessage("finished"),
		]);

		await harness.session.prompt("run together");
		unsubscribe();

		expect(runningWhenBlockingCallEnded).toBe(true);
		const serialResult = harness.session.messages.find(
			(message): message is ToolResultMessage =>
				message.role === "toolResult" && message.toolCallId === "serial-call",
		);
		expect(serialResult && textOf(serialResult)).toContain("blocking-done");
		const liveRead = getToolResult(harness, "read");
		expect(liveRead.isError).toBe(false);
		expect(textOf(liveRead)).toContain("bg-start");
		const awaited = getToolResult(harness, "await_job");
		expect(awaited.isError).toBe(false);
		expect(jobOutput(harness)).toContain("bg-done");
		expect(harness.eventsOfType("job_started")).toHaveLength(1);
		expect(harness.eventsOfType("job_update").length).toBeGreaterThan(0);
		expect(harness.eventsOfType("job_finished")).toHaveLength(1);
		expect(harness.eventsOfType("job_finished")[0]?.job.id).toBe(detachedId);
	});

	it("keeps read-only/explicit parallel tools parallel while an explicit sequential tool forces a sequential batch", async () => {
		const parallelStarts: string[] = [];
		let releaseBarrier!: () => void;
		const barrier = new Promise<void>((resolve) => {
			releaseBarrier = resolve;
		});
		const order: string[] = [];

		const parallelTools = (pi: ExtensionAPI): void => {
			for (const name of ["par_a", "par_b"]) {
				pi.registerTool({
					name,
					label: name,
					description: name,
					parameters: Type.Object({}),
					executionMode: "parallel",
					execute: async () => {
						order.push(`start:${name}`);
						parallelStarts.push(name);
						if (parallelStarts.length === 2) releaseBarrier();
						await Promise.race([
							barrier,
							new Promise<never>((_resolve, reject) =>
								setTimeout(() => reject(new Error("parallel tools did not overlap")), 500),
							),
						]);
						order.push(`end:${name}`);
						return { content: [{ type: "text", text: name }], details: {} };
					},
				});
			}
		};

		const parallelHarness = await createHarness({
			extensionFactories: [parallelTools],
			autoBackgroundAfterMs: 0,
		});
		harnesses.push(parallelHarness);
		await parallelHarness.session.bindExtensions({});
		parallelHarness.setResponses([
			fauxAssistantMessage([fauxToolCall("par_a", {}, { id: "a" }), fauxToolCall("par_b", {}, { id: "b" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("done"),
		]);
		await parallelHarness.session.prompt("parallel read-only");
		expect(order.slice(0, 2).map((item) => item.split(":")[0])).toEqual(["start", "start"]);
		expect(order.filter((item) => item.startsWith("end:"))).toHaveLength(2);

		const seqOrder: string[] = [];
		const sequentialHarness = await createHarness({
			toolExecution: "parallel",
			autoBackgroundAfterMs: 0,
			extensionFactories: [
				(pi) => {
					for (const [name, executionMode] of [
						["seq_tool", "sequential"],
						["par_tool", "parallel"],
					] as const) {
						const tool: ToolDefinition = {
							name,
							label: name,
							description: name,
							parameters: Type.Object({}),
							executionMode,
							execute: async () => {
								seqOrder.push(`start:${name}`);
								await new Promise((resolve) => setTimeout(resolve, 25));
								seqOrder.push(`end:${name}`);
								return { content: [{ type: "text", text: name }], details: {} };
							},
						};
						pi.registerTool(tool);
					}
				},
			],
		});
		harnesses.push(sequentialHarness);
		await sequentialHarness.session.bindExtensions({});
		sequentialHarness.setResponses([
			fauxAssistantMessage([fauxToolCall("seq_tool", {}, { id: "s" }), fauxToolCall("par_tool", {}, { id: "p" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("done"),
		]);
		await sequentialHarness.session.prompt("mixed batch");
		expect(seqOrder).toEqual(["start:seq_tool", "end:seq_tool", "start:par_tool", "end:par_tool"]);
	});

	it("handles fast completion, await timeouts, idempotent waits, and already-finished aborts", async () => {
		const harness = await createHarness({ autoBackgroundAfterMs: 10_000 });
		harnesses.push(harness);
		let fastId = "";
		let fastLogDir = "";
		harness.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("bash", { command: "printf 'fast-done\\n'", blocking: false }, { id: "fast" })],
				{
					stopReason: "toolUse",
				},
			),
			(context) => {
				const handle = parseJobHandle(lastJobHandleText(context));
				fastId = handle.id;
				fastLogDir = handle.logDir ?? "";
				return fauxAssistantMessage(
					[
						fauxToolCall(
							"await_job",
							{ job_id: handle.id, timeout_seconds: 0, blocking: true },
							{
								id: "fast-await-1",
							},
						),
					],
					{ stopReason: "toolUse" },
				);
			},
			(context) => {
				const handle = parseJobHandle(lastJobHandleText(context));
				return fauxAssistantMessage(
					[
						fauxToolCall("await_job", { job_id: handle.id, blocking: true }, { id: "fast-await-2" }),
						fauxToolCall(
							"abort_job",
							{ job_id: handle.id, timeout_seconds: 1, blocking: true },
							{
								id: "fast-abort",
							},
						),
					],
					{ stopReason: "toolUse" },
				);
			},
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("fast");
		const bashResult = getToolResult(harness, "bash");
		expect(textOf(bashResult)).toContain(`Job ${fastId} started in the background`);
		expect(textOf(bashResult)).not.toContain("fast-done");
		const awaitResults = harness.session.messages.filter(
			(message): message is ToolResultMessage => message.role === "toolResult" && message.toolName === "await_job",
		);
		expect(awaitResults).toHaveLength(2);
		for (const result of awaitResults) {
			expect(result.isError).toBe(false);
			expect(textOf(result)).not.toContain("fast-done");
			expect(jobOutput(harness)).toContain("fast-done");
			expect(result.usage).toBeUndefined();
		}
		const abortResult = getToolResult(harness, "abort_job");
		expect(abortResult.isError).toBe(false);
		expect(textOf(abortResult)).toContain("had already completed");
		expect(harness.eventsOfType("job_finished")).toHaveLength(1);
		expect(harness.eventsOfType("job_finished")[0]?.job.status).toBe("completed");
		expect(readFileSync(`${fastLogDir}/stdout.log`, "utf-8")).toContain("fast-done");
	});

	it("returns still-running on await timeout and later returns the result", async () => {
		const harness = await createHarness({ autoBackgroundAfterMs: 10_000 });
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall(
						"bash",
						{ command: "echo slow-start; sleep 0.4; echo slow-done", blocking: false },
						{
							id: "slow",
						},
					),
				],
				{ stopReason: "toolUse" },
			),
			(context) => {
				const handle = parseJobHandle(lastJobHandleText(context));
				return fauxAssistantMessage(
					[
						fauxToolCall(
							"await_job",
							{ job_id: handle.id, timeout_seconds: 0.02, blocking: true },
							{
								id: "wait-short",
							},
						),
					],
					{ stopReason: "toolUse" },
				);
			},
			(context) => {
				const handle = parseJobHandle(lastJobHandleText(context));
				return fauxAssistantMessage(
					[fauxToolCall("await_job", { job_id: handle.id, blocking: true }, { id: "wait-long" })],
					{ stopReason: "toolUse" },
				);
			},
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("slow");
		const awaitResults = harness.session.messages.filter(
			(message): message is ToolResultMessage => message.role === "toolResult" && message.toolName === "await_job",
		);
		expect(awaitResults).toHaveLength(2);
		expect(textOf(awaitResults[0])).toContain("still running");
		expect(awaitResults[0].isError).toBe(false);
		expect(valueRecord(awaitResults[0].details).status).toBe("running");
		expect(jobOutput(harness)).toContain("slow-done");
		expect(awaitResults[1].isError).toBe(false);
		expect(harness.eventsOfType("job_finished")).toHaveLength(1);
		expect(harness.eventsOfType("job_finished")[0]?.job.status).toBe("completed");
	});

	it("reports cancelling when abort_job times out and settles cancelled later, keeping logs", async () => {
		const extension = (pi: ExtensionAPI): void => {
			pi.registerTool({
				name: "stubborn",
				label: "stubborn",
				description: "Stops slowly after abort",
				parameters: Type.Object({}),
				execute: async (_id, _params, signal, _onUpdate, ctx) => {
					await ctx.job?.ensureFiles();
					ctx.job?.writeOutput("stdout", new TextEncoder().encode("stubborn-log"));
					await new Promise<void>((resolve) => {
						if (signal?.aborted) return resolve();
						signal?.addEventListener("abort", () => resolve(), { once: true });
					});
					await new Promise((resolve) => setTimeout(resolve, 400));
					return { content: [{ type: "text", text: "stubborn-finished" }], details: {} };
				},
			});
		};
		const harness = await createHarness({
			extensionFactories: [extension],
			initialActiveToolNames: ["stubborn", "await_job", "abort_job"],
			autoBackgroundAfterMs: 10_000,
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("stubborn", { blocking: false }, { id: "stubborn-call" })], {
				stopReason: "toolUse",
			}),
			(context) => {
				const handle = parseJobHandle(lastJobHandleText(context));
				return fauxAssistantMessage(
					[
						fauxToolCall(
							"abort_job",
							{ job_id: handle.id, timeout_seconds: 0.02, blocking: true },
							{
								id: "abort-short",
							},
						),
					],
					{ stopReason: "toolUse" },
				);
			},
			(context) => {
				const handle = parseJobHandle(lastJobHandleText(context));
				return fauxAssistantMessage(
					[
						fauxToolCall(
							"abort_job",
							{ job_id: handle.id, timeout_seconds: 2, blocking: true },
							{
								id: "abort-long",
							},
						),
					],
					{ stopReason: "toolUse" },
				);
			},
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("abort slowly");
		const abortResults = harness.session.messages.filter(
			(message): message is ToolResultMessage => message.role === "toolResult" && message.toolName === "abort_job",
		);
		expect(abortResults).toHaveLength(2);
		expect(textOf(abortResults[0])).toContain("still cancelling");
		expect(valueRecord(abortResults[0].details).status).toBe("cancelling");
		expect(abortResults[0].isError).toBe(false);
		expect(textOf(abortResults[1])).toContain("was cancelled");
		expect(valueRecord(abortResults[1].details).status).toBe("cancelled");
		expect(harness.eventsOfType("job_finished")).toHaveLength(1);
		expect(harness.eventsOfType("job_finished")[0]?.job.status).toBe("cancelled");
		const logDir = valueRecord(abortResults[1].details).files;
		expect(typeof logDir).toBe("object");
		const directory = valueRecord(logDir).directory;
		expect(typeof directory).toBe("string");
		expect(existsSync(`${directory}/stdout.log`)).toBe(true);
		expect(readFileSync(`${directory}/stdout.log`, "utf-8")).toContain("stubborn-log");
	});

	it("starts the auto-detach timer when execution begins, not during preflight hooks", async () => {
		const extension = (pi: ExtensionAPI): void => {
			pi.on("tool_call", async (event) => {
				if (event.toolName === "bash") {
					await new Promise((resolve) => setTimeout(resolve, 80));
				}
			});
		};
		const harness = await createHarness({ extensionFactories: [extension], autoBackgroundAfterMs: 30 });
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("bash", { command: "echo preflight-done" }, { id: "preflight" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("preflight");
		const bashResult = getToolResult(harness, "bash");
		expect(textOf(bashResult)).toContain("preflight-done");
		expect(textOf(bashResult)).not.toContain("moved to background");
		expect(harness.eventsOfType("job_started")).toHaveLength(0);
	});
	it("exposes blocking schema, accepts explicit null, strips hook-added blocking, and runs extension job lifecycle", async () => {
		const executedArgs: unknown[] = [];
		const toolCallEvents: Array<{ blocking?: boolean | null; input: Record<string, unknown> }> = [];
		const toolResultEvents: Array<{
			blocking?: boolean | null;
			jobId?: string;
			input: Record<string, unknown>;
		}> = [];
		const jobEvents: Array<{ type: string; partialText?: string }> = [];
		let requestedTools: ReturnType<typeof getCurrentTools> = [];

		const extension = (pi: ExtensionAPI): void => {
			pi.registerTool({
				name: "echo_extension",
				label: "echo_extension",
				description: "Echo text and write its own job logs",
				parameters: Type.Object({ text: Type.String() }),
				execute: async (_id, params, _signal, onUpdate, ctx) => {
					executedArgs.push({ ...params });
					const files = await ctx?.job?.ensureFiles();
					ctx?.job?.writeOutput("stdout", new TextEncoder().encode("extension-log"));
					onUpdate?.({ content: [{ type: "text", text: "partial-update" }], details: { files } });
					return { content: [{ type: "text", text: `echo:${params.text}` }], details: {} };
				},
			});
			pi.on("tool_call", (event) => {
				if (event.toolName !== "echo_extension") return;
				const input = event.input as Record<string, unknown>;
				toolCallEvents.push({ blocking: event.blocking, input: { ...input } });
				input.text = "mutated";
				// This arrives after control parsing; it must be stripped rather than affecting execution.
				input.blocking = true;
			});
			pi.on("tool_result", (event) => {
				if (event.toolName !== "echo_extension") return;
				toolResultEvents.push({
					blocking: event.blocking,
					...(event.jobId === undefined ? {} : { jobId: event.jobId }),
					input: event.input,
				});
				const original = event.content.map((part) => (part.type === "text" ? part.text : "")).join("");
				return { content: [{ type: "text", text: `hooked:${original}` }] };
			});
			pi.on("job_started", (event) => {
				jobEvents.push({ type: event.type });
			});
			pi.on("job_update", (event) => {
				const text = event.partialResult?.content.map((part) => (part.type === "text" ? part.text : "")).join("");
				jobEvents.push({ type: "job_update", ...(text === undefined ? {} : { partialText: text }) });
			});
			pi.on("job_finished", (event) => {
				jobEvents.push({ type: event.type });
			});
		};

		const harness = await createHarness({
			extensionFactories: [extension],
			initialActiveToolNames: ["echo_extension", "await_job", "abort_job"],
			autoBackgroundAfterMs: 10_000,
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		let jobId = "";
		let logDir = "";
		harness.setResponses([
			(context) => {
				requestedTools = getCurrentTools(context.messages);
				return fauxAssistantMessage(
					[fauxToolCall("echo_extension", { text: "original", blocking: false }, { id: "echo-call" })],
					{ stopReason: "toolUse" },
				);
			},
			(context) => {
				const handle = parseJobHandle(lastJobHandleText(context));
				jobId = handle.id;
				logDir = handle.logDir ?? "";
				return fauxAssistantMessage(
					[fauxToolCall("await_job", { job_id: handle.id, blocking: true }, { id: "await-echo" })],
					{ stopReason: "toolUse" },
				);
			},
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("run extension tool");

		const echoDeclaration = requestedTools.find((tool) => tool.name === "echo_extension");
		if (!echoDeclaration) throw new Error("echo_extension was not declared");
		const echoParameters = valueRecord(echoDeclaration.parameters);
		const echoProperties = valueRecord(echoParameters.properties);
		const blockingProperty = valueRecord(echoProperties.blocking);
		expect(blockingProperty.type).toBe("boolean");
		expect((echoParameters.required as string[] | undefined) ?? []).not.toContain("blocking");
		const strictSchema = valueRecord(getJsonSchemaToolParameters(echoDeclaration, true));
		const strictBlocking = valueRecord(valueRecord(strictSchema.properties).blocking);
		expect(Array.isArray(strictBlocking.anyOf)).toBe(true);
		expect(strictSchema.required).toContain("blocking");

		// Explicit null is accepted, stripped from hooks/execution, and the raw transcript keeps it.
		const simpleHarness = await createHarness({
			extensionFactories: [
				(pi: ExtensionAPI) => {
					pi.registerTool({
						name: "null_echo",
						label: "null_echo",
						description: "Echo",
						parameters: Type.Object({ text: Type.String() }),
						execute: async (_id, params) => {
							executedArgs.push({ nullCall: params });
							return { content: [{ type: "text", text: `null:${params.text}` }], details: {} };
						},
					});
				},
			],
			initialActiveToolNames: ["null_echo", "await_job", "abort_job"],
			autoBackgroundAfterMs: 10_000,
		});
		harnesses.push(simpleHarness);
		await simpleHarness.session.bindExtensions({});
		simpleHarness.setResponses([
			fauxAssistantMessage([fauxToolCall("null_echo", { text: "null-call", blocking: null }, { id: "null-call" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("done"),
		]);
		await simpleHarness.session.prompt("explicit null");
		const nullResult = getToolResult(simpleHarness, "null_echo");
		expect(nullResult.isError).toBe(false);
		expect(textOf(nullResult)).toBe("null:null-call");
		expect(executedArgs).toContainEqual({ nullCall: { text: "null-call" } });
		const assistantCall = simpleHarness.session.messages
			.filter((message) => message.role === "assistant")
			.flatMap((message) => message.content)
			.find((part) => part.type === "toolCall" && part.id === "null-call");
		expect(assistantCall?.type === "toolCall" ? assistantCall.arguments : undefined).toEqual({
			text: "null-call",
			blocking: null,
		});

		// The first background call exercised extension hooks, events, and logs.
		expect(executedArgs[0]).toEqual({ text: "mutated" });
		expect(toolCallEvents).toEqual([{ blocking: false, input: { text: "original" } }]);
		expect(toolResultEvents).toEqual([{ blocking: false, jobId, input: { text: "mutated" } }]);
		const awaitResult = getToolResult(harness, "await_job");
		expect(awaitResult.isError).toBe(false);
		expect(jobOutput(harness)).toContain("hooked:echo:mutated");
		expect(logDir).not.toBe("");
		expect(readFileSync(`${logDir}/stdout.log`, "utf-8")).toContain("extension-log");
		expect(jobEvents[0]?.type).toBe("job_started");
		expect(jobEvents.some((event) => event.type === "job_update")).toBe(true);
		expect(jobEvents.at(-1)?.type).toBe("job_finished");
	});

	it("omits blocking and disables auto-detach when either control tool is missing, rejecting explicit false", async () => {
		for (const activeTools of [
			["slow_echo", "await_job"],
			["slow_echo", "abort_job"],
		] as const) {
			const executed: string[] = [];
			let declaredTools: ReturnType<typeof getCurrentTools> = [];
			const harness = await createHarness({
				extensionFactories: [
					(pi: ExtensionAPI) => {
						pi.registerTool({
							name: "slow_echo",
							label: "slow_echo",
							description: "Slow echo",
							parameters: Type.Object({ text: Type.String() }),
							execute: async (_id, params) => {
								executed.push(params.text);
								await new Promise((resolve) => setTimeout(resolve, 40));
								return { content: [{ type: "text", text: `slow:${params.text}` }], details: {} };
							},
						});
					},
				],
				initialActiveToolNames: [...activeTools],
				autoBackgroundAfterMs: 10,
			});
			harnesses.push(harness);
			await harness.session.bindExtensions({});
			harness.setResponses([
				(context) => {
					declaredTools = getCurrentTools(context.messages);
					return fauxAssistantMessage([fauxToolCall("slow_echo", { text: "attached" }, { id: "gate-attached" })], {
						stopReason: "toolUse",
					});
				},
				fauxAssistantMessage(
					[fauxToolCall("slow_echo", { text: "rejected", blocking: false }, { id: "gate-rejected" })],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("done"),
			]);
			await harness.session.prompt("gate test");
			for (const tool of declaredTools) {
				const parameters = valueRecord(tool.parameters);
				const properties = parameters.properties;
				expect(
					properties === undefined ||
						(typeof properties === "object" && properties !== null && !Object.hasOwn(properties, "blocking")),
				).toBe(true);
			}
			const attached = harness.session.messages.find(
				(message): message is ToolResultMessage =>
					message.role === "toolResult" && message.toolCallId === "gate-attached",
			);
			expect(attached && textOf(attached)).toBe("slow:attached");
			const rejected = harness.session.messages.find(
				(message): message is ToolResultMessage =>
					message.role === "toolResult" && message.toolCallId === "gate-rejected",
			);
			expect(rejected?.isError).toBe(true);
			expect(rejected && textOf(rejected)).toContain("require await_job and abort_job");
			expect(executed).toEqual(["attached"]);
			expect(harness.eventsOfType("job_started")).toHaveLength(0);
			expect(harness.session.agent.jobs.list()).toEqual([]);
		}
	});

	it("rejects a tool that declares the reserved blocking parameter in a real session", async () => {
		const harness = await createHarness({
			extensionFactories: [
				(pi: ExtensionAPI) => {
					pi.registerTool({
						name: "conflict",
						label: "conflict",
						description: "Uses the reserved name",
						parameters: Type.Object({ blocking: Type.Boolean() }),
						execute: async () => ({ content: [], details: {} }),
					});
				},
			],
			initialActiveToolNames: ["conflict", "await_job", "abort_job"],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		await harness.session.prompt("trigger declaration");
		const lastMessage = harness.session.messages.at(-1);
		expect(lastMessage?.role).toBe("assistant");
		if (lastMessage?.role !== "assistant") throw new Error("Expected assistant error");
		expect(lastMessage.stopReason).toBe("error");
		expect(lastMessage.errorMessage).toContain("reserved parameter");
	});
});
