import type { ImageContent, TextContent, Usage } from "@earendil-works/pi-ai";
import type { AgentSessionEvent } from "../core/agent-session.ts";
import type { AgentInfo, AgentRef, AgentTreeEvent, AgentWake } from "../core/agents/types.ts";

type WithoutPartial<T> = T extends { partial: unknown } ? Omit<T, "partial"> : T;

type ToJsonAssistantMessageEvent<T> = T extends { type: "toolcall_start"; partial: unknown }
	? WithoutPartial<T> & { id: string; toolName: string }
	: WithoutPartial<T>;

type MessageUpdateEvent = Extract<AgentSessionEvent, { type: "message_update" }>;
type JsonMessageUpdateEvent = {
	type: "message_update";
	usage: Usage;
	assistantMessageEvent: ToJsonAssistantMessageEvent<MessageUpdateEvent["assistantMessageEvent"]>;
};

/** Session event shape emitted by the JSON and RPC stdout protocols. */
export type JsonAgentSessionEvent = Exclude<AgentSessionEvent, { type: "message_update" }> | JsonMessageUpdateEvent;

function toJsonAssistantMessageEvent(
	event: MessageUpdateEvent["assistantMessageEvent"],
): JsonMessageUpdateEvent["assistantMessageEvent"] {
	if (event.type === "toolcall_start") {
		const toolCall = event.partial.content[event.contentIndex];
		if (toolCall?.type !== "toolCall") {
			throw new Error(`toolcall_start content at index ${event.contentIndex} is not a tool call`);
		}
		const { partial: _partial, ...deltaEvent } = event;
		return { ...deltaEvent, id: toolCall.id, toolName: toolCall.name };
	}

	if (!("partial" in event)) {
		return event;
	}

	const { partial: _partial, ...deltaEvent } = event;
	return deltaEvent;
}

/**
 * Remove cumulative assistant snapshots from streaming wire events.
 * `message_start` provides the initial message, deltas build it, and
 * `message_end` provides the final authoritative message. Cumulative usage,
 * tool-call ids, and tool names remain available because their size is constant.
 */
export function toJsonEvent(event: MessageUpdateEvent): JsonMessageUpdateEvent;
export function toJsonEvent(event: AgentSessionEvent): JsonAgentSessionEvent;
export function toJsonEvent(event: AgentSessionEvent): JsonAgentSessionEvent {
	if (event.type !== "message_update") {
		return event;
	}
	if (event.message.role !== "assistant") {
		throw new Error("message_update message is not an assistant message");
	}

	return {
		type: "message_update",
		usage: event.message.usage,
		assistantMessageEvent: toJsonAssistantMessageEvent(event.assistantMessageEvent),
	};
}

/** Agent tree events on the JSON and RPC stdout protocols. */
export type JsonAgentTreeEvent =
	| { type: "agent_update"; agent: AgentInfo }
	| { type: "agent_stopped"; agent: AgentInfo; recursive: boolean }
	| {
			type: "agent_message";
			kind: "message" | "report" | "user";
			from: AgentRef;
			to: AgentRef;
			content: string | (TextContent | ImageContent)[];
			report: boolean;
	  }
	| { type: "agent_wake"; agent: AgentRef; wake: AgentWake }
	| { type: "agent_event"; agent: AgentRef; event: JsonAgentSessionEvent };

/** Whether a stdout event came from the agent tree rather than the root session. */
export function isJsonAgentTreeEvent(event: JsonAgentSessionEvent | JsonAgentTreeEvent): event is JsonAgentTreeEvent {
	switch (event.type) {
		case "agent_update":
		case "agent_stopped":
		case "agent_message":
		case "agent_wake":
		case "agent_event":
			return true;
		default:
			return false;
	}
}

/** Convert an agent tree event to its stdout protocol shape. */
export function toJsonAgentTreeEvent(event: AgentTreeEvent): JsonAgentTreeEvent {
	switch (event.type) {
		case "spawned":
		case "updated":
			return { type: "agent_update", agent: event.agent };
		case "stopped":
			return { type: "agent_stopped", agent: event.agent, recursive: event.recursive };
		case "message":
			return {
				type: "agent_message",
				kind: event.kind,
				from: event.from,
				to: event.to,
				content: event.content,
				report: event.report,
			};
		case "wake":
			return { type: "agent_wake", agent: event.agent, wake: event.wake };
		case "session_event":
			return { type: "agent_event", agent: event.agent, event: toJsonEvent(event.event) };
	}
}
