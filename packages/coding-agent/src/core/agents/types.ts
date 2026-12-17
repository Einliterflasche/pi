/**
 * Public types for in-process agents: identity, results, wake payloads, and tree events.
 */

import type { AgentMessage, ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { ImageContent, Model, TextContent } from "@earendil-works/pi-ai";
import type { AgentSession, AgentSessionEvent } from "../agent-session.ts";
import type { SessionEntry, SessionManager } from "../session-manager.ts";
import type { Settings, SettingsManager } from "../settings-manager.ts";
import type { AgentTree } from "./tree.ts";

/** How a live agent is currently using its session. */
export type AgentStatus = "idle" | "running";

/** Stable identity of a live agent in events and message headers. */
export interface AgentRef {
	name: string;
	sessionId: string;
}

/** Snapshot of one live agent. `isCaller` is relative to the agent that asked for the list. */
export interface AgentInfo {
	name: string;
	parentName?: string;
	isRoot: boolean;
	isCaller: boolean;
	status: AgentStatus;
	sessionId: string;
	sessionFile?: string;
	model?: string;
	cwd: string;
	createdAt: number;
}

/** Input to the child-session factory injected by hosts and used by the default wiring. */
export interface AgentChildSessionOptions {
	parent: AgentSession;
	tree: AgentTree;
	name: string;
	fork: boolean;
	forkLeafId?: string | null;
	cwd: string;
	sessionManager: SessionManager;
	settingsManager: SettingsManager;
	model?: Model<any>;
	thinkingLevel: ThinkingLevel;
	tools?: string[];
	systemPrompt?: string;
}

/** Creates the real AgentSession for a spawned agent. */
export type AgentChildSessionFactory = (options: AgentChildSessionOptions) => Promise<AgentSession>;

/** Options for spawning an agent. Omitted fields inherit the parent's current value. */
export interface SpawnAgentOptions {
	name?: string;
	fork?: boolean;
	message?: string;
	report?: boolean;
	/** Provider/model or a uniquely matching model id. */
	model?: string;
	thinkingLevel?: ThinkingLevel;
	/** Explicit tool selection. `[]` means no tools. */
	tools?: string[];
	cwd?: string;
	/** In-memory child-only settings overrides, deep-merged over the parent's effective settings. */
	settings?: Partial<Settings>;
	/** Child-only system prompt replacement. */
	systemPrompt?: string;
}

export type AgentOutcome = "completed" | "error" | "aborted" | "stopped" | "idle" | "timeout" | "interrupted";

/** Internal settlement summary passed from AgentSession to its AgentTree. */
export interface AgentRunSettlement {
	outcome: "completed" | "error" | "aborted";
	content?: (TextContent | ImageContent)[];
	text?: string;
	error?: string;
	/** Live agent IDs whose messages joined this run and asked for a report. */
	reporters: string[];
}

/** Result of awaiting an agent or reporting a run. */
export interface AgentResult {
	agent: string;
	outcome: AgentOutcome;
	text?: string;
	content?: (TextContent | ImageContent)[];
	error?: string;
	interruptedBy?: string;
}

export interface AgentAwaitOptions {
	/** Maximum milliseconds to wait; omit or 0 waits without a timeout. */
	timeoutMs?: number;
}

export type AgentSendDisposition = "started" | "queued" | "handled";

export interface AgentSendResult {
	to: AgentRef;
	disposition: AgentSendDisposition;
	report: boolean;
}

export interface AgentStopResult {
	name: string;
	recursive: boolean;
	stopped: string[];
}

/** Live transcript snapshot. `entries` is the session branch, in session file order. */
export interface AgentTranscript {
	agent: AgentInfo;
	entries: SessionEntry[];
	sessionId: string;
	leafId: string | null;
	messages: AgentMessage[];
}

/** Payload returned by `wait_for_input`. */
export type AgentWake =
	| {
			type: "message";
			from: AgentRef;
			preview: string;
	  }
	| {
			type: "job";
			jobId: string;
			toolName: string;
			status: "completed" | "cancelled";
			isError: boolean;
	  }
	| {
			type: "notification";
			notification: string;
			data?: unknown;
	  }
	| { type: "timeout"; timeoutMs: number }
	| { type: "stopped" };

/** Events emitted by the agent tree for roster, delivery, wake, and child session updates. */
export type AgentTreeEvent =
	| { type: "spawned"; agent: AgentInfo }
	| { type: "updated"; agent: AgentInfo }
	| { type: "stopped"; agent: AgentInfo; recursive: boolean }
	| {
			type: "message";
			kind: "message" | "report" | "user";
			from: AgentRef;
			to: AgentRef;
			content: string | (TextContent | ImageContent)[];
			report: boolean;
	  }
	| { type: "wake"; agent: AgentRef; wake: AgentWake }
	| { type: "session_event"; agent: AgentRef; event: AgentSessionEvent };

/** Public agent API exposed as `session.agents` and `ctx.agents`. */
export interface AgentsApi {
	/** Live agents, in creation order. */
	list(): AgentInfo[];
	/** Snapshot of a live agent's transcript. */
	view(name: string): AgentTranscript;
	/** Spawn a child of this session's agent. Starts a run when `message` is set. */
	spawn(options?: SpawnAgentOptions): Promise<AgentInfo>;
	/**
	 * Send a user message into an agent's chat. With `from`, sends an agent message from that live
	 * agent instead; `report` requests a report to it.
	 */
	send(
		name: string,
		content: string | (TextContent | ImageContent)[],
		options?: { from?: string; report?: boolean },
	): Promise<AgentSendResult>;
	/** Wait for an agent to settle. Does not stop it. A completed result counts as delivered. */
	await(name: string, options?: AgentAwaitOptions): Promise<AgentResult>;
	/** Stop an agent and dispose its session. Recursive stops descendants first. */
	stop(name: string, options?: { recursive?: boolean }): Promise<AgentStopResult>;
	/** Deliver a wake notification to this agent. */
	notify(kind: string, data?: unknown): void;
	/** Subscribe to agent tree and child session events. */
	subscribe(listener: (event: AgentTreeEvent) => void): () => void;
	/** Resolve when every live agent is idle and no delivery or spawn is in progress. */
	waitForIdle(): Promise<void>;
}
