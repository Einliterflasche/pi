import type { AgentMessage, ToolJobInfo } from "@earendil-works/pi-agent-core";
import type { ToolCall } from "@earendil-works/pi-ai";
import {
	Container,
	getKeybindings,
	isKeyRepeat,
	SelectList,
	Spacer,
	Text,
	truncateToWidth,
} from "@earendil-works/pi-tui";
import { formatReadLineRange, formatToolCallWithArgs, shortenPath, str } from "../../../core/tools/render-utils.ts";
import { stripAnsi } from "../../../utils/ansi.ts";
import { sanitizeBinaryOutput } from "../../../utils/shell.ts";
import { getSelectListTheme, theme } from "../theme/theme.ts";
import { DynamicBorder } from "./dynamic-border.ts";
import { JobLogs, jobSectionHeading } from "./job-logs.ts";
import { keyHint } from "./keybinding-hints.ts";

interface JobSelectorActions {
	close(): void;
	abort(id: string): void;
	getJob(id: string): ToolJobInfo | undefined;
	getMessages(): readonly AgentMessage[];
	requestRender(): void;
}

function toolSummary(name: string, args: ToolCall["arguments"] | undefined): string {
	const shell = name === "bash" || name === "shell";
	const label = theme.bold(theme.fg("toolTitle", shell ? "$" : name));
	if (!args) return label;
	let details = shell ? str(args.command) : shortenPath(args.path);
	if (details && name === "read") details += formatReadLineRange(args.offset, args.limit);
	if (!details) details = formatToolCallWithArgs("", args, theme, false);
	const text = sanitizeBinaryOutput(stripAnsi(details)).replace(/\s+/g, " ").trim();
	return text ? `${label} ${theme.italic(theme.fg("muted", text))}` : label;
}

// Find all active calls in one pass, without scanning history on every render or keypress.
function jobSummaries(jobs: ToolJobInfo[], messages: readonly AgentMessage[]): Map<string, string> {
	const pending = new Set(jobs.map((job) => job.toolCallId));
	const summaries = new Map<string, string>();
	for (let i = messages.length - 1; i >= 0 && pending.size; i--) {
		const message = messages[i];
		if (message.role !== "assistant") continue;
		for (const block of message.content) {
			if (block.type === "toolCall" && pending.delete(block.id)) {
				summaries.set(block.id, toolSummary(block.name, block.arguments));
			}
		}
	}
	return summaries;
}

function jobStatus(status: string): string {
	return theme.fg(status === "running" ? "success" : status === "completed" ? "muted" : "warning", status);
}

export class JobSelectorComponent extends Container {
	readonly capturesViewportInput = true;
	private readonly actions: JobSelectorActions;
	private jobs: ToolJobInfo[];
	private list: SelectList;
	private detail?: { job: ToolJobInfo; summary: string; logs?: JobLogs };

	constructor(jobs: ToolJobInfo[], actions: JobSelectorActions) {
		super();
		this.actions = actions;
		this.jobs = jobs;
		this.list = this.createList();
		this.showList();
	}

	private createList(): SelectList {
		const summaries = jobSummaries(this.jobs, this.actions.getMessages());
		const summary = (job: ToolJobInfo) => summaries.get(job.toolCallId) ?? toolSummary(job.toolName, undefined);
		const items = this.jobs.map((job) => ({
			value: job.id,
			label: `${theme.fg("accent", job.id)}  ${jobStatus(job.status)}  ${summary(job)}`,
		}));
		const list = new SelectList(items, 10, getSelectListTheme(), {
			truncatePrimary: ({ text, maxWidth }) => truncateToWidth(text, maxWidth, "…"),
		});
		list.onCancel = this.actions.close;
		list.onSelect = (item) => {
			const job = this.jobs.find((candidate) => candidate.id === item.value);
			if (!job) return;
			this.detail = {
				job,
				summary: summary(job),
				logs: job.files ? new JobLogs(job.files, this.actions.requestRender) : undefined,
			};
			this.showDetail();
		};
		return list;
	}

	updateJobs(jobs: ToolJobInfo[]): void {
		const selected = this.list.getSelectedItem()?.value;
		this.jobs = jobs;
		this.list = this.createList();
		this.list.setSelectedIndex(jobs.findIndex((job) => job.id === selected));
		if (this.detail) this.showDetail();
		else this.showList();
	}

	private showList(): void {
		this.dispose();
		this.clear();
		this.addChild(new DynamicBorder());
		this.addChild(new Text(theme.fg("accent", theme.bold("Background jobs")), 1, 0));
		this.addChild(this.jobs.length ? this.list : new Text(theme.fg("muted", "No active jobs"), 1, 0));
		this.addHints(
			this.jobs.length ? [keyHint("tui.select.confirm", "logs"), keyHint("app.jobs.abort", "abort")] : [],
		);
	}

	private showDetail(): void {
		if (!this.detail) return;
		const { job, logs } = this.detail;
		const status = this.actions.getJob(job.id)?.status ?? "finished";
		if (status !== "running" && status !== "cancelling") logs?.finish();
		this.clear();
		this.addChild(new DynamicBorder());
		this.addChild(new Text(`${theme.bold(job.id)}  ${jobStatus(status)}`, 1, 0));
		const shell = job.toolName === "bash" || job.toolName === "shell";
		this.addChild(jobSectionHeading(shell ? "command" : "tool input", job.files?.inputPath));
		this.addChild(new Text(theme.fg("text", stripAnsi(this.detail.summary)), 3, 0));
		this.addChild(logs ?? new Text(job.filesError ?? "Logs unavailable", 1, 0));
		this.addChild(new Spacer(1));
		this.addHints(status === "running" ? [keyHint("app.jobs.abort", "abort")] : []);
	}

	private addHints(hints: string[]): void {
		hints.push(keyHint("tui.select.cancel", "back"));
		this.addChild(new Text(hints.join("  "), 1, 0));
		this.addChild(new DynamicBorder());
	}

	handleInput(data: string): void {
		const kb = getKeybindings();
		if (kb.matches(data, "app.jobs.abort")) {
			// A finished job can still be open. Never redirect Delete to the next live job.
			const id = this.detail?.job.id ?? this.list.getSelectedItem()?.value;
			const job = this.jobs.find((candidate) => candidate.id === id);
			if (job?.status === "running" && !isKeyRepeat(data)) this.actions.abort(job.id);
		} else if (!this.detail) this.list.handleInput(data);
		else if (kb.matches(data, "tui.select.cancel")) this.showList();
		else this.detail.logs?.handleInput(data);
	}

	dispose(): void {
		this.detail?.logs?.dispose();
		this.detail = undefined;
	}
}
