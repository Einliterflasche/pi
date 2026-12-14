/**
 * `list_jobs`: list the in-memory background jobs of the current session.
 */

import type { AgentToolResult, ToolJobInfo } from "@earendil-works/pi-agent-core";
import { type Static, Type } from "typebox";
import type { ToolDefinition } from "../extensions/types.ts";

const listJobsSchema = Type.Object({});

export type ListJobsToolInput = Static<typeof listJobsSchema>;

export interface ListJobsToolDetails {
	jobs: ToolJobInfo[];
}

function formatJobList(jobs: ToolJobInfo[]): string {
	if (jobs.length === 0) return "No background jobs in this session.";
	const lines = [`Background jobs (${jobs.length}):`];
	for (const job of jobs) {
		const status = [job.status, `blocking=${job.blocking === null ? "null" : job.blocking}`];
		if (job.durationMs !== undefined) status.push(`${job.durationMs}ms`);
		lines.push(`- ${job.id} (${job.toolName}): ${status.join(", ")}`);
		if (job.files) {
			lines.push(
				`  Logs: ${job.files.directory}`,
				`    stdout: ${job.files.stdoutPath}`,
				`    stderr: ${job.files.stderrPath}`,
				`    input: ${job.files.inputPath}`,
			);
		} else if (job.filesError) {
			lines.push(`  Logs unavailable: ${job.filesError}`);
		}
	}
	return lines.join("\n");
}

export function createListJobsToolDefinition(): ToolDefinition<typeof listJobsSchema, ListJobsToolDetails> {
	return {
		name: "list_jobs",
		label: "list_jobs",
		description:
			"List background jobs in this session with their id, tool, status, blocking mode, and log paths. Includes running, cancelling, completed, and cancelled jobs. Jobs are in-memory and do not survive session replacement or restart. Output and errors arrive automatically.",
		promptSnippet: "List background jobs and their status",
		parameters: listJobsSchema,
		async execute(_toolCallId, _params, _signal, _onUpdate, ctx): Promise<AgentToolResult<ListJobsToolDetails>> {
			const jobs = ctx.jobs.list();
			return {
				content: [{ type: "text", text: formatJobList(jobs) }],
				details: { jobs },
			};
		},
	};
}
