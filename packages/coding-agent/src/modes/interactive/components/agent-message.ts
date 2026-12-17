/**
 * Renders an inter-agent message or final report in the transcript.
 */

import { Box, Container, Markdown, type MarkdownTheme, Spacer, Text } from "@earendil-works/pi-tui";
import type { MarkdownTransformer } from "../../../core/extensions/types.ts";
import type { AgentPeerMessage } from "../../../core/messages.ts";
import { getMarkdownTheme, theme } from "../theme/theme.ts";
import { createMarkdownTransform } from "./markdown-transform.ts";

/** Distinctly styled message card for a peer agent message. */
export class AgentMessageComponent extends Container {
	private readonly message: AgentPeerMessage;
	private readonly markdownTheme: MarkdownTheme;
	private readonly outputPad: number;
	private readonly markdownTransformers: readonly MarkdownTransformer[];
	private _expanded = false;
	private readonly box: Box;

	constructor(
		message: AgentPeerMessage,
		markdownTheme: MarkdownTheme = getMarkdownTheme(),
		outputPad = 1,
		markdownTransformers: readonly MarkdownTransformer[] = [],
	) {
		super();
		this.message = message;
		this.markdownTheme = markdownTheme;
		this.outputPad = outputPad;
		this.markdownTransformers = markdownTransformers;
		this.addChild(new Spacer(1));
		this.box = new Box(1, 1, (text) => theme.bg("customMessageBg", text));
		this.rebuild();
	}

	setExpanded(expanded: boolean): void {
		if (this._expanded !== expanded) {
			this._expanded = expanded;
			this.rebuild();
		}
	}

	setOutputPad(padding: number): void {
		this.box.setPaddingX(padding);
	}

	override invalidate(): void {
		super.invalidate();
		this.rebuild();
	}

	private rebuild(): void {
		this.box.clear();
		this.box.setPaddingX(this.outputPad);
		this.box.addChild(
			new Text(theme.fg("customMessageLabel", `\x1b[1m[agent ${this.message.from.name}]\x1b[22m`), 0, 0),
		);
		this.box.addChild(new Spacer(1));
		const text =
			typeof this.message.content === "string"
				? this.message.content
				: this.message.content
						.filter((block): block is Extract<typeof block, { type: "text" }> => block.type === "text")
						.map((block) => block.text)
						.join("\n");
		this.box.addChild(
			new Markdown(
				text || "(no text)",
				0,
				0,
				this.markdownTheme,
				{ color: (content) => theme.fg("customMessageText", content) },
				{
					transform: createMarkdownTransform("custom", () => false, this.markdownTransformers),
				},
			),
		);
		if (this._expanded && this.message.from.sessionId) {
			this.box.addChild(new Text(theme.fg("dim", `session ${this.message.from.sessionId}`), 0, 0));
		}
		this.removeChild(this.box);
		this.addChild(this.box);
	}
}
