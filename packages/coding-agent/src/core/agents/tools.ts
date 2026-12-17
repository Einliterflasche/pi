/**
 * Model-facing tools for spawning, messaging, awaiting, listing, stopping agents, and waiting for input.
 */

import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { TextContent } from "@earendil-works/pi-ai";
import { type Static, Type } from "typebox";
import type { AgentSession } from "../agent-session.ts";
import type { ToolDefinition } from "../extensions/types.ts";
import type { Settings } from "../settings-manager.ts";
import { formatJobStatus } from "../tools/job-control.ts";
import type { AgentTree } from "./tree.ts";
import type { AgentInfo, AgentResult, AgentWake } from "./types.ts";

export const AGENT_TOOL_NAMES = [
	"spawn_agent",
	"send_message",
	"await_agent",
	"list_agents",
	"stop_agent",
	"wait_for_input",
] as const;

export type AgentToolName = (typeof AGENT_TOOL_NAMES)[number];

const spawnAgentSchema = Type.Object({
	name: Type.Optional(
		Type.String({
			description: "Unique live agent name. Omitted names are generated as agent-1, agent-2, and so on.",
		}),
	),
	fork: Type.Optional(
		Type.Boolean({
			description:
				"Copy your context into the child before starting it, excluding the assistant turn that called spawn_agent. Default false.",
		}),
	),
	message: Type.Optional(
		Type.String({
			description:
				"Initial task message sent from you to the child. When present, the child starts running immediately.",
		}),
	),
	report: Type.Optional(
		Type.Boolean({
			description:
				"Send the child's final message or error back to you when its run finishes. Default true. Has no effect without a message.",
		}),
	),
	model: Type.Optional(
		Type.String({
			description: "Child model as provider/model or a uniquely matching model id. Default: your current model.",
		}),
	),
	thinkingLevel: Type.Optional(
		Type.Union(
			[
				Type.Literal("off"),
				Type.Literal("minimal"),
				Type.Literal("low"),
				Type.Literal("medium"),
				Type.Literal("high"),
				Type.Literal("xhigh"),
				Type.Literal("max"),
			],
			{ description: "Child thinking level, clamped to the child model. Default: your current thinking level." },
		),
	),
	tools: Type.Optional(
		Type.Array(Type.String(), {
			description:
				"Exact child tool names. Omit to inherit your active tools. An empty array gives the child no tools.",
		}),
	),
	cwd: Type.Optional(
		Type.String({
			description: "Existing working directory for the child. Default: your current working directory.",
		}),
	),
	settings: Type.Optional(
		Type.Record(Type.String(), Type.Unknown(), {
			description: "Partial child-only settings overrides, deep-merged over your settings. Never persisted.",
		}),
	),
	systemPrompt: Type.Optional(
		Type.String({
			description: "Replacement custom system prompt for the child. Default: your configured system prompt.",
		}),
	),
});

const sendMessageSchema = Type.Object({
	to: Type.String({
		description: 'Target live agent name. Use "parent" to message the agent that spawned you while it is live.',
	}),
	message: Type.String({ description: "Message text sent to the target as an agent message." }),
	report: Type.Optional(
		Type.Boolean({
			description:
				"Ask the target to report its final message or error back to you when its current run finishes. Default true.",
		}),
	),
});

const awaitAgentSchema = Type.Object({
	name: Type.String({ description: "Live agent name to wait for." }),
	timeoutMs: Type.Optional(
		Type.Number({
			description:
				"Maximum milliseconds to wait. Omit or 0 to wait without a timeout. Timeout leaves the target running.",
			minimum: 0,
		}),
	),
});

const listAgentsSchema = Type.Object({});

const stopAgentSchema = Type.Object({
	name: Type.String({ description: "Live agent name to stop." }),
	recursive: Type.Optional(
		Type.Boolean({
			description:
				"Stop descendants first and recursively. Default true. False leaves descendants running and detached.",
		}),
	),
});

const waitForInputSchema = Type.Object({
	timeoutMs: Type.Optional(
		Type.Number({
			description: "Maximum milliseconds to wait. Omit or 0 to wait without a timeout.",
			minimum: 0,
		}),
	),
});

export type SpawnAgentToolInput = Static<typeof spawnAgentSchema>;
export type SendMessageToolInput = Static<typeof sendMessageSchema>;
export type AwaitAgentToolInput = Static<typeof awaitAgentSchema>;
export type ListAgentsToolInput = Static<typeof listAgentsSchema>;
export type StopAgentToolInput = Static<typeof stopAgentSchema>;
export type WaitForInputToolInput = Static<typeof waitForInputSchema>;

function toolText(content: string): TextContent {
	return { type: "text", text: content };
}

function formatSessionFile(info: Pick<AgentInfo, "sessionFile">): string {
	return info.sessionFile ?? "(in-memory)";
}

