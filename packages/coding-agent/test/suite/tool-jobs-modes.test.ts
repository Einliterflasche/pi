import { existsSync, rmSync } from "node:fs";
import { fauxAssistantMessage, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runPrintMode } from "../../src/modes/print-mode.ts";
import { createJobRuntime, type JobRuntimeFixture } from "./tool-jobs-runtime.ts";

const stdout = vi.hoisted(() => ({ lines: [] as string[] }));

vi.mock("../../src/core/output-guard.js", () => ({
	flushRawStdout: vi.fn(async () => {}),
	waitForRawStdoutBackpressure: vi.fn(async () => {}),
	writeRawStdout: (chunk: string) => {
		stdout.lines.push(chunk);
	},
}));

function parseOutputLines(): Array<Record<string, unknown>> {
	return stdout.lines
		.flatMap((chunk) => chunk.split("\n"))
		.filter((line) => line.trim().length > 0)
		.map((line) => JSON.parse(line) as Record<string, unknown>);
}

function toolResultTextForCall(context: TranscriptContext, toolCallId: string): string {
	for (let i = context.messages.length - 1; i >= 0; i--) {
		const message = context.messages[i];
		if (message.role !== "toolResult" || message.toolCallId !== toolCallId) continue;
		return message.content
			.filter((part) => part.type === "text")
			.map((part) => part.text)
			.join("");
	}
	throw new Error(`No tool result for call ${toolCallId}`);
}

function parseJobHandle(text: string): { id: string; logDir: string } {
	const id = text.match(/Job (j[a-z0-9-]+)/)?.[1];
	const logDir = text.match(/Logs: ([^\n]+)/)?.[1];
	if (!id || !logDir) throw new Error(`No job handle/log dir in: ${text}`);
	return { id, logDir };
}

describe("background tool jobs in print mode", () => {
	const fixtures: JobRuntimeFixture[] = [];
	const logDirs = new Set<string>();

	afterEach(() => {
		vi.restoreAllMocks();
		stdout.lines = [];
		for (const directory of logDirs) rmSync(directory, { recursive: true, force: true });
		logDirs.clear();
		fixtures.length = 0;
	});

	it("emits valid JSON job lifecycle events and awaits a background shell job", async () => {
		const fixture = await createJobRuntime({ autoBackgroundAfterMs: 10_000 });
		fixtures.push(fixture);
		const { runtime, faux } = fixture;
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall(
						"bash",
						{ command: "echo mode-out; sleep 0.15; echo mode-done", blocking: false },
						{
							id: "mode-call",
						},
					),
				],
				{ stopReason: "toolUse" },
			),
			(context) => {
				const handle = parseJobHandle(toolResultTextForCall(context, "mode-call"));
				logDirs.add(handle.logDir);
				return fauxAssistantMessage(
					[fauxToolCall("await_job", { job_id: handle.id, blocking: true }, { id: "await-mode" })],
					{ stopReason: "toolUse" },
				);
			},
			fauxAssistantMessage("mode done"),
		]);
		try {
			const exitCode = await runPrintMode(runtime, { mode: "json", initialMessage: "run mode job" });
			expect(exitCode).toBe(0);
			expect(errorSpy).not.toHaveBeenCalledWith(expect.stringContaining("Cancelling"));
			const output = parseOutputLines();
			const jobStarted = output.find((line) => line.type === "job_started");
			const jobUpdates = output.filter((line) => line.type === "job_update");
			const jobFinished = output.find((line) => line.type === "job_finished");
			expect(jobStarted).toBeDefined();
			expect(jobUpdates.length).toBeGreaterThan(0);
			expect(jobFinished).toBeDefined();
			const job = jobStarted?.job as Record<string, unknown> | undefined;
			const finishedJob = jobFinished?.job as Record<string, unknown> | undefined;
			const finishedResult = jobFinished?.result as { content?: Array<{ type: string; text?: string }> } | undefined;
			expect(job?.toolName).toBe("bash");
			expect(job?.blocking).toBe(false);
			expect(finishedJob?.status).toBe("completed");
			expect(finishedResult?.content?.map((part) => part.text).join("")).toContain("mode-done");
			const awaitResult = output.find(
				(line) =>
					line.type === "message_end" &&
					typeof line.message === "object" &&
					line.message !== null &&
					(line.message as { role?: string }).role === "toolResult" &&
					(line.message as { toolName?: string }).toolName === "await_job",
			);
			expect(awaitResult).toBeDefined();
			const files = job?.files as { directory?: string } | undefined;
			expect(typeof files?.directory).toBe("string");
			const logDirectory = files!.directory!;
			await vi.waitFor(() => expect(existsSync(logDirectory)).toBe(false));
		} finally {
			await fixture.cleanup(true);
		}
	});

	it("warns on stderr, cancels a running job, and removes logs when print mode exits", async () => {
		const fixture = await createJobRuntime({ autoBackgroundAfterMs: 10_000 });
		fixtures.push(fixture);
		const { runtime, faux, tempDir } = fixture;
		const markerPath = `${tempDir}/${Math.random().toString(36).slice(2)}-escaped`;
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		let jobId = "";
		let logDir = "";
		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall(
						"bash",
						{
							command: `echo exit-start; sleep 0.5; echo escaped > '${markerPath}'; sleep 5`,
							blocking: false,
						},
						{ id: "exit-call" },
					),
				],
				{ stopReason: "toolUse" },
			),
			async (context) => {
				const handle = parseJobHandle(toolResultTextForCall(context, "exit-call"));
				jobId = handle.id;
				logDir = handle.logDir;
				logDirs.add(handle.logDir);
				// Let the shell start writing before disposing the runtime.
				await new Promise((resolve) => setTimeout(resolve, 120));
				return fauxAssistantMessage("started");
			},
		]);
		try {
			const startedAt = Date.now();
			const exitCode = await runPrintMode(runtime, { mode: "json", initialMessage: "run long job" });
			const elapsedMs = Date.now() - startedAt;
			expect(exitCode).toBe(0);
			expect(elapsedMs).toBeLessThan(3500);
			expect(errorSpy).toHaveBeenCalledWith(
				expect.stringContaining(`Cancelling 1 background job still running at exit: ${jobId}`),
			);
			expect(stdout.lines.join("")).not.toContain("Cancelling");
			const output = parseOutputLines();
			const jobStarted = output.find((line) => line.type === "job_started");
			const job = jobStarted?.job as Record<string, unknown> | undefined;
			expect(job?.id).toBe(jobId);
			expect(output.some((line) => line.type === "job_finished")).toBe(false);
			const bashMessage = output.find(
				(line) =>
					line.type === "message_end" &&
					typeof line.message === "object" &&
					line.message !== null &&
					(line.message as { role?: string }).role === "toolResult" &&
					(line.message as { toolName?: string }).toolName === "bash",
			);
			const details = (bashMessage?.message as { details?: { jobHandle?: boolean } } | undefined)?.details;
			expect(details?.jobHandle).toBe(true);
			await vi.waitFor(() => expect(existsSync(logDir)).toBe(false));
			await new Promise((resolve) => setTimeout(resolve, 700));
			expect(existsSync(markerPath)).toBe(false);
		} finally {
			await fixture.cleanup(true);
		}
	});
});
