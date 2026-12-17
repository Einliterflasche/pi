/**
 * Preload fixture for CLI agent E2E tests: registers a deterministic faux provider.
 * Scenario is selected with PI_TEST_AGENT_SCENARIO ("print" or "rpc").
 */

import { getSystemMessageText, type TranscriptContext } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "@earendil-works/pi-ai/compat";

function agentName(context: TranscriptContext): string {
	for (let index = context.messages.length - 1; index >= 0; index--) {
		const message = context.messages[index];
		if (message.role !== "system") continue;
		const match = getSystemMessageText(message).match(/You are agent "([^"]+)"/);
		if (match?.[1]) return match[1];
	}
	return "main";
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

const scenario = process.env.PI_TEST_AGENT_SCENARIO ?? "print";
const faux = registerFauxProvider({
	api: "faux",
	provider: "faux",
	models: [
		{
			id: "faux-1",
			name: "Faux",
			reasoning: false,
			input: ["text", "image"],
			contextWindow: 128_000,
			maxTokens: 16_384,
		},
	],
});

if (scenario === "rpc") {
	faux.setResponder((context) => {
		const name = agentName(context);
		if (name === "worker") {
			return fauxAssistantMessage("worker reply");
		}
		if (hasToolResult(context, "spawn_agent")) return fauxAssistantMessage("ready");
		return fauxAssistantMessage([fauxToolCall("spawn_agent", { name: "worker" }, { id: "spawn-worker" })], {
			stopReason: "toolUse",
		});
	});
} else {
	faux.setResponder((context) => {
		const name = agentName(context);
		if (name === "scout") return fauxAssistantMessage("child finished");
		if (lastUserText(context).includes("[message from agent scout")) {
			return fauxAssistantMessage("child report received");
		}
		if (hasToolResult(context, "spawn_agent")) return fauxAssistantMessage("waiting");
		return fauxAssistantMessage(
			[fauxToolCall("spawn_agent", { name: "scout", fork: true, message: "work" }, { id: "spawn-scout" })],
			{ stopReason: "toolUse" },
		);
	});
}