function formatAgentLine(info: AgentInfo): string {
	const flags = [info.isRoot ? "root" : null, info.isCaller ? "caller" : null, info.status].filter(Boolean).join(", ");
	const parent = info.parentName ? `; parent ${info.parentName}` : "";
	return `- ${info.name} (${flags}): session ${info.sessionId}; file ${formatSessionFile(info)}; model ${info.model ?? "none"}; cwd ${info.cwd}; created ${new Date(info.createdAt).toISOString()}${parent}`;
}

function formatNotificationData(data: unknown): string {
	if (typeof data === "string") return data;
	try {
		return JSON.stringify(data);
	} catch {
		return String(data);
	}
}

function wakeResult(wake: AgentWake): AgentToolResult<{ wake: AgentWake }> {
	let text: string;
	switch (wake.type) {
		case "message":
			text = `Message from ${wake.from.name} arrived and will be delivered after this tool returns.${wake.preview ? ` Preview: ${wake.preview}` : ""}`;
			break;
		case "job":
			text = formatJobStatus(wake.jobId, wake.toolName, wake.status, wake.isError);
			break;
		case "notification":
			text = `Notification "${wake.notification}"${wake.data === undefined ? "" : `: ${formatNotificationData(wake.data)}`}`;
			break;
		case "timeout":
			text = `No input arrived within ${wake.timeoutMs} ms.`;
			break;
		case "stopped":
			text = "This agent was stopped.";
			break;
	}
	return { content: [toolText(text)], details: { wake } };
}

function awaitResult(result: AgentResult): AgentToolResult<AgentResult> {
	switch (result.outcome) {
		case "completed":
			return {
				content: [toolText(`Agent "${result.agent}" completed.`)],
				details: { agent: result.agent, outcome: result.outcome },
			};
		case "error":
			return {
				content: [toolText(`Agent "${result.agent}" failed.`)],
				details: { agent: result.agent, outcome: result.outcome },
				isError: true,
			};
		case "aborted":
			return {
				content: [toolText(`Agent "${result.agent}" was aborted.`)],
				details: result,
			};
		case "stopped":
			return {
				content: [toolText(`Agent "${result.agent}" was stopped.`)],
				details: result,
			};
		case "idle":
			return {
				content: [toolText(`Agent "${result.agent}" is idle and has no result yet.`)],
				details: result,
			};
		case "timeout":
			return {
				content: [toolText(result.text ?? `Agent "${result.agent}" is still running.`)],
				details: result,
			};
		case "interrupted":
			return {
				content: [
					toolText(
						`${result.text ?? `Interrupted by a message from ${result.interruptedBy ?? "another agent"}.`} The incoming message will be delivered next.`,
					),
				],
				details: result,
			};
	}
}

