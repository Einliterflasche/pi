import { existsSync, readFileSync, rmSync } from "node:fs";
import { fauxAssistantMessage, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import type { ToolResultMessage } from "@earendil-works/pi-ai/compat";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import type { ExtensionAPI } from "../../src/core/extensions/types.ts";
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

function lastToolResultText(context: TranscriptContext): string {
	for (let i = context.messages.length - 1; i >= 0; i--) {
		const message = context.messages[i];
		if (message.role === "toolResult")
			return message.content
				.filter((part) => part.type === "text")
				.map((part) => part.text)
				.join("");
	}
	return "";
}

describe("background tool jobs", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("delivers failures without an await and does not leave a stale job wake", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("bash", { command: "echo diagnostic >&2; exit 2", blocking: false })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage([fauxToolCall("wait_for_input", { timeoutMs: 2000 })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("wait_for_input", { timeoutMs: 5 })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("fail");
		expect(jobOutput(harness)).toContain("failed");
		expect(jobOutput(harness)).toContain("diagnostic");
		const lastWait = harness.session.messages.findLast(
			(message) => message.role === "toolResult" && message.toolName === "wait_for_input",
		);
		expect(getMessageText(lastWait)).toContain("No input arrived");
	});

	it("returns a handle, keeps shell output in logs, and delivers output separately from await_job", async () => {
		const hookCalls: Array<{ jobId?: string; blocking?: boolean | null; result: string }> = [];
		let capturedJobId = "";
		let logDir = "";
		const extension = (pi: ExtensionAPI): void => {
			pi.on("tool_result", (event) => {
				if (event.toolName === "bash") {
					hookCalls.push({
						jobId: event.jobId,
						blocking: event.blocking,
						result: event.content.map((part) => (part.type === "text" ? part.text : "")).join(""),
					});
				}
			});
		};
		const harness = await createHarness({ extensionFactories: [extension], autoBackgroundAfterMs: 30 });
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("bash", {
						command: "printf 'out\\n'; printf 'err\\n' >&2; sleep 0.15; printf 'finished\\n'",
						blocking: false,
					}),
				],
				{ stopReason: "toolUse" },
			),
			(context: TranscriptContext) => {
				const text = lastToolResultText(context);
				const match = text.match(/Job (j[a-z0-9-]+)/);
				if (!match) throw new Error(`No job id in ${text}`);
				capturedJobId = match[1];
				const dirMatch = text.match(/Logs: ([^\n]+)/);
				if (dirMatch) logDir = dirMatch[1];
				return fauxAssistantMessage(
					[fauxToolCall("await_job", { job_id: capturedJobId, blocking: true }, { id: "await-call" })],
					{ stopReason: "toolUse" },
				);
			},
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("run it");
		const bashResult = getToolResult(harness, "bash");
		expect(textOf(bashResult)).toContain(`Job ${capturedJobId} started in the background`);
		const awaitResult = getToolResult(harness, "await_job");
		expect(awaitResult.isError).toBe(false);
		expect(textOf(awaitResult)).toContain("completed");
		expect(jobOutput(harness)).toContain("finished");
		expect(harness.eventsOfType("job_started")).toHaveLength(1);
		expect(harness.eventsOfType("job_finished")).toHaveLength(1);
		expect(hookCalls).toHaveLength(1);
		expect(hookCalls[0]).toMatchObject({ jobId: capturedJobId, blocking: false });
		expect(hookCalls[0].result).toContain("finished");
		expect(logDir).not.toBe("");
		expect(existsSync(logDir)).toBe(true);
		expect(readFileSync(`${logDir}/stdout.log`, "utf-8")).toContain("out");
		expect(readFileSync(`${logDir}/stdout.log`, "utf-8")).toContain("finished");
		expect(readFileSync(`${logDir}/stderr.log`, "utf-8")).toContain("err");
		const input = JSON.parse(readFileSync(`${logDir}/input.json`, "utf-8")) as Record<string, unknown>;
		expect(input.id).toBe(capturedJobId);
		expect((input.args as Record<string, unknown>).command).toContain("printf");
		expect(input.args).not.toHaveProperty("blocking");
		rmSync(logDir, { recursive: true, force: true });
	});

	it("auto-detaches an unspecified call and distinguishes the hook metadata", async () => {
		let capturedJobId = "";
		let logDir = "";
		const harness = await createHarness({ autoBackgroundAfterMs: 25 });
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 0.12; echo auto-done" })], {
				stopReason: "toolUse",
			}),
			(context: TranscriptContext) => {
				const text = lastToolResultText(context);
				const match = text.match(/Job (j[a-z0-9-]+)/);
				if (!match) throw new Error(`No job id in ${text}`);
				capturedJobId = match[1];
				const dirMatch = text.match(/Logs: ([^\n]+)/);
				if (dirMatch) logDir = dirMatch[1];
				return fauxAssistantMessage(
					[fauxToolCall("await_job", { job_id: capturedJobId, blocking: true }, { id: "await-call" })],
					{ stopReason: "toolUse" },
				);
			},
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("auto");
		const bashResult = getToolResult(harness, "bash");
		const handleText = textOf(bashResult);
		expect(handleText).toContain("moved to background");
		const details = bashResult.details as Record<string, unknown>;
		expect(details.blocking).toBeNull();
		const awaitResult = getToolResult(harness, "await_job");
		expect(textOf(awaitResult)).not.toContain("auto-done");
		expect(jobOutput(harness)).toContain("auto-done");
		if (logDir) rmSync(logDir, { recursive: true, force: true });
	});

	it("aborts a running job and retains its logs", async () => {
		let capturedJobId = "";
		let logDir = "";
		const harness = await createHarness({ autoBackgroundAfterMs: 10_000 });
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("bash", { command: "echo started; sleep 10; echo never", blocking: false })],
				{ stopReason: "toolUse" },
			),
			(context: TranscriptContext) => {
				const text = lastToolResultText(context);
				const match = text.match(/Job (j[a-z0-9-]+)/);
				if (!match) throw new Error(`No job id in ${text}`);
				capturedJobId = match[1];
				const dirMatch = text.match(/Logs: ([^\n]+)/);
				if (dirMatch) logDir = dirMatch[1];
				return fauxAssistantMessage(
					[
						fauxToolCall(
							"abort_job",
							{ job_id: capturedJobId, timeout_seconds: 2, blocking: true },
							{ id: "abort-call" },
						),
					],
					{ stopReason: "toolUse" },
				);
			},
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("abort");
		const abortResult = getToolResult(harness, "abort_job");
		expect(textOf(abortResult)).toContain("cancelled");
		expect(jobOutput(harness)).toContain("was cancelled");
		const jobFinished = harness.eventsOfType("job_finished").at(-1);
		expect(jobFinished?.job.status).toBe("cancelled");
		expect(jobFinished?.isError).toBe(true);
		if (logDir) {
			expect(existsSync(`${logDir}/stdout.log`)).toBe(true);
			expect(existsSync(`${logDir}/stderr.log`)).toBe(true);
			rmSync(logDir, { recursive: true, force: true });
		}
	});

	it("keeps a detached parent's nested tool calls and records until the job finalizes", async () => {
		let capturedJobId = "";
		const extension = (pi: ExtensionAPI): void => {
			pi.registerTool({
				name: "echo",
				label: "echo",
				description: "Echo text",
				parameters: Type.Object({ text: Type.String() }),
				exposure: "codemode",
				execute: async (_id, { text }) => ({ content: [{ type: "text", text: `echo:${text}` }], details: {} }),
			});
			pi.registerTool({
				name: "run_tools",
				label: "run_tools",
				description: "Run another tool later",
				parameters: Type.Object({}),
				execute: async (_id, _params, _signal, _onUpdate, ctx) => {
					await new Promise((resolve) => setTimeout(resolve, 60));
					const outcome = await ctx.executeTool("echo", { text: "nested" });
					const text = outcome.result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
					return { content: [{ type: "text", text: `parent:${text}` }], details: {} };
				},
			});
		};
		const harness = await createHarness({
			extensionFactories: [extension],
			initialActiveToolNames: ["run_tools", "await_job", "abort_job"],
			autoBackgroundAfterMs: 25,
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("run_tools", { blocking: false })], { stopReason: "toolUse" }),
			(context: TranscriptContext) => {
				const text = lastToolResultText(context);
				const match = text.match(/Job (j[a-z0-9-]+)/);
				if (!match) throw new Error(`No job id in ${text}`);
				capturedJobId = match[1];
				return fauxAssistantMessage(
					[fauxToolCall("await_job", { job_id: capturedJobId, blocking: true }, { id: "await-call" })],
					{ stopReason: "toolUse" },
				);
			},
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("nested background");
		const awaitResult = getToolResult(harness, "await_job");
		expect(jobOutput(harness)).toContain("parent:echo:nested");
		expect(awaitResult.nestedCalls?.calls.map((call) => [call.name, call.status])).toEqual([["echo", "ok"]]);
		expect(harness.eventsOfType("job_finished")).toHaveLength(1);
		if (awaitResult.details && typeof awaitResult.details === "object" && "files" in awaitResult.details) {
			const files = (awaitResult.details as { files?: { directory?: string } }).files;
			if (files?.directory) rmSync(files.directory, { recursive: true, force: true });
		}
	});

	it("records background job usage exactly once and omits it from await_job", async () => {
		let logDir = "";
		const usage = {
			input: 10,
			output: 2,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 12,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		const extension = (pi: ExtensionAPI): void => {
			pi.registerTool({
				name: "costly",
				label: "costly",
				description: "Returns usage",
				parameters: Type.Object({}),
				execute: async () => ({ content: [{ type: "text", text: "cost done" }], details: {}, usage }),
			});
		};
		const harness = await createHarness({
			extensionFactories: [extension],
			initialActiveToolNames: ["costly", "await_job", "abort_job"],
			autoBackgroundAfterMs: 10_000,
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("costly", { blocking: false })], { stopReason: "toolUse" }),
			(context: TranscriptContext) => {
				const text = lastToolResultText(context);
				const match = text.match(/Job (j[a-z0-9-]+)/);
				if (!match) throw new Error(`No job id in ${text}`);
				const dirMatch = text.match(/Logs: ([^\n]+)/);
				if (dirMatch) logDir = dirMatch[1];
				return fauxAssistantMessage(
					[fauxToolCall("await_job", { job_id: match[1], blocking: true }, { id: "await-call" })],
					{ stopReason: "toolUse" },
				);
			},
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("cost");
		const awaitResult = getToolResult(harness, "await_job");
		expect(jobOutput(harness)).toContain("cost done");
		expect(awaitResult.usage).toBeUndefined();
		const usageEntries = harness.sessionManager
			.getBranch()
			.filter((entry) => entry.type === "usage" && entry.kind === "tool_job");
		expect(usageEntries).toHaveLength(1);
		expect(usageEntries[0]?.type === "usage" ? usageEntries[0].usage.input : undefined).toBe(10);
		if (logDir) rmSync(logDir, { recursive: true, force: true });
	});

	it("keeps await_job attached past the auto-detach threshold", async () => {
		const harness = await createHarness({ autoBackgroundAfterMs: 25 });
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 0.14; echo layered", blocking: false })], {
				stopReason: "toolUse",
			}),
			(context: TranscriptContext) => {
				const text = lastToolResultText(context);
				const match = text.match(/Job (j[a-z0-9-]+)/);
				if (!match) throw new Error(`No job id in ${text}`);
				return fauxAssistantMessage([fauxToolCall("await_job", { job_id: match[1] })], {
					stopReason: "toolUse",
				});
			},
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("layered");
		const awaitResults = harness.session.messages.filter(
			(message): message is ToolResultMessage => message.role === "toolResult" && message.toolName === "await_job",
		);
		expect(awaitResults).toHaveLength(1);
		expect(textOf(awaitResults[0])).toContain("completed");
		expect(jobOutput(harness)).toContain("layered");
		for (const result of awaitResults) {
			const details = result.details as { files?: { directory?: string } } | undefined;
			const directory = details?.files?.directory;
			if (directory) rmSync(directory, { recursive: true, force: true });
		}
		for (const result of harness.session.messages) {
			if (result.role === "toolResult" && result.toolName === "bash") {
				const details = result.details as { files?: { directory?: string } } | undefined;
				const directory = details?.files?.directory;
				if (directory) rmSync(directory, { recursive: true, force: true });
			}
		}
	});

	it("lists empty, running, and completed jobs with status and log paths", async () => {
		let releaseJob!: () => void;
		const jobGate = new Promise<void>((resolve) => {
			releaseJob = resolve;
		});
		let capturedJobId = "";
		let logDir = "";
		const extension = (pi: ExtensionAPI): void => {
			pi.registerTool({
				name: "slow_list_job",
				label: "slow_list_job",
				description: "Wait for a gate",
				parameters: Type.Object({}),
				execute: async (_id, _params, _signal, _onUpdate, ctx) => {
					await ctx.job?.ensureFiles();
					await jobGate;
					return { content: [{ type: "text", text: "slow-done" }], details: {} };
				},
			});
		};
		const harness = await createHarness({
			extensionFactories: [extension],
			initialActiveToolNames: ["slow_list_job", "await_job", "abort_job", "list_jobs"],
			autoBackgroundAfterMs: 10_000,
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("list_jobs", {}, { id: "list-empty" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("slow_list_job", { blocking: false }, { id: "slow-list-call" })], {
				stopReason: "toolUse",
			}),
			(context) => {
				const text = lastToolResultText(context);
				const match = text.match(/Job (j[a-z0-9-]+)/);
				if (!match) throw new Error(`No job handle in ${text}`);
				capturedJobId = match[1];
				const logMatch = text.match(/Logs: ([^\n]+)/);
				if (logMatch) logDir = logMatch[1];
				return fauxAssistantMessage([fauxToolCall("list_jobs", {}, { id: "list-running" })], {
					stopReason: "toolUse",
				});
			},
			fauxAssistantMessage(
				[fauxToolCall("await_job", { job_id: capturedJobId, blocking: true }, { id: "await-list" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage([fauxToolCall("list_jobs", {}, { id: "list-completed" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("done"),
		]);
		// Release only when the await_job call is issued so the second list sees the job running.
		const releaseOnToolCall = harness.session.subscribe((event) => {
			if (event.type === "tool_execution_start" && event.toolName === "await_job") releaseJob();
		});
		await harness.session.prompt("list jobs");
		releaseOnToolCall();
		const listResults = harness.session.messages.filter(
			(message): message is ToolResultMessage => message.role === "toolResult" && message.toolName === "list_jobs",
		);
		expect(listResults).toHaveLength(3);
		expect(textOf(listResults[0])).toContain("No background jobs");
		expect((listResults[0].details as { jobs: unknown[] }).jobs).toEqual([]);
		expect(textOf(listResults[1])).toContain(`${capturedJobId} (slow_list_job): running`);
		expect(textOf(listResults[1])).toContain("blocking=false");
		expect(textOf(listResults[1])).toContain(logDir);
		const runningDetails = listResults[1].details as { jobs: Array<{ id: string; status: string }> };
		expect(runningDetails.jobs).toHaveLength(1);
		expect(runningDetails.jobs[0]).toMatchObject({ id: capturedJobId, status: "running" });
		expect(textOf(listResults[2])).toContain(`${capturedJobId} (slow_list_job): completed`);
		const completedDetails = listResults[2].details as {
			jobs: Array<{ id: string; status: string; durationMs?: number }>;
		};
		expect(completedDetails.jobs[0]).toMatchObject({ id: capturedJobId, status: "completed" });
		expect(typeof completedDetails.jobs[0].durationMs).toBe("number");
		if (logDir) rmSync(logDir, { recursive: true, force: true });
	});

	it("reports an explicit error for unknown job ids", async () => {
		const harness = await createHarness({ autoBackgroundAfterMs: 10_000 });
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("await_job", { job_id: "jmissing-1", blocking: true })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("missing");
		const result = getToolResult(harness, "await_job");
		expect(result.isError).toBe(true);
		expect(textOf(result)).toContain("did not survive");
	});
});
