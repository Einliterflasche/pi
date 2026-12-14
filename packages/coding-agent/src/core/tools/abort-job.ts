/**
 * `abort_job`: request cancellation of a background job and wait briefly for confirmation.
 */

import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { type Static, Type } from "typebox";
import type { ToolDefinition } from "../extensions/types.ts";
import { formatJobLogs, parseJobTimeoutMs } from "./job-control.ts";

const abortJobSchema = Type.Object({
	job_id: Type.String({ description: "Background job id to cancel" }),
	timeout_seconds: Type.Optional(
		Type.Number({
			description:
				"Optional maximum seconds to wait for cancellation confirmation; omit, null, or 0 to wait without a timeout.",
			minimum: 0,
		}),
	),
});

export type AbortJobToolInput = Static<typeof abortJobSchema>;

export interface AbortJobToolDetails {
	jobId: string;
	toolName?: string;
	status: "cancelling" | "cancelled" | "completed" | "unknown";
	files?: {
		directory: string;
		inputPath: string;
		stdoutPath: string;
		stderrPath: string;
	};
}

export function createAbortJobToolDefinition(): ToolDefinition<typeof abortJobSchema, AbortJobToolDetails> {
	return {
		name: "abort_job",
		label: "abort_job",
		description:
			"Cancel a background job. A running job enters cancelling until its process tree stops. Returns the final status or 'cancelling' if it is still stopping after the timeout. Logs and results are retained. Job ids are in-memory and do not survive session replacement or restart.",
		promptSnippet: "Cancel a background job",
		parameters: abortJobSchema,
		async execute(
			_toolCallId,
			{ job_id, timeout_seconds },
			signal,
			_onUpdate,
			ctx,
		): Promise<AgentToolResult<AbortJobToolDetails>> {
			const timeoutMs = parseJobTimeoutMs(timeout_seconds);
			const result = await ctx.jobs.cancelJob(job_id, { timeoutMs, signal });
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
			const { job } = result;
			const status =
				result.kind === "cancelling"
					? "cancelling"
					: job.status === "cancelled"
						? "cancelled"
						: job.status === "completed"
							? "completed"
							: "cancelling";
			const text =
				result.kind === "cancelling"
					? `Job ${job.id} (${job.toolName}) is still cancelling.${formatJobLogs(job.files)}\nCall abort_job again with a timeout to check, or await_job to wait for cancellation.`
					: status === "cancelled"
						? `Job ${job.id} (${job.toolName}) was cancelled.${formatJobLogs(job.files)}`
						: `Job ${job.id} (${job.toolName}) had already ${job.status === "completed" ? "completed" : "finished"}.${formatJobLogs(job.files)}`;
			return {
				content: [{ type: "text", text }],
				details: {
					jobId: job.id,
					toolName: job.toolName,
					status,
					...(job.files ? { files: job.files } : {}),
				},
			};
		},
	};
}
