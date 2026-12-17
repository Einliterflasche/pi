// Run from the repository root with `npm run preview -- editor`.
import { ProcessTerminal, setKeybindings, type TUI, TuiMainScreen } from "@earendil-works/pi-tui";
import { KeybindingsManager } from "../../src/core/keybindings.ts";
import { initTheme } from "../../src/modes/interactive/theme/theme.ts";
import { mountEditor } from "./editor.ts";

type Fixture = (tui: TUI, keybindings: KeybindingsManager) => void;

const fixtures = new Map<string, Fixture>([["editor", mountEditor]]);
const name = process.argv[2] ?? "editor";
const mount = fixtures.get(name);
if (!mount) {
	console.error(`Unknown preview '${name}'. Available: ${[...fixtures.keys()].join(", ")}`);
	process.exit(1);
}

initTheme("dark");
const keybindings = new KeybindingsManager();
setKeybindings(keybindings);
const tui = new TuiMainScreen(new ProcessTerminal());
mount(tui, keybindings);

tui.addInputListener((data) => {
	if (keybindings.matches(data, "app.clear")) process.exit(0);
	return undefined;
});
// Node watch sends SIGTERM before restarting. Restore the terminal even on a render error.
process.once("SIGTERM", () => process.exit(0));
process.once("SIGINT", () => process.exit(0));
process.once("exit", () => tui.stop());
tui.start();
