import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolJobInfo } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { getKeybindings, setKeybindings, visibleWidth } from "@earendil-works/pi-tui";
import { beforeEach, expect, it, vi } from "vitest";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { JobSelectorComponent } from "../src/modes/interactive/components/job-selector.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

beforeEach(() => {
	initTheme("dark");
	const previous = getKeybindings();
	setKeybindings(new KeybindingsManager());
	return () => setKeybindings(previous);
});

function setup() {
	const calls = [
		fauxToolCall("bash", { command: "cargo test --package a --all-features --locked -- --nocapture" }, { id: "a" }),
		fauxToolCall("read", { path: "src/main.rs", offset: 10, limit: 5 }, { id: "b" }),
		fauxToolCall("edit", { path: "src/lib.rs", edits: [] }, { id: "c" }),
		fauxToolCall("lookup", { query: "terminal" }, { id: "d" }),
	];
	const jobs: ToolJobInfo[] = calls.map(({ id, name }) => ({
		id,
		toolCallId: id,
		toolName: name,
		status: "running",
		blocking: false,
		startedAt: 0,
	}));
	const close = vi.fn();
	const abort = vi.fn();
	const selector = new JobSelectorComponent(jobs, {
		close,
		abort,
		requestRender: vi.fn(),
		getJob: (id) => jobs.find((job) => job.id === id),
		getMessages: () => [fauxAssistantMessage(calls)],
	});
	const render = () => selector.render(120).map(stripAnsi).join("\n");
	return { jobs, selector, render, close, abort };
}

it("keeps the selection by ID when a different job finishes and aborts from the list", () => {
	const { jobs, selector, render, close, abort } = setup();
	selector.handleInput("\x1b[B");
	selector.updateJobs(jobs.slice(1));
	expect(render()).toContain("→ b  running  read src/main.rs:10-14");
	expect(render()).toContain("edit src/lib.rs");
	expect(render()).toContain('lookup query="terminal"');
	selector.handleInput("\x1b[3~");
	expect(abort).toHaveBeenCalledWith("b");
	selector.updateJobs([]);
	expect(render()).toContain("No active jobs");
	selector.handleInput("\x1b");
	expect(close).toHaveBeenCalledOnce();
});

it("fits each tool and its details on one row and expands the full command on Enter", () => {
	const { selector, render } = setup();
	const rows = selector.render(42).map(stripAnsi);
	expect(rows).toContainEqual(expect.stringMatching(/^→ a {2}running {2}\$ cargo test .*…$/));
	expect(rows.every((line) => visibleWidth(line) <= 42)).toBe(true);
	expect(rows.join("\n")).not.toContain("nocapture");
	selector.handleInput("\r");
	expect(render()).toContain("--nocapture");
});

it("shows both live log paths, strips control sequences, and never redirects Delete to another job", async () => {
	const { jobs, selector, render, close, abort } = setup();
	const directory = mkdtempSync(join(tmpdir(), "pi-job-logs-"));
	try {
		const stdoutPath = join(directory, "stdout.log");
		const stderrPath = join(directory, "stderr.log");
		jobs[0].files = { directory, stdoutPath, stderrPath, inputPath: join(directory, "input.json") };
		writeFileSync(stdoutPath, "first\nsecond\nthird\nfourth\nfifth\nlast\n");
		writeFileSync(stderrPath, "\x1b[2Jwarning\n");
		selector.handleInput("\r");
		await vi.waitFor(() => expect(render()).toContain("warning"));
		expect(render()).toContain("$ cargo test --package a");
		expect(render()).toContain(stdoutPath);
		expect(render()).toContain(stderrPath);
		expect(selector.render(120).join("\n")).not.toContain("\x1b[2J");
		expect(render()).not.toContain("first");
		selector.handleInput("\x1b[A");
		expect(render()).toContain("first");
		selector.handleInput("\x1b[B");
		appendFileSync(stdoutPath, "new line\n");
		await vi.waitFor(() => expect(render()).toContain("new line"), { timeout: 2500 });
		selector.handleInput("\x1b[3~");
		expect(abort).toHaveBeenCalledWith("a");
		jobs[0].status = "cancelled";
		selector.updateJobs(jobs.slice(1));
		expect(render()).toContain("cancelled");
		selector.handleInput("\x1b[3~");
		expect(abort).toHaveBeenCalledOnce();
		selector.handleInput("\x1b");
		expect(render()).toContain("Background jobs");
		expect(close).not.toHaveBeenCalled();
	} finally {
		selector.dispose();
		rmSync(directory, { recursive: true, force: true });
	}
});

it("allows aborting jobs even if logs are unavailable", () => {
	const { jobs, selector, render, abort } = setup();
	jobs[0].filesError = "No space left";
	selector.handleInput("\r");
	expect(render()).toContain("No space left");
	selector.handleInput("\x1b[3~");
	expect(abort).toHaveBeenCalledWith("a");
});
