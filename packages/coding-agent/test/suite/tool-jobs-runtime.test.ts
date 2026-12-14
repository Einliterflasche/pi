import { existsSync, readFileSync, rmSync } from "node:fs";
import { fauxAssistantMessage, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import { registerFauxProvider, type ToolResultMessage } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI } from "../../src/index.ts";
import { getMessageText } from "./harness.ts";
import { createJobRuntime, type JobRuntimeFixture } from "./tool-jobs-runtime.ts";

function textOf(message: ToolResultMessage): string {
	return message.content
		.filter((part) => part.type === "text")
		.map((part) => part.text)
		.join("");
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

describe("background tool jobs in the agent runtime", () => {
	const fixtures: JobRuntimeFixture[] = [];
	const logDirs = new Set<string>();
	const unregisters: Array<() => void> = [];

	afterEach(async () => {
		while (unregisters.length > 0) unregisters.pop()?.();
		for (const directory of logDirs) {
			rmSync(directory, { recursive: true, force: true });
		}
		logDirs.clear();
		while (fixtures.length > 0) await fixtures.pop()?.cleanup();
	});

	it("cancels jobs on reload and newSession, suppresses stale hooks, and does not persist jobs across resume", async () => {
		const marker = `${Math.random().toString(36).slice(2)}-escaped`;
		const secondMarker = `${Math.random().toString(36).slice(2)}-second`;
		const hookJobIds: string[] = [];
		const finishedJobIds: string[] = [];
		const extensionFactory = (pi: ExtensionAPI): void => {
			pi.on("tool_result", (event) => {
				if (event.toolName === "bash" && event.jobId) hookJobIds.push(event.jobId);
			});
			pi.on("job_finished", (event) => {
				finishedJobIds.push(event.job.id);
			});
		};
		const fixture = await createJobRuntime({
			extensionFactories: [extensionFactory],
			autoBackgroundAfterMs: 10_000,
		});
		fixtures.push(fixture);
		const { runtime, tempDir } = fixture;
		let faux = fixture.faux;

		let quickJobId = "";
		faux.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("bash", { command: "echo quick-out", blocking: false }, { id: "quick-call" })],
				{ stopReason: "toolUse" },
			),
			(context) => {
				const handle = parseJobHandle(toolResultTextForCall(context, "quick-call"));
				quickJobId = handle.id;
				logDirs.add(handle.logDir);
				return fauxAssistantMessage(
					[fauxToolCall("await_job", { job_id: handle.id, blocking: true }, { id: "await-quick" })],
					{ stopReason: "toolUse" },
				);
			},
			fauxAssistantMessage("quick done"),
		]);
		await runtime.session.prompt("quick job");
		expect(quickJobId).not.toBe("");
		const quickLogDir = runtime.session.agent.jobs.get(quickJobId)!.files!.directory;
		expect(existsSync(`${quickLogDir}/input.json`)).toBe(true);
		const firstMessages = runtime.session.messages;
		expect(
			firstMessages.some(
				(message) =>
					message.role === "custom" &&
					message.customType === "job_result" &&
					getMessageText(message).includes("quick-out"),
			),
		).toBe(true);
		const firstSessionFile = runtime.session.sessionFile;
		expect(firstSessionFile && existsSync(firstSessionFile)).toBe(true);

		let longJobId = "";
		let longLogDir = "";
		const markerPath = `${tempDir}/${marker}`;
		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall(
						"bash",
						{
							command: `echo long-start; sleep 0.4; echo escaped > '${markerPath}'; sleep 1`,
							blocking: false,
						},
						{ id: "long-call" },
					),
				],
				{ stopReason: "toolUse" },
			),
			(context) => {
				const handle = parseJobHandle(toolResultTextForCall(context, "long-call"));
				longJobId = handle.id;
				longLogDir = handle.logDir;
				logDirs.add(handle.logDir);
				return fauxAssistantMessage("long started");
			},
		]);
		await runtime.session.prompt("long job");
		expect(runtime.session.agent.jobs.get(longJobId)?.status).toBe("running");
		await vi.waitFor(
			() =>
				expect(
					existsSync(`${longLogDir}/stdout.log`) &&
						readFileSync(`${longLogDir}/stdout.log`, "utf-8").includes("long-start"),
				).toBe(true),
			{ timeout: 1000 },
		);

		await runtime.session.reload();
		expect(runtime.session.agent.jobs.list()).toEqual([]);
		expect(runtime.session.agent.jobs.get(longJobId)).toBeUndefined();
		await new Promise((resolve) => setTimeout(resolve, 700));
		expect(existsSync(markerPath)).toBe(false);
		expect(existsSync(longLogDir)).toBe(false);
		expect(existsSync(quickLogDir)).toBe(false);
		expect(finishedJobIds).not.toContain(longJobId);
		expect(hookJobIds).not.toContain(longJobId);

		// AgentSession.reload() resets the global API registry; re-register the faux API for later prompts.
		const replacementFaux = registerFauxProvider({
			api: fixture.faux.api,
			provider: fixture.faux.getModel().provider,
		});
		unregisters.push(() => replacementFaux.unregister());
		faux = replacementFaux;

		let secondJobId = "";
		let secondLogDir = "";
		const secondMarkerPath = `${tempDir}/${secondMarker}`;
		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall(
						"bash",
						{
							command: `echo second-start; sleep 0.4; echo escaped > '${secondMarkerPath}'; sleep 1`,
							blocking: false,
						},
						{ id: "second-call" },
					),
				],
				{ stopReason: "toolUse" },
			),
			(context) => {
				const handle = parseJobHandle(toolResultTextForCall(context, "second-call"));
				secondJobId = handle.id;
				secondLogDir = handle.logDir;
				logDirs.add(handle.logDir);
				return fauxAssistantMessage("second started");
			},
		]);
		await runtime.session.prompt("second long job");
		expect(runtime.session.agent.jobs.get(secondJobId)?.status).toBe("running");
		await vi.waitFor(
			() =>
				expect(
					existsSync(`${secondLogDir}/stdout.log`) &&
						readFileSync(`${secondLogDir}/stdout.log`, "utf-8").includes("second-start"),
				).toBe(true),
			{ timeout: 1000 },
		);
		await runtime.newSession();
		expect(runtime.session.sessionFile).not.toBe(firstSessionFile);
		expect(runtime.session.agent.jobs.list()).toEqual([]);
		expect(runtime.session.sessionManager.getBranch().some((entry) => entry.type === "message")).toBe(false);
		await new Promise((resolve) => setTimeout(resolve, 700));
		expect(existsSync(secondMarkerPath)).toBe(false);
		expect(existsSync(secondLogDir)).toBe(false);
		expect(finishedJobIds).not.toContain(secondJobId);
		expect(hookJobIds).not.toContain(secondJobId);

		await runtime.switchSession(firstSessionFile!);
		expect(runtime.session.messages.some((message) => message.role === "toolResult")).toBe(true);
		expect(runtime.session.agent.jobs.list()).toEqual([]);
		expect(
			runtime.session.messages.some(
				(message) =>
					message.role === "custom" &&
					message.customType === "job_result" &&
					getMessageText(message).includes("quick-out"),
			),
		).toBe(true);

		faux.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("await_job", { job_id: quickJobId, blocking: true }, { id: "await-resumed" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("resumed"),
		]);
		await runtime.session.prompt("await old job");
		const resumedAwait = runtime.session.messages.findLast(
			(message): message is ToolResultMessage => message.role === "toolResult" && message.toolName === "await_job",
		);
		expect(resumedAwait?.isError).toBe(true);
		expect(resumedAwait && textOf(resumedAwait)).toContain("was not found");
		expect(runtime.session.agent.jobs.list()).toEqual([]);
	});

	it("applies autoBackgroundAfterMs from settings through createAgentSession", async () => {
		const fixture = await createJobRuntime({ settings: { autoBackgroundAfterMs: 25 } });
		fixtures.push(fixture);
		const { runtime, faux } = fixture;
		faux.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("bash", { command: "sleep 0.12; echo setting-done" }, { id: "setting-call" })],
				{ stopReason: "toolUse" },
			),
			(context) => {
				const handle = parseJobHandle(toolResultTextForCall(context, "setting-call"));
				logDirs.add(handle.logDir);
				return fauxAssistantMessage(
					[fauxToolCall("await_job", { job_id: handle.id, blocking: true }, { id: "await-setting" })],
					{ stopReason: "toolUse" },
				);
			},
			fauxAssistantMessage("done"),
		]);
		await runtime.session.prompt("setting");
		const bashResult = runtime.session.messages.find(
			(message): message is ToolResultMessage => message.role === "toolResult" && message.toolName === "bash",
		);
		expect(bashResult && textOf(bashResult)).toContain("moved to background");
		const awaitResult = runtime.session.messages.findLast(
			(message): message is ToolResultMessage => message.role === "toolResult" && message.toolName === "await_job",
		);
		expect(awaitResult?.isError).toBe(false);
		expect(awaitResult && textOf(awaitResult)).toContain("completed");
		expect(
			getMessageText(
				runtime.session.messages.find(
					(message) => message.role === "custom" && message.customType === "job_result",
				),
			),
		).toContain("setting-done");
	});
});
