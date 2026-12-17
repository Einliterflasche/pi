// Synthetic history only: tool calls are rendered from the session, never executed.
import { fauxAssistantMessage, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai";
import type { SessionManager } from "../../src/core/session-manager.ts";

export function seedTranscript(session: SessionManager, scenario: string): void {
	const user = (content: string) => session.appendMessage({ role: "user", content, timestamp: Date.now() });
	const reply = (text: string) => session.appendMessage(fauxAssistantMessage(text));
	function tool(name: string, args: Record<string, string>, output: string, isError = false): void {
		const call = fauxToolCall(name, args);
		session.appendMessage(fauxAssistantMessage(call, { stopReason: "toolUse" }));
		session.appendMessage({
			role: "toolResult",
			toolCallId: call.id,
			toolName: name,
			content: [{ type: "text", text: output }],
			isError,
			timestamp: Date.now(),
		});
	}

	function markdown(): void {
		user("How should we measure text in a terminal?");
		reply(
			"Use **display columns**, not `String.length`.\n\n" +
				"```ts\nconst width = visibleWidth(label);\nconst padding = Math.max(0, columns - width);\n```\n\n" +
				"- ANSI colors take no space.\n- Wide characters can occupy two columns.\n- Combining marks share a cell.",
		);
	}

	// Exceed the 20-line shell preview even in a wide terminal.
	function checks(label: string): string {
		return Array.from({ length: 32 }, (_, i) => `ok ${i + 1} - ${label} at ${120 - i * 2} columns`).join("\n");
	}

	function tools(): void {
		user("Check the label alignment and run the focused tests.");
		session.appendMessage(fauxAssistantMessage(fauxThinking("I'll check the width calculation first.")));
		tool(
			"read",
			{ path: "src/label.ts" },
			`import { visibleWidth, truncateToWidth } from "@earendil-works/pi-tui";

export interface Label {
    text: string;
    status: string;
}

export function renderLabel(label: Label, columns: number): string {
    const statusWidth = visibleWidth(label.status);
    if (statusWidth >= columns) {
        return truncateToWidth(label.status, columns);
    }

    const available = columns - statusWidth - 1;
    const text = truncateToWidth(label.text, available);
    const padding = columns - visibleWidth(text) - statusWidth;
    return text + " ".repeat(padding) + label.status;
}

export function renderList(labels: Label[], columns: number): string[] {
    return labels.map(label => renderLabel(label, columns));
}`,
		);
		tool(
			"bash",
			{ command: "node --test test/label.test.ts" },
			`${checks("label alignment")}\n32 tests passed in 42 ms`,
		);
		reply("All **32 tests passed**, including the wide-character case.");
	}

	function errors(): void {
		user("Check the narrow layout snapshot too.");
		tool(
			"bash",
			{ command: "npm run snapshots" },
			`${checks("snapshot")}\nError: narrow layout differs at row 4\nExpected: 40 columns\nReceived: 41 columns\n\nCommand exited with code 1`,
			true,
		);
		reply("The narrow layout is **one column too wide**. Check the right padding before updating the snapshot.");
	}

	function cancelled(): void {
		user("Run the full layout suite.");
		tool("bash", { command: "npm run test:layouts" }, `${checks("editor wrapping")}\n\nCommand aborted`, true);
		session.appendMessage({
			role: "bashExecution",
			command: "npm run snapshots -- --watch",
			output: `${checks("snapshot refresh")}\nWatching for changes...`,
			exitCode: undefined,
			cancelled: true,
			truncated: false,
			timestamp: Date.now(),
		});
		user("Stop there. What did you find?");
		session.appendMessage(
			fauxAssistantMessage("The completed checks passed, but the narrower layouts still need", {
				stopReason: "aborted",
				errorMessage: "Request was aborted",
			}),
		);
	}

	switch (scenario) {
		case "default":
			markdown();
			tools();
			errors();
			cancelled();
			break;
		case "cancelled":
			cancelled();
			break;
		case "markdown":
			markdown();
			break;
		case "tools":
			tools();
			break;
		case "errors":
			errors();
			break;
		case "long":
			for (let i = 1; i <= 30; i++) {
				user(`Review layout ${i} at ${40 + i} columns.`);
				reply(`**Layout ${i}** wraps the description onto a second line while keeping the status right-aligned.`);
			}
			break;
		default:
			throw new Error("Expected one of: default, markdown, tools, errors, cancelled, long");
	}
}
