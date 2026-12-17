import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
	fauxAssistantMessage,
	fauxToolCall,
	getSystemMessageText,
	type ToolResultMessage,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { convertToLlm, formatAgentMessageHeader } from "../../../src/core/messages.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { createHarness, getMessageText, getToolResult, type Harness } from "../harness.ts";

function agentNameFromContext(context: TranscriptContext): string {
	for (let index = context.messages.length - 1; index >= 0; index--) {
		const message = context.messages[index];
		if (message.role !== "system") continue;
		const match = getSystemMessageText(message).match(/You are agent "([^"]+)"/);
		if (match?.[1]) return match[1];
	}
	return "main";
}

function systemText(context: TranscriptContext): string {
	return context.messages
		.filter((message) => message.role === "system")
		.map((message) => getSystemMessageText(message))
		.join("\n");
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

function hasToolResult(context: TranscriptContext, toolName: string): boolean {
	return context.messages.some((message) => message.role === "toolResult" && message.toolName === toolName);
}

function findToolResult(messages: AgentMessage[], toolName: string): ToolResultMessage | undefined {
	return messages.find(
		(message): message is ToolResultMessage => message.role === "toolResult" && message.toolName === toolName,
	);
}

function toolResultText(context: TranscriptContext, toolName: string): string {
	const message = context.messages.findLast(
		(candidate) => candidate.role === "toolResult" && candidate.toolName === toolName,
	);
	if (!message || message.role !== "toolResult") return "";
	if (typeof message.content === "string") return message.content;
	return message.content
		.filter((block) => block.type === "text")
		.map((block) => block.text)
		.join("\n");
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

const harnesses: Harness[] = [];
const tempDirs: string[] = [];

afterEach(() => {
	for (const harness of harnesses.splice(0)) harness.cleanup();
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function setup(responder: Parameters<Harness["setResponder"]>[0], options?: Parameters<typeof createHarness>[0]) {
	const harness = await createHarness(options);
	harnesses.push(harness);
	harness.setResponder(responder);
	return harness;
}

describe("agents E2E: spawning, reporting, and transcripts", () => {
	it("spawns asynchronously and reports the final message to an idle parent", async () => {
		const harness = await setup((context) => {
			const name = agentNameFromContext(context);
			if (name === "scout") return fauxAssistantMessage("child done");
			if (lastUserText(context).includes("[message from agent scout")) return fauxAssistantMessage("parent got it");
			if (hasToolResult(context, "spawn_agent")) return fauxAssistantMessage("spawned");
			return fauxAssistantMessage(
				[fauxToolCall("spawn_agent", { name: "scout", message: "do the work" }, { id: "spawn-call" })],
				{ stopReason: "toolUse" },
			);
		});
		await harness.session.prompt("start");
		await harness.session.agents.waitForIdle();

		const report = harness.session.messages.find((message) => message.role === "agent");
		expect(report).toMatchObject({ role: "agent", from: { name: "scout" } });
		expect(getMessageText(report)).toBe("child done");
		expect(harness.session.messages.at(-1)).toMatchObject({
			role: "assistant",
			content: [{ type: "text", text: "parent got it" }],
		});
		const listed = harness.session.agents.list();
		expect(listed.map((agent) => agent.name)).toEqual(["main", "scout"]);
		expect(listed.find((agent) => agent.name === "scout")?.parentName).toBe("main");
		expect(listed.find((agent) => agent.name === "main")?.isCaller).toBe(true);
	});

	it("automatically reports a failed run to the requester", async () => {
		const harness = await setup((context) =>
			agentNameFromContext(context) === "broken"
				? fauxAssistantMessage("", { stopReason: "error", errorMessage: "invalid request" })
				: fauxAssistantMessage("failure received"),
		);
		await harness.session.agents.spawn({ name: "broken", message: "work" });
		await harness.session.agents.waitForIdle();
		const reports = harness.session.messages.filter((message) => message.role === "agent");
		expect(reports.map(getMessageText)).toEqual(['Agent "broken" failed: invalid request']);
	});

	it("honors report false and converts agent messages into user context with a sender header", async () => {
		const harness = await setup((context) => {
			const name = agentNameFromContext(context);
			if (name === "quiet") return fauxAssistantMessage("quiet done");
			if (hasToolResult(context, "spawn_agent")) return fauxAssistantMessage("finished");
			return fauxAssistantMessage(
				[fauxToolCall("spawn_agent", { name: "quiet", message: "work", report: false }, { id: "spawn-quiet" })],
				{ stopReason: "toolUse" },
			);
		});
		await harness.session.prompt("start");
		await harness.session.agents.waitForIdle();
		expect(harness.session.messages.some((message) => message.role === "agent")).toBe(false);
		expect(harness.session.agents.list().map((agent) => agent.name)).toEqual(["main", "quiet"]);

		const converted = convertToLlm([
			{
				role: "agent",
				from: { name: "scout", sessionId: "s1" },
				content: "hello",
				timestamp: 1,
			},
		]);
		expect(converted).toEqual([
			{
				role: "user",
				content: [{ type: "text", text: `${formatAgentMessageHeader({ name: "scout", sessionId: "s1" })}\nhello` }],
				timestamp: 1,
			},
		]);
	});

	it("persists ordinary child session files and forks parent context without the spawn turn", async () => {
		const projectDir = mkdtempSync(join(tmpdir(), "pi-agents-fork-"));
		tempDirs.push(projectDir);
		const sessionDir = join(projectDir, "sessions");
		const sessionManager = SessionManager.create(projectDir, sessionDir);
		const harness = await setup(
			(context) => {
				const name = agentNameFromContext(context);
				if (name === "scout") {
					expect(lastUserText(context)).toContain("[message from agent main");
					expect(context.messages.some((message) => message.role === "assistant")).toBe(false);
					return fauxAssistantMessage("forked done");
				}
				if (lastUserText(context).includes("[message from agent scout")) return fauxAssistantMessage("done");
				if (hasToolResult(context, "spawn_agent")) return fauxAssistantMessage("spawned");
				return fauxAssistantMessage(
					[
						fauxToolCall(
							"spawn_agent",
							{ name: "scout", fork: true, message: "continue from here" },
							{ id: "fork-spawn" },
						),
					],
					{ stopReason: "toolUse" },
				);
			},
			{ sessionManager },
		);
		await harness.session.prompt("ask the parent");
		await harness.session.agents.waitForIdle();

		const info = harness.session.agents.list().find((agent) => agent.name === "scout");
		expect(info?.sessionFile).toBeTruthy();
		expect(info?.sessionFile?.startsWith(sessionDir)).toBe(true);
		expect(existsSync(info!.sessionFile!)).toBe(true);
		const childEntries = readFileSync(info!.sessionFile!, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as Record<string, unknown>);
		expect(childEntries[0]).toMatchObject({
			type: "session",
			parentSession: harness.session.sessionFile,
			cwd: projectDir,
		});
		const childMessages = childEntries
			.filter((entry) => entry.type === "message")
			.map((entry) => (entry as { message: { role: string; content?: unknown } }).message);
		expect(childMessages.some((message) => message.role === "user")).toBe(true);
		expect(
			childMessages.some(
				(message) => message.role === "assistant" && JSON.stringify(message.content ?? "").includes("spawn_agent"),
			),
		).toBe(false);
		expect(
			harness.session.messages.some(
				(message) =>
					message.role === "assistant" && JSON.stringify(message.content).includes('"name":"spawn_agent"'),
			),
		).toBe(true);
	});

	it("applies per-spawn model, tools, cwd, and system prompt overrides", async () => {
		const cwdRoot = mkdtempSync(join(tmpdir(), "pi-agents-overrides-"));
		tempDirs.push(cwdRoot);
		const childCwd = join(cwdRoot, "child-cwd");
		mkdirSync(childCwd);
		let capturedSystem = "";
		let capturedModel = "";
		const harness = await setup(
			(context, _options, _state, model) => {
				capturedSystem = systemText(context);
				capturedModel = model.id;
				return fauxAssistantMessage("ok");
			},
			{
				models: [
					{ id: "faux-1", reasoning: false },
					{ id: "fast", reasoning: true },
				],
			},
		);
		await harness.session.agents.spawn({
			name: "custom",
			model: "faux/fast",
			thinkingLevel: "high",
			tools: [],
			cwd: childCwd,
			systemPrompt: "CUSTOM CHILD PROMPT",
		});
		await harness.session.agents.send("custom", "hi");
		await harness.session.agents.waitForIdle();

		const info = harness.session.agents.list().find((agent) => agent.name === "custom");
		expect(info).toMatchObject({ model: "faux/fast", cwd: childCwd });
		expect(capturedModel).toBe("fast");
		expect(capturedSystem).toContain("CUSTOM CHILD PROMPT");
		expect(capturedSystem).not.toContain("- spawn_agent:");
	});

	it("rejects duplicate names while live and frees names after stop", async () => {
		const harness = await setup(() => fauxAssistantMessage("ok"));
		await harness.session.agents.spawn({ name: "worker" });
		await expect(harness.session.agents.spawn({ name: "worker" })).rejects.toThrow('Agent "worker" already exists');
		await harness.session.agents.stop("worker");
		await expect(harness.session.agents.spawn({ name: "worker" })).resolves.toMatchObject({ name: "worker" });
	});

	it("auto-names agents in order and lists session information", async () => {
		const harness = await setup(() => fauxAssistantMessage("ok"));
		const first = await harness.session.agents.spawn();
		const second = await harness.session.agents.spawn();
		expect([first.name, second.name]).toEqual(["agent-1", "agent-2"]);
		const list = harness.session.agents.list();
		expect(list).toHaveLength(3);
		expect(list[0]).toMatchObject({ name: "main", isRoot: true, isCaller: true, status: "idle" });
		expect(list[1]).toMatchObject({ name: "agent-1", parentName: "main", isCaller: false });
	});
});

describe("agents E2E: messaging and awaiting", () => {
	it("injects send_message into a busy agent's current run and reports once", async () => {
		const scoutGate = deferred();
		let scoutCalls = 0;
		const harness = await setup(async (context) => {
			const name = agentNameFromContext(context);
			if (name === "scout") {
				scoutCalls++;
				if (scoutCalls === 1) {
					await scoutGate.promise;
					return fauxAssistantMessage("first");
				}
				expect(lastUserText(context)).toContain("[message from agent main");
				expect(lastUserText(context)).toContain("injected");
				return fauxAssistantMessage("saw injected");
			}
			if (lastUserText(context).includes("[message from agent scout")) return fauxAssistantMessage("parent done");
			if (hasToolResult(context, "send_message")) return fauxAssistantMessage("sent");
			if (hasToolResult(context, "spawn_agent")) {
				return fauxAssistantMessage(
					[fauxToolCall("send_message", { to: "scout", message: "injected" }, { id: "injected-call" })],
					{ stopReason: "toolUse" },
				);
			}
			return fauxAssistantMessage(
				[fauxToolCall("spawn_agent", { name: "scout", message: "hold on" }, { id: "spawn-hold" })],
				{ stopReason: "toolUse" },
			);
		});

		await harness.session.prompt("start");
		await vi.waitFor(() => {
			expect(
				getToolResult(harness, "send_message")
					.content.map((part) => ("text" in part ? part.text : ""))
					.join(""),
			).toContain("injected");
		});
		scoutGate.resolve();
		await harness.session.agents.waitForIdle();

		const scout = harness.session.agents.view("scout");
		const agentMessages = scout.messages.filter((message) => message.role === "agent");
		expect(agentMessages).toHaveLength(2);
		expect(getMessageText(agentMessages[1])).toContain("injected");
		expect(
			scout.messages.some((message) => message.role === "assistant" && getMessageText(message) === "saw injected"),
		).toBe(true);
		const reports = harness.session.messages.filter(
			(message) => message.role === "agent" && message.from.name === "scout",
		);
		expect(reports).toHaveLength(1);
		expect(getMessageText(reports[0])).toBe("saw injected");
	});

	it("lets an agent ask its parent and wait for input without ending its run", async () => {
		let scoutCalls = 0;
		const harness = await setup((context) => {
			const name = agentNameFromContext(context);
			if (name === "scout") {
				scoutCalls++;
				if (scoutCalls === 1) {
					return fauxAssistantMessage(
						[
							fauxToolCall(
								"send_message",
								{ to: "parent", message: "what is the secret?", report: false },
								{ id: "ask-parent" },
							),
						],
						{ stopReason: "toolUse" },
					);
				}
				if (scoutCalls === 2) {
					return fauxAssistantMessage(
						[fauxToolCall("wait_for_input", { timeoutMs: 5000 }, { id: "wait-answer" })],
						{ stopReason: "toolUse" },
					);
				}
				expect(lastUserText(context)).toContain("answer is 42");
				expect(toolResultText(context, "wait_for_input")).toContain("Message from main");
				return fauxAssistantMessage("scout finished");
			}
			if (hasToolResult(context, "send_message")) return fauxAssistantMessage("answered");
			if (lastUserText(context).includes("[message from agent scout")) {
				if (lastUserText(context).includes("what is the secret")) {
					return fauxAssistantMessage(
						[fauxToolCall("send_message", { to: "scout", message: "answer is 42" }, { id: "answer-scout" })],
						{ stopReason: "toolUse" },
					);
				}
				if (lastUserText(context).includes("scout finished")) return fauxAssistantMessage("parent done");
			}
			if (hasToolResult(context, "spawn_agent")) return fauxAssistantMessage("waiting");
			return fauxAssistantMessage(
				[fauxToolCall("spawn_agent", { name: "scout", message: "ask me" }, { id: "spawn-question" })],
				{ stopReason: "toolUse" },
			);
		});

		await harness.session.prompt("start");
		await harness.session.agents.waitForIdle();

		const scout = harness.session.agents.view("scout");
		const scoutAgentMessages = scout.messages.filter((message) => message.role === "agent");
		expect(scoutAgentMessages).toHaveLength(2);
		expect(getMessageText(scoutAgentMessages[1])).toBe("answer is 42");
		const waitResult = findToolResult(scout.messages, "wait_for_input");
		expect(waitResult && getMessageText(waitResult)).toContain("Message from main");
		expect(scout.messages.at(-1)).toMatchObject({ role: "assistant" });
		expect(getMessageText(scout.messages.at(-1)!)).toBe("scout finished");
		const scoutFromMessages = harness.session.messages.filter(
			(message) => message.role === "agent" && message.from.name === "scout",
		);
		expect(scoutFromMessages.filter((message) => getMessageText(message) === "what is the secret?")).toHaveLength(1);
		expect(scoutFromMessages.filter((message) => getMessageText(message) === "scout finished")).toHaveLength(1);
	});

	it("returns a timeout wake from wait_for_input without ending early", async () => {
		const harness = await setup((context) => {
			const name = agentNameFromContext(context);
			if (name === "scout") {
				if (hasToolResult(context, "wait_for_input")) return fauxAssistantMessage("still here");
				return fauxAssistantMessage([fauxToolCall("wait_for_input", { timeoutMs: 5 }, { id: "short-wait" })], {
					stopReason: "toolUse",
				});
			}
			if (hasToolResult(context, "spawn_agent")) return fauxAssistantMessage("done");
			return fauxAssistantMessage(
				[fauxToolCall("spawn_agent", { name: "scout", message: "wait briefly" }, { id: "spawn-wait" })],
				{ stopReason: "toolUse" },
			);
		});
		await harness.session.prompt("start");
		await harness.session.agents.waitForIdle();
		const scout = harness.session.agents.view("scout");
		const waitResult = findToolResult(scout.messages, "wait_for_input");
		expect(waitResult?.details).toMatchObject({ wake: { type: "timeout" } });
		expect(getMessageText(waitResult!)).toContain("No input arrived");
	});

	it("interrupts await_agent on an incoming message and includes the target result on completion", async () => {
		const scoutGate = deferred();
		let scoutCalls = 0;
		let awaitStartedResolve!: () => void;
		const awaitStarted = new Promise<void>((resolve) => {
			awaitStartedResolve = resolve;
		});
		const harness = await setup(async (context) => {
			const name = agentNameFromContext(context);
			if (name === "scout") {
				scoutCalls++;
				if (scoutCalls === 1) {
					await scoutGate.promise;
					return fauxAssistantMessage(
						[
							fauxToolCall(
								"send_message",
								{ to: "parent", message: "interrupting question", report: false },
								{ id: "q" },
							),
						],
						{ stopReason: "toolUse" },
					);
				}
				return fauxAssistantMessage("scout complete");
			}
			if (lastUserText(context).includes("[message from agent scout")) {
				if (lastUserText(context).includes("interrupting question"))
					return fauxAssistantMessage("handled question");
				if (lastUserText(context).includes("scout complete")) return fauxAssistantMessage("got report");
			}
			if (hasToolResult(context, "await_agent")) return fauxAssistantMessage("after interrupted");
			if (hasToolResult(context, "spawn_agent")) {
				return fauxAssistantMessage([fauxToolCall("await_agent", { name: "scout" }, { id: "await-call" })], {
					stopReason: "toolUse",
				});
			}
			return fauxAssistantMessage(
				[fauxToolCall("spawn_agent", { name: "scout", message: "work" }, { id: "spawn-await" })],
				{ stopReason: "toolUse" },
			);
		});
		harness.session.subscribe((event) => {
			if (event.type === "tool_execution_start" && event.toolName === "await_agent") awaitStartedResolve();
		});

		const promptPromise = harness.session.prompt("start");
		await awaitStarted;
		scoutGate.resolve();
		await promptPromise;
		await harness.session.agents.waitForIdle();

		const awaitResult = findToolResult(harness.session.messages, "await_agent");
		expect(awaitResult?.details).toMatchObject({ outcome: "interrupted", interruptedBy: "scout" });
		expect(getMessageText(awaitResult!)).toContain("Interrupted by a message from scout");
		expect(
			harness.session.messages.some(
				(message) =>
					message.role === "agent" &&
					message.from.name === "scout" &&
					getMessageText(message) === "interrupting question",
			),
		).toBe(true);
	});

	it("delivers a single separate report when await_agent wakes", async () => {
		const scoutGate = deferred();
		let awaitStartedResolve!: () => void;
		const awaitStarted = new Promise<void>((resolve) => {
			awaitStartedResolve = resolve;
		});
		const harness = await setup(async (context) => {
			const name = agentNameFromContext(context);
			if (name === "scout") {
				await scoutGate.promise;
				return fauxAssistantMessage("awaited result");
			}
			if (hasToolResult(context, "await_agent")) return fauxAssistantMessage("got awaited");
			if (hasToolResult(context, "spawn_agent")) {
				return fauxAssistantMessage([fauxToolCall("await_agent", { name: "scout" }, { id: "await-report" })], {
					stopReason: "toolUse",
				});
			}
			return fauxAssistantMessage(
				[fauxToolCall("spawn_agent", { name: "scout", message: "work" }, { id: "spawn-await-report" })],
				{ stopReason: "toolUse" },
			);
		});
		harness.session.subscribe((event) => {
			if (event.type === "tool_execution_start" && event.toolName === "await_agent") awaitStartedResolve();
		});

		const promptPromise = harness.session.prompt("start");
		await awaitStarted;
		scoutGate.resolve();
		await promptPromise;
		await harness.session.agents.waitForIdle();

		const awaitResult = findToolResult(harness.session.messages, "await_agent");
		expect(awaitResult?.details).toMatchObject({ outcome: "completed" });
		expect(getMessageText(awaitResult!)).toBe('Agent "scout" completed.');
		const reports = harness.session.messages.filter(
			(message) => message.role === "agent" && message.from.name === "scout",
		);
		expect(reports.map(getMessageText)).toEqual(["awaited result"]);
	});

	it("reports the final message once to every requester whose message joined the run", async () => {
		const scoutGate = deferred();
		let scoutCalls = 0;
		const harness = await setup(async (context) => {
			const name = agentNameFromContext(context);
			if (name === "scout") {
				scoutCalls++;
				if (scoutCalls === 1) {
					await scoutGate.promise;
					return fauxAssistantMessage("first");
				}
				expect(lastUserText(context)).toContain("from worker");
				return fauxAssistantMessage("scout final");
			}
			if (name === "worker") {
				if (lastUserText(context).includes("[message from agent scout")) return fauxAssistantMessage("worker got");
				if (hasToolResult(context, "send_message")) return fauxAssistantMessage("worker sent");
				return fauxAssistantMessage(
					[fauxToolCall("send_message", { to: "scout", message: "from worker" }, { id: "worker-to-scout" })],
					{ stopReason: "toolUse" },
				);
			}
			if (lastUserText(context).includes("[message from agent scout")) return fauxAssistantMessage("main got");
			if (hasToolResult(context, "spawn_agent")) return fauxAssistantMessage("spawned");
			return fauxAssistantMessage(
				[fauxToolCall("spawn_agent", { name: "scout", message: "hold" }, { id: "spawn-fanout" })],
				{ stopReason: "toolUse" },
			);
		});
		await harness.session.prompt("start");
		await harness.session.agents.spawn({ name: "worker" });
		await harness.session.agents.send("worker", "talk to scout");
		await vi.waitFor(() => {
			expect(findToolResult(harness.session.agents.view("worker").messages, "send_message")).toBeDefined();
		});
		scoutGate.resolve();
		await harness.session.agents.waitForIdle();

		const scoutReportsInMain = harness.session.messages.filter(
			(message) =>
				message.role === "agent" && message.from.name === "scout" && getMessageText(message) === "scout final",
		);
		const scoutReportsInWorker = harness.session.agents
			.view("worker")
			.messages.filter(
				(message) =>
					message.role === "agent" && message.from.name === "scout" && getMessageText(message) === "scout final",
			);
		expect(scoutReportsInMain).toHaveLength(1);
		expect(scoutReportsInWorker).toHaveLength(1);
		expect(getMessageText(harness.session.messages.at(-1)!)).toBe("main got");
		expect(getMessageText(harness.session.agents.view("worker").messages.at(-1)!)).toBe("worker got");
	});

	it("drops the report when an agent is stopped while running", async () => {
		const scoutGate = deferred();
		const harness = await setup(async (context) => {
			const name = agentNameFromContext(context);
			if (name === "scout") {
				await scoutGate.promise;
				return fauxAssistantMessage("late result");
			}
			if (lastUserText(context).includes("[message from agent scout")) {
				return fauxAssistantMessage("should not happen");
			}
			if (hasToolResult(context, "spawn_agent")) return fauxAssistantMessage("spawned");
			return fauxAssistantMessage(
				[fauxToolCall("spawn_agent", { name: "scout", message: "hold" }, { id: "spawn-stop-running" })],
				{ stopReason: "toolUse" },
			);
		});
		await harness.session.prompt("start");
		await vi.waitFor(() =>
			expect(harness.session.agents.list().find((agent) => agent.name === "scout")?.status).toBe("running"),
		);
		const stopping = harness.session.agents.stop("scout");
		scoutGate.resolve();
		await stopping;
		await harness.session.agents.waitForIdle();
		expect(harness.session.messages.some((message) => message.role === "agent")).toBe(false);
		expect(getMessageText(harness.session.messages.at(-1)!)).toBe("spawned");
		expect(harness.session.agents.list().map((agent) => agent.name)).toEqual(["main"]);
	});

	it("resolves a pending await with stopped when the agent is stopped", async () => {
		const gate = deferred();
		const harness = await setup(async () => {
			await gate.promise;
			return fauxAssistantMessage("never");
		});
		await harness.session.agents.spawn({ name: "slow" });
		await harness.session.agents.send("slow", "go");
		await vi.waitFor(() =>
			expect(harness.session.agents.list().find((agent) => agent.name === "slow")?.status).toBe("running"),
		);
		const awaiting = harness.session.agents.await("slow");
		await harness.session.agents.stop("slow");
		await expect(awaiting).resolves.toMatchObject({ outcome: "stopped" });
		gate.resolve();
	});
});

describe("agents E2E: stop, usage, and wake notifications", () => {
	it("stops descendants recursively and detaches them on non-recursive stop", async () => {
		const harness = await setup((context) => {
			const name = agentNameFromContext(context);
			if (name.startsWith("worker")) {
				if (!hasToolResult(context, "spawn_agent")) {
					const childName = name === "worker" ? "grandchild" : "grandchild2";
					return fauxAssistantMessage(
						[
							fauxToolCall(
								"spawn_agent",
								{ name: childName, message: "work", report: false },
								{ id: `spawn-${childName}` },
							),
						],
						{ stopReason: "toolUse" },
					);
				}
				return fauxAssistantMessage(`${name} done`);
			}
			if (name.startsWith("grandchild")) return fauxAssistantMessage(`${name} done`);
			return fauxAssistantMessage("root");
		});

		await harness.session.agents.spawn({ name: "worker" });
		await harness.session.agents.send("worker", "spawn");
		await harness.session.agents.waitForIdle();
		expect(harness.session.agents.list().map((agent) => agent.name)).toEqual(["main", "worker", "grandchild"]);
		const recursive = await harness.session.agents.stop("worker");
		expect(recursive.stopped).toEqual(["grandchild", "worker"]);
		expect(harness.session.agents.list().map((agent) => agent.name)).toEqual(["main"]);

		await harness.session.agents.spawn({ name: "worker2" });
		await harness.session.agents.send("worker2", "spawn");
		await harness.session.agents.waitForIdle();
		expect(harness.session.agents.list().map((agent) => agent.name)).toEqual(["main", "worker2", "grandchild2"]);
		const detached = await harness.session.agents.stop("worker2", { recursive: false });
		expect(detached.stopped).toEqual(["worker2"]);
		const remaining = harness.session.agents.list();
		expect(remaining.map((agent) => agent.name)).toEqual(["main", "grandchild2"]);
		expect(remaining.find((agent) => agent.name === "grandchild2")?.parentName).toBeUndefined();
		await harness.session.agents.stop("grandchild2");
	});

	it("mirrors descendant usage into root session usage entries once per response", async () => {
		const harness = await setup((context) => {
			const name = agentNameFromContext(context);
			if (name === "costly") {
				if (!hasToolResult(context, "list_agents")) {
					return fauxAssistantMessage([fauxToolCall("list_agents", {}, { id: "list-call" })], {
						stopReason: "toolUse",
					});
				}
				return fauxAssistantMessage("costly done");
			}
			if (lastUserText(context).includes("[message from agent costly")) return fauxAssistantMessage("parent done");
			if (hasToolResult(context, "spawn_agent")) return fauxAssistantMessage("spawned");
			return fauxAssistantMessage(
				[fauxToolCall("spawn_agent", { name: "costly", message: "spend tokens" }, { id: "spawn-costly" })],
				{ stopReason: "toolUse" },
			);
		});
		await harness.session.prompt("start");
		await harness.session.agents.waitForIdle();
		const usageEntries = harness.session.sessionManager
			.getEntries()
			.filter((entry) => entry.type === "usage" && entry.kind === "agent");
		expect(usageEntries).toHaveLength(2);
		expect(usageEntries.every((entry) => entry.type === "usage" && entry.note === "costly")).toBe(true);
		const stats = harness.session.getSessionStats();
		expect(stats.tokens.total).toBeGreaterThan(0);
	});

	it("wakes wait_for_input with pi.notify notifications", async () => {
		const harness = await setup(
			(context) => {
				const name = agentNameFromContext(context);
				if (name === "notified") {
					if (hasToolResult(context, "wait_for_input")) return fauxAssistantMessage("woke up");
					if (hasToolResult(context, "schedule_notify")) {
						return fauxAssistantMessage(
							[fauxToolCall("wait_for_input", { timeoutMs: 500 }, { id: "wait-notify" })],
							{ stopReason: "toolUse" },
						);
					}
					return fauxAssistantMessage([fauxToolCall("schedule_notify", {}, { id: "schedule-notify" })], {
						stopReason: "toolUse",
					});
				}
				return fauxAssistantMessage("root");
			},
			{
				extensionFactories: [
					(pi) => {
						pi.registerTool({
							name: "schedule_notify",
							label: "schedule_notify",
							description: "Schedule a test notification",
							parameters: Type.Object({}),
							execute: async () => {
								setTimeout(() => pi.notify("test-wake", { value: 1 }), 25);
								return { content: [{ type: "text", text: "scheduled" }], details: {} };
							},
						});
					},
				],
			},
		);
		await harness.session.agents.spawn({ name: "notified", message: "go", report: false });
		await harness.session.agents.waitForIdle();
		const scout = harness.session.agents.view("notified");
		const waitResult = findToolResult(scout.messages, "wait_for_input");
		expect(waitResult?.details).toMatchObject({
			wake: { type: "notification", notification: "test-wake", data: { value: 1 } },
		});
		expect(getMessageText(scout.messages.at(-1)!)).toBe("woke up");
	});
});
describe("agents E2E: overrides, jobs, and lifecycle", () => {
	it("isolates child settings overrides from the parent", async () => {
		let parentSettingBefore = true;
		const harness = await setup(
			(context) => {
				const name = agentNameFromContext(context);
				if (name === "settings-child") {
					if (hasToolResult(context, "read_setting")) {
						expect(toolResultText(context, "read_setting")).toContain("false");
						return fauxAssistantMessage("settings checked");
					}
					return fauxAssistantMessage([fauxToolCall("read_setting", {}, { id: "read-setting" })], {
						stopReason: "toolUse",
					});
				}
				return fauxAssistantMessage("root");
			},
			{
				extensionFactories: [
					(pi) => {
						pi.registerTool({
							name: "read_setting",
							label: "read_setting",
							description: "Read image autoResize setting",
							parameters: Type.Object({}),
							execute: async () => ({
								content: [{ type: "text", text: String(pi.getSettings().images?.autoResize) }],
								details: {},
							}),
						});
					},
				],
			},
		);
		parentSettingBefore = harness.session.settingsManager.getSettings().images?.autoResize !== false;
		await harness.session.agents.spawn({
			name: "settings-child",
			message: "check",
			report: false,
			settings: { images: { autoResize: false } },
		});
		await harness.session.agents.waitForIdle();
		expect(harness.session.settingsManager.getSettings().images?.autoResize !== false).toBe(parentSettingBefore);
		const child = harness.session.agents.view("settings-child");
		expect(getMessageText(child.messages.at(-1)!)).toBe("settings checked");
	});

	it("wakes wait_for_input on a background job and returns its id and status", async () => {
		let jobId = "";
		const harness = await setup((context) => {
			const name = agentNameFromContext(context);
			if (name === "jobber") {
				if (!hasToolResult(context, "bash")) {
					return fauxAssistantMessage(
						[
							fauxToolCall(
								"bash",
								{ command: "sleep 0.08; echo job-finished", blocking: false },
								{ id: "bash-job" },
							),
						],
						{ stopReason: "toolUse" },
					);
				}
				if (!hasToolResult(context, "wait_for_input")) {
					return fauxAssistantMessage([fauxToolCall("wait_for_input", { timeoutMs: 1000 }, { id: "wait-job" })], {
						stopReason: "toolUse",
					});
				}
				jobId = toolResultText(context, "bash").match(/Job (j[a-z0-9-]+)/)?.[1] ?? "";
				expect(lastUserText(context)).toContain("job-finished");
				return fauxAssistantMessage("job flow done");
			}
			return fauxAssistantMessage("root");
		});
		await harness.session.agents.spawn({ name: "jobber", message: "run a job", report: false });
		await harness.session.agents.waitForIdle();
		const transcript = harness.session.agents.view("jobber");
		const waitResult = findToolResult(transcript.messages, "wait_for_input");
		expect(waitResult?.details).toMatchObject({
			wake: { type: "job", jobId, toolName: "bash", status: "completed", isError: false },
		});
		expect(getMessageText(transcript.messages.at(-1)!)).toBe("job flow done");
	});

	it("never auto-detaches wait_for_input or await_agent into background jobs", async () => {
		const harness = await setup((context) => {
			const name = agentNameFromContext(context);
			if (name === "waiter") {
				if (hasToolResult(context, "wait_for_input")) return fauxAssistantMessage("not detached");
				return fauxAssistantMessage([fauxToolCall("wait_for_input", { timeoutMs: 20 }, { id: "wait-blocking" })], {
					stopReason: "toolUse",
				});
			}
			if (name === "awaiting") {
				return fauxAssistantMessage("target never called");
			}
			return fauxAssistantMessage("root");
		});
		await harness.session.agents.spawn({
			name: "waiter",
			message: "wait",
			report: false,
			settings: { autoBackgroundAfterMs: 5 },
		});
		await harness.session.agents.waitForIdle();
		const waiter = harness.session.agents.view("waiter");
		const waitResult = findToolResult(waiter.messages, "wait_for_input");
		expect(waitResult?.details).toMatchObject({ wake: { type: "timeout", timeoutMs: 20 } });
		expect(getMessageText(waitResult!)).toContain("No input arrived");
		expect((waitResult?.details as { jobHandle?: boolean } | undefined)?.jobHandle).toBeUndefined();
	});

	it("returns a timeout result from await_agent without stopping the target", async () => {
		const gate = deferred();
		const harness = await setup(async (context) => {
			const name = agentNameFromContext(context);
			if (name === "slow") {
				await gate.promise;
				return fauxAssistantMessage("slow done");
			}
			return fauxAssistantMessage("root");
		});
		await harness.session.agents.spawn({ name: "slow" });
		await harness.session.agents.send("slow", "go");
		await vi.waitFor(() =>
			expect(harness.session.agents.list().find((agent) => agent.name === "slow")?.status).toBe("running"),
		);
		const timedOut = await harness.session.agents.await("slow", { timeoutMs: 10 });
		expect(timedOut).toMatchObject({ agent: "slow", outcome: "timeout" });
		expect(harness.session.agents.list().find((agent) => agent.name === "slow")?.status).toBe("running");
		gate.resolve();
		await harness.session.agents.waitForIdle();
		await expect(harness.session.agents.await("slow")).resolves.toMatchObject({
			agent: "slow",
			outcome: "completed",
			text: "slow done",
		});
	});

	it("exposes list_agents and stop_agent through model tool calls", async () => {
		const harness = await setup((context) => {
			const name = agentNameFromContext(context);
			if (name !== "main") return fauxAssistantMessage("root");
			if (hasToolResult(context, "stop_agent")) return fauxAssistantMessage("tool stopped");
			if (hasToolResult(context, "list_agents")) {
				expect(toolResultText(context, "list_agents")).toContain("worker");
				return fauxAssistantMessage([fauxToolCall("stop_agent", { name: "worker" }, { id: "stop-worker" })], {
					stopReason: "toolUse",
				});
			}
			if (hasToolResult(context, "spawn_agent")) {
				return fauxAssistantMessage([fauxToolCall("list_agents", {}, { id: "list-agent-tool" })], {
					stopReason: "toolUse",
				});
			}
			return fauxAssistantMessage([fauxToolCall("spawn_agent", { name: "worker" }, { id: "spawn-worker-tool" })], {
				stopReason: "toolUse",
			});
		});
		await harness.session.prompt("start");
		await harness.session.agents.waitForIdle();
		expect(harness.session.agents.list().map((agent) => agent.name)).toEqual(["main"]);
		expect(getMessageText(harness.session.messages.at(-1)!)).toBe("tool stopped");
	});

	it("disposes child agents on reload while keeping the root registered", async () => {
		const harness = await setup(() => fauxAssistantMessage("root"));
		await harness.session.agents.spawn({ name: "child", message: "go", report: false });
		await harness.session.agents.waitForIdle();
		expect(harness.session.agents.list().map((agent) => agent.name)).toEqual(["main", "child"]);
		await harness.session.reload();
		expect(harness.session.agents.list().map((agent) => agent.name)).toEqual(["main"]);
		expect(harness.session.isIdle).toBe(true);
	});
});
