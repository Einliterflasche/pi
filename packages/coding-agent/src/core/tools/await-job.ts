/**
 * `await_job`: wait for a background job's final result, with an optional timeout.
 */

import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { type Static, Type } from "typebox";
import type { ToolDefinition } from "../extensions/types.ts";
import { formatJobLogs, formatJobStatus, parseJobTimeoutMs } from "./job-control.ts";

const awaitJobSchema = Type.Object({
	job_id: Type.String({ description: "Background job id returned when the call detached, for example j4f2-1" }),
	timeout_seconds: Type.Optional(
		Type.Number({
			description:
				"Optional maximum seconds to wait; omit, null, or 0 to wait without a timeout. Returns 'still running' on timeout without cancelling.",
			minimum: 0,
		}),
	),
});

export type AwaitJobToolInput = Static<typeof awaitJobSchema>;

export interface AwaitJobToolDetails {
	jobId: string;
	toolName?: string;
	status: "running" | "completed" | "cancelled" | "unknown";
	durationMs?: number;
	files?: {
		directory: string;
		inputPath: string;
		stdoutPath: string;
		stderrPath: string;
	};
	resultDetails?: unknown;
}

export function createAwaitJobToolDefinition(): ToolDefinition<typeof awaitJobSchema, AwaitJobToolDetails> {
	return {
		name: "await_job",
		label: "await_job",
		description:
			"Wait for a background job to settle. Returns status only. Output and errors arrive automatically, even if you never wait. A timeout leaves the job running. This wait never auto-detaches.",
		promptSnippet: "Wait for a background job to settle; output arrives automatically",
		allowBackground: false,
		parameters: awaitJobSchema,
		async execute(
			_toolCallId,
			{ job_id, timeout_seconds },
			signal,
			_onUpdate,
			ctx,
		): Promise<AgentToolResult<AwaitJobToolDetails>> {
			const timeoutMs = parseJobTimeoutMs(timeout_seconds);
			const result = await ctx.jobs.waitForJob(job_id, { timeoutMs, signal });
			if (result.kind === "unknown") {
				return {
					content: [
						{
							type: "text",
							text: `Job "${job_id}" was not found. Background jobs are in-memory and did not survive session reload, replacement, or restart.`,
						},
					],
					details: { jobId: job_id, status: "unknown" },
					isError: true,
				};
			}
			if (result.kind === "running") {
				const { job } = result;
				return {
					content: [
						{
							type: "text",
							text: `Job ${job.id} (${job.toolName}) is still running.${formatJobLogs(job.files)}${job.filesError ? `\nLogs unavailable: ${job.filesError}` : ""}\nOutput will arrive automatically.`,
						},
					],
					details: {
						jobId: job.id,
						toolName: job.toolName,
						status: "running",
						...(job.files ? { files: job.files } : {}),
					},
				};
			}
			const { job, outcome } = result;
			return {
				content: [{ type: "text", text: formatJobStatus(job.id, job.toolName, job.status, outcome.isError) }],
				details: {
					jobId: job.id,
					toolName: job.toolName,
					status: job.status === "cancelled" ? "cancelled" : "completed",
					...(job.durationMs === undefined ? {} : { durationMs: job.durationMs }),
					...(job.files ? { files: job.files } : {}),
					resultDetails: outcome.result.details,
				},
				...(outcome.result.nestedCalls === undefined ? {} : { nestedCalls: outcome.result.nestedCalls }),
				isError: outcome.isError,
			};
		},
	};
}
