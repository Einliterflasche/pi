import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { TUI } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import { BUILTIN_SLASH_COMMANDS } from "../../../src/core/slash-commands.ts";
import { AgentMessageComponent } from "../../../src/modes/interactive/components/agent-message.ts";
import type { AgentSelectorComponent } from "../../../src/modes/interactive/components/agent-selector.ts";
import { AgentTranscriptComponent } from "../../../src/modes/interactive/components/agent-transcript.ts";
import { InteractiveMode } from "../../../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../../../src/modes/interactive/theme/theme.ts";
import { createHarness, getMessageText } from "../harness.ts";

function renderComponent(component: { render(width: number): readonly string[] }): string {
	return component.render(100).join("\n");
}

describe("agents TUI", () => {
	it("registers /agents as a built-in command and renders agent messages", () => {
		expect(BUILTIN_SLASH_COMMANDS.some((command) => command.name === "agents")).toBe(true);
		initTheme("dark");
		const component = new AgentMessageComponent({
			role: "agent",
			from: { name: "scout", sessionId: "session-1" },
			content: "child finished",
			timestamp: 1,
		});
		const rendered = renderComponent(component);
		expect(rendered).toContain("[agent scout]");
		expect(rendered).toContain("child finished");
	});

	it("enters a live chat, routes prompts there, and restores the root draft when the child stops", async () => {
		initTheme("dark");
		const harness = await createHarness();
		try {
			harness.setResponder(() => fauxAssistantMessage("scout reply"));
			const scout = await harness.session.agents.spawn({ name: "scout" });
			let draft = "main draft";
			const noop = () => {};
			const editor = {
				getText: () => draft,
				setText: (text: string) => {
					draft = text;
				},
				onSubmit: async (_text: string) => {},
			};
			let selector!: AgentSelectorComponent;
			const context = Object.assign(Object.create(InteractiveMode.prototype), {
				runtimeHost: { session: harness.session },
				editor,
				defaultEditor: editor,
				agentDrafts: new WeakMap(),
				compactionQueuedMessages: [],
				ui: { requestRender: noop, terminal: { setProgress: noop } },
				programStatus: { reset: noop },
				footer: { refreshAgents: noop },
				showSelector: (create: (done: () => void) => { component: AgentSelectorComponent }) => {
					selector = create(noop).component;
				},
				clearStatusIndicator: noop,
				applyRuntimeSettings: noop,
				setupAutocompleteProvider: noop,
				renderCurrentSessionState: noop,
				updatePendingMessagesDisplay: noop,
				updateTerminalTitle: noop,
				refreshBackgroundJobs: noop,
				flushPendingBashComponents: noop,
				handleEvent: noop,
				showStatus: noop,
			});
			context.setupEditorSubmitHandler();
			context.showAgentsCommand();
			selector.handleInput("\x1b[B");
			selector.handleInput("\r");
			expect(context.session.sessionId).toBe(scout.sessionId);
			expect(draft).toBe("");
			await editor.onSubmit("hello scout");
			expect(context.session.getLastAssistantText()).toBe("scout reply");
			expect(harness.session.messages).toHaveLength(0);
			draft = "child draft";
			context.showAgentsCommand();
			selector.handleInput("\r");
			expect(draft).toBe("main draft");
			context.showAgentsCommand();
			selector.handleInput("\x1b[B");
			selector.handleInput("\r");
			expect(draft).toBe("child draft");
			await harness.session.agents.stop("scout");
			expect(context.session).toBe(harness.session);
			expect(draft).toBe("main draft");
			context.unsubscribe();
			context.unsubscribeAgents();
		} finally {
			harness.cleanup();
		}
	});

	it("sends a user message into a subagent chat through /agents actions", async () => {
		const harness = await createHarness();
		try {
			harness.setResponder((context) => {
				const system = context.messages.findLast((message) => message.role === "system");
				if (system?.role === "system" && JSON.stringify(system).includes('agent \\"scout\\"')) {
					return fauxAssistantMessage("ack");
				}
				return fauxAssistantMessage("ack");
			});
			await harness.session.agents.spawn({ name: "scout" });

			const statuses: string[] = [];
			let actionChoices = 0;
			const selectorTitles: string[] = [];
			const context = Object.assign(Object.create(InteractiveMode.prototype), {
				runtimeHost: { session: harness.session },
				showExtensionSelector: async (title: string) => {
					selectorTitles.push(title);
					actionChoices++;
					return actionChoices === 1 ? "Send message" : "Back";
				},
				showExtensionInput: async () => "hello from ui",
				showStatus: (message: string) => statuses.push(message),
				showError: (message: string) => {
					throw new Error(message);
				},
			});
			await context.showAgentActions("scout");
			await harness.session.agents.waitForIdle();

			expect(selectorTitles[0]).toContain("Agent scout");
			expect(statuses.some((status) => status.includes("Sent to scout"))).toBe(true);
			const transcript = harness.session.agents.view("scout");
			const userMessage = transcript.messages.find(
				(message) => message.role === "user" && getMessageText(message) === "hello from ui",
			);
			expect(userMessage).toBeDefined();
			expect(transcript.messages.at(-1)).toMatchObject({ role: "assistant" });

			const fakeTui = {
				terminal: { rows: 24, columns: 80 },
				requestRender: () => {},
			} as unknown as TUI;
			const viewer = new AgentTranscriptComponent(harness.session, "scout", fakeTui, () => {});
			const renderedTranscript = viewer.render(80).join("\n");
			expect(renderedTranscript).toContain("Agent scout");
			expect(renderedTranscript).toContain("hello from ui");
			viewer.handleInput("q");
			viewer.dispose();
		} finally {
			harness.cleanup();
		}
	});

	it("stops an agent through /agents actions and keeps its transcript on disk", async () => {
		const harness = await createHarness();
		try {
			harness.setResponder(() => fauxAssistantMessage("ok"));
			await harness.session.agents.spawn({ name: "worker" });
			const statuses: string[] = [];
			const context = Object.assign(Object.create(InteractiveMode.prototype), {
				runtimeHost: { session: harness.session },
				showExtensionSelector: async () => "Stop agent",
				showExtensionConfirm: async () => true,
				showStatus: (message: string) => statuses.push(message),
				showError: (message: string) => {
					throw new Error(message);
				},
			});
			await context.showAgentActions("worker");
			expect(harness.session.agents.list().map((agent) => agent.name)).toEqual(["main"]);
			expect(statuses.some((status) => status.includes("Stopped: worker"))).toBe(true);
		} finally {
			harness.cleanup();
		}
	});
});
