// Live, bounded previews of a background job's two log files.
import { open } from "node:fs/promises";
import type { ToolJobFiles } from "@earendil-works/pi-agent-core";
import { type Component, getKeybindings, Text, truncateToWidth } from "@earendil-works/pi-tui";
import { stripAnsi } from "../../../utils/ansi.ts";
import { sanitizeBinaryOutput } from "../../../utils/shell.ts";
import { theme } from "../theme/theme.ts";

const MAX_BYTES = 64 * 1024;
const ROWS = 5;

async function readTail(path: string): Promise<string> {
	try {
		const file = await open(path, "r");
		try {
			const { size } = await file.stat();
			const buffer = Buffer.alloc(Math.min(size, MAX_BYTES));
			const { bytesRead } = await file.read(buffer, 0, buffer.length, size - buffer.length);
			const output = sanitizeBinaryOutput(stripAnsi(buffer.toString("utf8", 0, bytesRead)))
				.replace(/\r\n?/g, "\n")
				.replace(/\t/g, "    ")
				.trimEnd();
			return (size > MAX_BYTES ? "Earlier output omitted\n" : "") + (output || "(empty)");
		} finally {
			await file.close();
		}
	} catch (error) {
		return `Cannot read log: ${error instanceof Error ? error.message : String(error)}`;
	}
}

export function jobSectionHeading(label: "command" | "tool input" | "stdout" | "stderr", path?: string): Text {
	const color = label === "stdout" ? "success" : label === "stderr" ? "warning" : "accent";
	const title = theme.bold(theme.fg(color, label));
	return new Text(path ? `${title}  ${theme.italic(theme.fg("dim", path))}` : title, 1, 0);
}

export class JobLogs implements Component {
	private readonly files: ToolJobFiles;
	private readonly requestRender: () => void;
	private timer?: NodeJS.Timeout;
	private disposed = false;
	private finished = false;
	private stdout = "Loading…";
	private stderr = "Loading…";
	private lines = [[this.stdout], [this.stderr]];
	private offset = 0;

	constructor(files: ToolJobFiles, requestRender: () => void) {
		this.files = files;
		this.requestRender = requestRender;
		void this.refresh();
	}

	private async refresh(): Promise<void> {
		const finalRead = this.finished;
		const [stdout, stderr] = await Promise.all([readTail(this.files.stdoutPath), readTail(this.files.stderrPath)]);
		if (this.disposed || finalRead !== this.finished) return;
		if (stdout !== this.stdout || stderr !== this.stderr) {
			this.stdout = stdout;
			this.stderr = stderr;
			this.lines = [stdout.split("\n"), stderr.split("\n")];
			this.requestRender();
		}
		if (!this.finished) this.timer = setTimeout(() => this.refresh(), 750);
	}

	finish(): void {
		if (this.finished) return;
		this.finished = true;
		clearTimeout(this.timer);
		void this.refresh();
	}

	dispose(): void {
		this.disposed = true;
		clearTimeout(this.timer);
	}

	invalidate(): void {}

	handleInput(data: string): void {
		const kb = getKeybindings();
		if (kb.matches(data, "tui.select.up")) this.offset++;
		else if (kb.matches(data, "tui.select.down")) this.offset--;
		else if (kb.matches(data, "tui.select.pageUp")) this.offset += ROWS;
		else if (kb.matches(data, "tui.select.pageDown")) this.offset -= ROWS;
		this.offset = Math.max(0, Math.min(this.offset, Math.max(this.lines[0].length, this.lines[1].length) - ROWS));
	}

	render(width: number): string[] {
		const rows: string[] = [];
		for (const [index, path] of [this.files.stdoutPath, this.files.stderrPath].entries()) {
			const lines = this.lines[index];
			const start = Math.max(0, lines.length - ROWS - this.offset);
			const label = index === 0 ? "stdout" : "stderr";
			rows.push("", ...jobSectionHeading(label, path).render(width));
			const rail = theme.fg(index === 0 ? "success" : "warning", "│");
			for (const line of lines.slice(start, start + ROWS)) {
				rows.push(truncateToWidth(` ${rail} ${theme.fg("muted", line)}`, width));
			}
		}
		return rows;
	}
}
