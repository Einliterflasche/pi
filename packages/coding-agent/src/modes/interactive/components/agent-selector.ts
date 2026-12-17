// Switch between live chats, keeping the highlighted session stable as the roster changes.
import { Container, getKeybindings, SelectList, Text, truncateToWidth } from "@earendil-works/pi-tui";
import type { AgentInfo } from "../../../core/agents/types.ts";
import { getSelectListTheme, theme } from "../theme/theme.ts";
import { DynamicBorder } from "./dynamic-border.ts";
import { keyHint } from "./keybinding-hints.ts";

export class AgentSelectorComponent extends Container {
	readonly capturesViewportInput = true;
	private list?: SelectList;
	onChat?: (id: string) => void;
	onActions?: (id: string) => void;
	onClose?: () => void;

	updateAgents(agents: AgentInfo[]): void {
		const selected = this.list?.getSelectedItem()?.value;
		const items = agents.map((agent) => {
			const status = theme.fg(agent.status === "running" ? "success" : "muted", agent.status);
			const current = agent.isCaller ? theme.fg("accent", " (current)") : "";
			const parent = agent.parentName ? `parent ${agent.parentName}` : "root";
			const detail = theme.fg("dim", `${parent} · ${agent.model ?? "no model"}`);
			return { value: agent.sessionId, label: `${theme.bold(agent.name)}${current}  ${status}  ${detail}` };
		});
		const list = new SelectList(items, 10, getSelectListTheme(), {
			truncatePrimary: ({ text, maxWidth }) => truncateToWidth(text, maxWidth, "…"),
		});
		list.setSelectedIndex(agents.findIndex((agent) => agent.sessionId === selected));
		list.onSelect = (item) => this.onChat?.(item.value);
		list.onCancel = () => this.onClose?.();
		this.list = list;
		this.clear();
		this.addChild(new DynamicBorder());
		this.addChild(new Text(theme.fg("accent", theme.bold("Agents")), 1, 0));
		this.addChild(list);
		const hints = [
			keyHint("tui.select.confirm", "chat"),
			keyHint("tui.editor.cursorRight", "actions"),
			keyHint("tui.select.cancel", "back"),
		];
		this.addChild(new Text(hints.join("  "), 1, 0));
		this.addChild(new DynamicBorder());
	}

	handleInput(data: string): void {
		if (getKeybindings().matches(data, "tui.editor.cursorRight")) {
			const item = this.list?.getSelectedItem();
			if (item) this.onActions?.(item.value);
		} else this.list?.handleInput(data);
	}
}
