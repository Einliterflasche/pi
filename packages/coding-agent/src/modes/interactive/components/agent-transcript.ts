/**
 * Scrollable live transcript overlay for one agent.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import {
	type Component,
	Container,
	type Focusable,
	getKeybindings,
	Spacer,
	Text,
	type TUI,
	truncateToWidth,
} from "@earendil-works/pi-tui";
import type { AgentSession } from "../../../core/agent-session.ts";
import { theme } from "../theme/theme.ts";
import { DynamicBorder } from "./dynamic-border.ts";
import { keyHint, rawKeyHint } from "./keybinding-hints.ts";

function contentText(content: string | (TextContent | ImageContent)[]): string {
	if (typeof content === "string") return content;
	return content.map((block) => (block.type === "text" ? block.text : "[image]")).join("\n");
}

function messageText(message: AgentMessage): string | undefined {
	switch (message.role) {
		case "user":
		case "custom":
		case "agent":
			return contentText(message.content);
		case "assistant":
			return message.content
				.filter((block): block is TextContent => block.type === "text")
				.map((block) => block.text)
				.join("\n");
		case "toolResult":
			return `[${message.toolName}] ${contentText(message.content)}`.slice(0, 400);
		case "bashExecution":
			return `[bash] ${message.command}`;
		case "branchSummary":
		case "compactionSummary":
			return `[${message.role}] ${message.summary}`;
		case "system":
			return undefined;
	}
}

function formatMessage(message: AgentMessage): string {
	const text = messageText(message)?.trim() || "(no text)";
	switch (message.role) {
		case "user":
			return `${theme.fg("accent", "user:")} ${text}`;
		case "assistant":
			return `${theme.fg("success", "assistant:")} ${text}`;
		case "agent":
			return `${theme.fg("customMessageLabel", `agent ${message.from.name}:`)} ${text}`;
		default:
			return theme.fg("dim", text);
	}
}

/** Full-screen overlay showing a live transcript with scrolling and live updates. */
export class AgentTranscriptComponent implements Component, Focusable {
	focused = false;
	private readonly session: AgentSession;
	private readonly name: string;
	private readonly tui: TUI;
	private readonly done: () => void;
	private readonly border = new DynamicBorder();
	private readonly header = new Text("", 1, 0);
	private readonly content = new Container();
	private readonly hint: Text;
	private readonly unsubscribe: () => void;
	private contentLines: readonly string[] = [];
	private scrollTop = 0;
	private viewportHeight = 1;
	private disposed = false;

	constructor(session: AgentSession, name: string, tui: TUI, done: () => void) {
		this.session = session;
		this.name = name;
		this.tui = tui;
		this.done = done;
		this.hint = new Text(
			`${rawKeyHint("↑↓", "scroll")}  ${rawKeyHint("PgUp/PgDn", "page")}  ${keyHint("tui.select.cancel", "close")}`,
			1,
			0,
		);
		this.unsubscribe = session.agents.subscribe((event) => {
			if (event.type === "session_event" && event.agent.name === this.name) {
				if (
					event.event.type === "message_end" ||
					event.event.type === "agent_start" ||
					event.event.type === "agent_settled"
				) {
					this.refresh();
				}
			} else if ((event.type === "updated" || event.type === "stopped") && event.agent.name === this.name) {
				this.refresh();
			}
		});
		this.refresh();
	}

	invalidate(): void {
		this.header.invalidate();
		this.content.invalidate();
		this.hint.invalidate();
		this.border.invalidate();
	}

	handleInput(keyData: string): void {
		const kb = getKeybindings();
		if (kb.matches(keyData, "tui.select.cancel") || keyData === "\x1b" || keyData === "q") {
			this.done();
			return;
		}
		const maxScroll = Math.max(0, this.contentLines.length - this.viewportHeight);
		let next = this.scrollTop;
		if (kb.matches(keyData, "tui.select.up") || keyData === "k" || keyData === "\x1b[A") {
			next = Math.max(0, this.scrollTop - 1);
		} else if (kb.matches(keyData, "tui.select.down") || keyData === "j" || keyData === "\x1b[B") {
			next = Math.min(maxScroll, this.scrollTop + 1);
		} else if (keyData === "\x1b[5~") {
			next = Math.max(0, this.scrollTop - 10);
		} else if (keyData === "\x1b[6~") {
			next = Math.min(maxScroll, this.scrollTop + 10);
		} else if (keyData === "g") {
			next = 0;
		} else if (keyData === "G") {
			next = maxScroll;
		}
		if (next !== this.scrollTop) {
			this.scrollTop = next;
			this.tui.requestRender();
		}
	}

	render(width: number): readonly string[] {
		const safeWidth = Math.max(1, width);
		const borderLines = this.border.render(safeWidth);
		const headerLines = this.header.render(safeWidth);
		const hintLines = this.hint.render(safeWidth);
		const contentLines = this.content.render(safeWidth);
		this.contentLines = contentLines;
		const terminalRows = this.tui.terminal.rows ?? 24;
		const available = Math.max(
			1,
			Math.floor(terminalRows * 0.8) - borderLines.length - headerLines.length - hintLines.length - 3,
		);
		this.viewportHeight = available;
		const maxScroll = Math.max(0, contentLines.length - available);
		this.scrollTop = Math.min(this.scrollTop, maxScroll);
		const slice = contentLines.slice(this.scrollTop, this.scrollTop + available);
		const scrollInfo =
			contentLines.length > available
				? new Text(
						theme.fg(
							"dim",
							`${this.scrollTop + 1}-${Math.min(contentLines.length, this.scrollTop + available)} of ${contentLines.length}`,
						),
						1,
						0,
					).render(safeWidth)
				: [];
		const lines = [
			...(borderLines.slice(0, 1) as string[]),
			...headerLines,
			...slice,
			...scrollInfo,
			...hintLines,
			...(borderLines.slice(-1) as string[]),
		];
		return lines.map((line) => truncateToWidth(line, safeWidth, ""));
	}

	dispose(): void {
		this.disposed = true;
		this.unsubscribe();
	}

	private refresh(): void {
		if (this.disposed) return;
		const info = this.session.agents.list().find((agent) => agent.name === this.name);
		this.header.setText(
			info
				? theme.fg("accent", theme.bold(`Agent ${info.name}`)) +
						theme.fg("dim", `  ${info.status}  ${info.model ?? "no model"}  ${info.cwd}`)
				: theme.fg("dim", `Agent ${this.name} (stopped)`),
		);
		this.content.clear();
		if (!info) {
			this.content.addChild(
				new Text(theme.fg("dim", "This agent is no longer live. Its transcript remains on disk."), 0, 0),
			);
		} else {
			try {
				const transcript = this.session.agents.view(this.name);
				for (const message of transcript.messages) {
					const text = formatMessage(message);
					if (!text) continue;
					this.content.addChild(new Text(text, 0, 0));
					this.content.addChild(new Spacer(1));
				}
			} catch (error) {
				this.content.addChild(
					new Text(theme.fg("error", error instanceof Error ? error.message : String(error)), 0, 0),
				);
			}
		}
		this.scrollTop = Number.MAX_SAFE_INTEGER;
		this.tui.requestRender();
	}
}
