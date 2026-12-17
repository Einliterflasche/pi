// Capture a sequence of preview states in one private tmux server, without a display or watch process.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { previewCommand } from "./launch.ts";
import { renderPng } from "./terminal-png.ts";

const { values, positionals } = parseArgs({
	allowPositionals: true,
	options: { size: { type: "string", default: "100x32" }, out: { type: "string" } },
});
const [scenario = "full", ...steps] = positionals;
const [cols, rows] = values.size.split("x").map(Number);
if (!/^\d+x\d+$/.test(values.size) || cols < 20 || rows < 8 || cols > 400 || rows > 200) {
	throw new Error("Expected --size COLSxROWS between 20x8 and 400x200");
}
const editor = scenario === "editor";
const preview = previewCommand(editor ? ["editor"] : scenario === "full" ? ["full"] : ["full", scenario]);
const server = ["-L", `pi-shot-${process.pid}`, "-f", "/dev/null"];
const env = { ...preview.env, COLORTERM: "truecolor", LANG: process.env.LANG || "C.UTF-8" };
const base = values.out ?? ".artifacts/screenshots";
mkdirSync(base, { recursive: true });
const output = values.out ?? mkdtempSync(join(base, "run-"));

function tmux(...args: string[]): string {
	return execFileSync("tmux", [...server, ...args], { env, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
}

async function waitFor(text: string): Promise<void> {
	const deadline = Date.now() + 15000;
	while (true) {
		const screen = tmux("capture-pane", "-p");
		if (screen.includes(text)) return;
		if (Date.now() > deadline) throw new Error(`Timed out waiting for '${text}':\n${screen}`);
		await delay(80);
	}
}

async function capture(index: number, label: string): Promise<void> {
	await delay(180);
	const file = join(output, `${String(index).padStart(2, "0")}-${label}.png`);
	await renderPng(tmux("capture-pane", "-p", "-e", "-N"), cols, rows, file);
	console.log(file);
}

function cleanup(): void {
	spawnSync("tmux", [...server, "kill-server"], { env });
}

process.once("exit", cleanup);
process.once("SIGINT", () => process.exit(130));
process.once("SIGTERM", () => process.exit(143));
tmux("new-session", "-d", "-s", "preview", "-x", String(cols), "-y", String(rows), process.execPath, ...preview.args);
tmux("set-option", "-sq", "extended-keys", "on");
tmux("set-option", "-sq", "extended-keys-format", "csi-u");
await waitFor(scenario === "jobs" ? "2 background jobs" : "────────");
await capture(0, "start");
if (scenario === "jobs" && !steps.length) steps.push("Down", "Enter", "Enter", "Escape", "Down Enter");
for (const [index, step] of steps.entries()) {
	let label = "keys";
	if (step.startsWith("text:")) {
		label = "text";
		tmux("send-keys", "-l", "--", step.slice(5));
	} else if (step.startsWith("until:")) {
		label = "until";
		await waitFor(step.slice(6));
	} else if (/^wait:\d+$/.test(step)) {
		label = "wait";
		await delay(Number(step.slice(5)));
	} else {
		label = step.replace(/[^\w-]+/g, "-").slice(0, 60);
		tmux("send-keys", "--", ...step.split(/\s+/));
	}
	await capture(index + 1, label);
}