/** Build the six agent tools bound to one AgentSession and its shared tree. */
export function createAgentToolDefinitions(
	session: AgentSession,
	tree: AgentTree,
): Record<AgentToolName, ToolDefinition<any, any>> {
	return {
		spawn_agent: {
			name: "spawn_agent",
			label: "spawn_agent",
			description:
				"Start another agent asynchronously. It gets its own session and inherits your current model, thinking level, tools, cwd, settings, and system prompt unless overridden. Returns immediately; when a message is given, the child's final message or error is reported back to you unless report is false. Set fork true to copy your context up to this call.",
			promptSnippet: "Start another agent asynchronously in its own session",
			promptGuidelines: [
				"spawn_agent is asynchronous: continue useful work instead of waiting for the child. Use await_agent only when you need its result before continuing. A child can spawn its own agents and message any live agent by name.",
			],
			parameters: spawnAgentSchema,
			async execute(
				toolCallId,
				params: SpawnAgentToolInput,
				_signal,
				_onUpdate,
				_ctx,
			): Promise<AgentToolResult<{ agent: AgentInfo; report: boolean; messageSent: boolean }>> {
				const report = params.report !== false;
				const agent = await tree.spawnFromSession(
					session,
					{
						...(params.name !== undefined ? { name: params.name } : {}),
						...(params.fork !== undefined ? { fork: params.fork } : {}),
						...(params.message !== undefined ? { message: params.message } : {}),
						report,
						...(params.model !== undefined ? { model: params.model } : {}),
						...(params.thinkingLevel !== undefined ? { thinkingLevel: params.thinkingLevel } : {}),
						...(params.tools !== undefined ? { tools: params.tools } : {}),
						...(params.cwd !== undefined ? { cwd: params.cwd } : {}),
						// Tool settings arrive as arbitrary JSON; AgentTree deep-merges them over the parent settings.
						...(params.settings !== undefined ? { settings: params.settings as Partial<Settings> } : {}),
						...(params.systemPrompt !== undefined ? { systemPrompt: params.systemPrompt } : {}),
					},
					{ toolCallId },
				);
				const messageSent = params.message !== undefined;
				const lines = [
					`Spawned agent "${agent.name}" (session ${agent.sessionId})${messageSent ? " and started its run" : " idle"}.`,
					`Session file: ${formatSessionFile(agent)}`,
					`Model: ${agent.model ?? "none"}`,
					`Cwd: ${agent.cwd}`,
				];
				if (messageSent) {
					lines.push(
						report
							? "Its final message or error will be reported back to you when it finishes."
							: "No report will be sent (report: false); inspect its transcript for the result.",
					);
				} else {
					lines.push(
						"Use send_message to give it work; its final message or error reports back unless report is false.",
					);
				}
				return { content: [toolText(lines.join("\n"))], details: { agent, report, messageSent } };
			},
		},
		send_message: {
			name: "send_message",
			label: "send_message",
			description:
				'Send a message to another live agent. Idle targets start a new run; busy targets receive it immediately as steering in their current run. Returns a delivery acknowledgement without waiting for the target. With report true (default), its final message or error is reported back to you when the run finishes. Use to "parent" to message your spawner while it is live.',
			promptSnippet: "Send a message to another live agent",
			promptGuidelines: [
				"send_message does not wait for a reply. When an agent asks you a question with send_message and then calls wait_for_input, reply with send_message; your message wakes it.",
			],
			parameters: sendMessageSchema,
			async execute(
				_toolCallId,
				params: SendMessageToolInput,
			): Promise<AgentToolResult<{ result: Awaited<ReturnType<typeof tree.sendFromSession>> }>> {
				const report = params.report !== false;
				const result = await tree.sendFromSession(session, params.to, params.message, { report });
				const delivery =
					result.disposition === "started"
						? "started a new run"
						: result.disposition === "queued"
							? "was injected into its current run"
							: "was handled";
				return {
					content: [
						toolText(
							`Message to "${result.to.name}" ${delivery}.${result.report ? " Its final message or error will be reported back to you." : ""}`,
						),
					],
					details: { result },
				};
			},
		},
		await_agent: {
			name: "await_agent",
			label: "await_agent",
			description:
				"Wait for another agent to settle. Returns status only. Final messages and errors are delivered separately when reporting is enabled. Incoming messages interrupt the wait and are delivered next. A timeout leaves the target running.",
			promptSnippet: "Wait for an agent to settle without consuming its report",
			promptGuidelines: [
				"await_agent blocks the current turn until the target settles. Only await when you need the result to continue; otherwise let its report wake you later.",
			],
			parameters: awaitAgentSchema,
			allowBackground: false,
			async execute(_toolCallId, params: AwaitAgentToolInput, signal): Promise<AgentToolResult<AgentResult>> {
				const result = await tree.awaitForSession(session, params.name, {
					...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
					...(signal ? { signal } : {}),
				});
				return awaitResult(result);
			},
		},
		list_agents: {
			name: "list_agents",
			label: "list_agents",
			description:
				"List live agents with name, parent, status, session ID, absolute session file path, model, cwd, and creation time. Anyone can read any transcript with normal file tools.",
			promptSnippet: "List live agents and their session files",
			promptGuidelines: [
				"Session files are ordinary JSONL sessions; use read or bash on the listed path to inspect another agent's full transcript.",
			],
			parameters: listAgentsSchema,
			async execute(_toolCallId, _params: ListAgentsToolInput): Promise<AgentToolResult<{ agents: AgentInfo[] }>> {
				const agents = tree.listForSession(session);
				return {
					content: [toolText(agents.map(formatAgentLine).join("\n"))],
					details: { agents },
				};
			},
		},
		stop_agent: {
			name: "stop_agent",
			label: "stop_agent",
			description:
				"Fully stop a live agent: abort its run, drop queued inputs and pending reports, dispose its session, and free its name. No report is delivered. recursive (default true) stops descendants first; false leaves descendants running and detached.",
			promptSnippet: "Stop an agent and dispose its session",
			parameters: stopAgentSchema,
			async execute(
				_toolCallId,
				params: StopAgentToolInput,
			): Promise<AgentToolResult<{ result: Awaited<ReturnType<typeof tree.stopFromSession>> }>> {
				const result = await tree.stopFromSession(session, params.name, {
					recursive: params.recursive !== false,
				});
				return {
					content: [
						toolText(
							`Stopped ${result.stopped.length} agent${result.stopped.length === 1 ? "" : "s"}: ${result.stopped.join(", ")}`,
						),
					],
					details: { result },
				};
			},
		},
		wait_for_input: {
			name: "wait_for_input",
			label: "wait_for_input",
			description:
				"Block in the current turn until a new message arrives for you, a background job finishes, an extension notification arrives, or timeoutMs passes. Messages are not consumed and are delivered normally after this tool returns. Job output is delivered automatically. Never auto-detaches to a background job.",
			promptSnippet: "Block until a message, job completion, or notification wakes you",
			promptGuidelines: [
				"Use wait_for_input after asking another agent or the user a question, or while waiting for a notification. Incoming messages wake the wait and are delivered normally after the tool returns.",
			],
			parameters: waitForInputSchema,
			allowBackground: false,
			async execute(
				_toolCallId,
				params: WaitForInputToolInput,
				signal,
			): Promise<AgentToolResult<{ wake: AgentWake }>> {
				const wake = await tree.waitForInput(session, params.timeoutMs, signal);
				return wakeResult(wake);
			},
		},
	};
}
