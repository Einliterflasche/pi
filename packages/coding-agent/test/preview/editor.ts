import type { TUI } from "@earendil-works/pi-tui";
import type { KeybindingsManager } from "../../src/core/keybindings.ts";
import { CustomEditor } from "../../src/modes/interactive/components/custom-editor.ts";
import { getEditorTheme } from "../../src/modes/interactive/theme/theme.ts";

export function mountEditor(tui: TUI, keybindings: KeybindingsManager): void {
	const editor = new CustomEditor(tui, getEditorTheme(), keybindings, { embedWorkingStatus: true });
	editor.setText(
		"Review packages/tui/src/components/editor.ts.\nExplain how the cursor stays aligned when a long line wraps across several rows in a narrow terminal pane.\n\nShow an example.",
	);
	editor.onSubmit = (text) => editor.addToHistory(text);
	tui.addChild(editor);
	tui.setFocus(editor);
}
