import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
	fauxAssistantMessage,
	fauxToolCall,
	getSystemMessageText,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runPrintMode } from "../../../src/modes/print-mode.ts";
import { createJobRuntime, type JobRuntimeFixture } from "../tool-jobs-runtime.ts";

const stdout = vi.hoisted(() => ({ lines: [] as string[] }));

vi.mock("../../../src/core/output-guard.js", () => ({
	flushRawStdout: vi.fn(async () => {}),
	waitForRawStdoutBackpressure: vi.fn(async () => {}),
	writeRawStdout: (chunk: string) => {
		stdout.lines.push(chunk);
	},
}));

function agentNameFromContext(context: TranscriptContext): string {
	for (let index = context.messages.length - 1; index >= 0; index--) {
		const message = context.messages[index];
		if (message.role !== "system") continue;
		const match = getSystemMessageText(message).match(/You are agent "([^"]+)"/);
		if (match?.[1]) return match[1];
	}
	return "main";
}

function hasToolResult(context: TranscriptContext, toolName: string): boolean {
	return context.messages.some((message) => message.role === "toolResult" && message.toolName === toolName);
}

function lastUserText(context: TranscriptContext): string {
	for (let index = context.messages.length - 1; index >= 0; index--) {
		const message = context.messages[index];
		if (message.role !== "user") continue;
		if (typeof message.content === "string") return message.content;
		return message.content
			.filter((block) => block.type === "text")
			.map((block) => block.text)
			.join("\n");
	}
	return "";
}

function parseOutput(): Array<Record<string, unknown>> {
	return stdout.lines
		.flatMap((chunk) => chunk.split("\n"))
		.filter((line) => line.trim().length > 0)
		.map((line) => JSON.parse(line) as Record<string, unknown>);
}

function scriptedResponder(delayChild = false) {
	return async (context: TranscriptContext) => {
		const name = agentNameFromContext(context);
		if (name === "scout") {
			if (delayChild) await new Promise((resolve) => setTimeout(resolve, 20));
			return fauxAssistantMessage("child done");
		}
		if (lastUserText(context).includes("[message from agent scout")) return fauxAssistantMessage("final answer");
		if (hasToolResult(context, "spawn_agent")) return fauxAssistantMessage("waiting");
		return fauxAssistantMessage(
			[fauxToolCall("spawn_agent", { name: "scout", message: "work" }, { id: "spawn-print" })],
			{ stopReason: "toolUse" },
		);
	};
}

describe("agents in print mode", () => {
	const fixtures: JobRuntimeFixture[] = [];

	afterEach(async () => {
		stdout.lines = [];
		for (const fixture of fixtures.splice(0)) await fixture.cleanup(true);
	});

	it("waits for child reports and report-triggered runs before printing the final text", async () => {
		const fixture = await createJobRuntime({ autoBackgroundAfterMs: 10_000 });
		fixtures.push(fixture);
		fixture.faux.setResponder(scriptedResponder(true));

		const exitCode = await runPrintMode(fixture.runtime, { mode: "text", initialMessage: "start" });
		expect(exitCode).toBe(0);
		const output = stdout.lines.join("");
		expect(output).toContain("final answer\n");
		expect(output).not.toContain("waiting");
		const rootMessages = fixture.runtime.session.messages;
		const report = rootMessages.find((message) => message.role === "agent");
		expect(report).toMatchObject({ role: "agent", from: { name: "scout" } });
		expect(rootMessages.at(-1)).toMatchObject({
			role: "assistant",
			content: [{ type: "text", text: "final answer" }],
		});
	});

	it("uses the default child factory with inherited tools, cwd, and system prompt overrides", async () => {
		const fixture = await createJobRuntime({ autoBackgroundAfterMs: 10_000 });
		fixtures.push(fixture);
		const childCwd = join(fixture.tempDir, "child-cwd");
		mkdirSync(childCwd, { recursive: true });
		let capturedSystem = "";
		let capturedTools: string[] = [];
		fixture.faux.setResponder((context) => {
			capturedSystem = context.messages
				.filter((message) => message.role === "system")
				.map((message) => getSystemMessageText(message))
				.join("\n");
			capturedTools =
				(context.messages[0]?.role === "system" ? context.messages[0].toolsAdded : undefined)?.map(
					(tool) => tool.name,
				) ?? [];
			return fauxAssistantMessage("ok");
		});
		await fixture.runtime.session.agents.spawn({
			name: "child",
			message: "go",
			report: false,
			tools: [],
			cwd: childCwd,
			systemPrompt: "DEFAULT FACTORY PROMPT",
			settings: { images: { autoResize: false } },
		});
		await fixture.runtime.session.agents.waitForIdle();
		const info = fixture.runtime.session.agents.list().find((agent) => agent.name === "child");
		expect(info).toMatchObject({ cwd: childCwd, parentName: "main" });
		expect(capturedSystem).toContain("DEFAULT FACTORY PROMPT");
		expect(capturedSystem).not.toContain("- spawn_agent:");
		expect(capturedTools).toEqual([]);
	});

	it("emits typed tree and child events in JSON mode", async () => {
		const fixture = await createJobRuntime({ autoBackgroundAfterMs: 10_000 });
		fixtures.push(fixture);
		fixture.faux.setResponder(scriptedResponder(false));

		const exitCode = await runPrintMode(fixture.runtime, { mode: "json", initialMessage: "start" });
		expect(exitCode).toBe(0);
		const output = parseOutput();
		const updates = output.filter(
			(line) => line.type === "agent_update" && (line.agent as { name?: string } | undefined)?.name === "scout",
		);
		expect(updates.length).toBeGreaterThan(0);
		const childEvents = output.filter(
			(line) => line.type === "agent_event" && (line.agent as { name?: string } | undefined)?.name === "scout",
		);
		expect(childEvents.some((line) => (line.event as { type?: string }).type === "message_end")).toBe(true);
		const reportEvent = output.find(
			(line) =>
				line.type === "agent_message" &&
				line.kind === "report" &&
				(line.from as { name?: string } | undefined)?.name === "scout",
		);
		expect(reportEvent).toBeDefined();
		const reportMessage = output.find(
			(line) =>
				line.type === "message_end" &&
				(line.message as { role?: string } | undefined)?.role === "agent" &&
				(line.message as { from?: { name?: string } } | undefined)?.from?.name === "scout",
		);
		expect(reportMessage).toBeDefined();
		const messages = output
			.filter((line) => line.type === "message_end")
			.map((line) => line.message as { role?: string; content?: unknown });
		const lastAssistant = messages.filter((message) => message.role === "assistant").at(-1);
		expect(JSON.stringify(lastAssistant?.content)).toContain("final answer");
		expect(readFileSync(fixture.runtime.session.sessionFile!, "utf8")).toContain('"role":"agent"');
	});
});
