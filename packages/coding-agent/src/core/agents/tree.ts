/**
 * In-process agent tree: live registry, async spawning, messaging, reports, awaits, and stops.
 */

import { existsSync, statSync } from "node:fs";
import type { ImageContent, Model, TextContent, Usage } from "@earendil-works/pi-ai";
import { resolvePath } from "../../utils/paths.ts";
import type { AgentSession } from "../agent-session.ts";
import { emitSessionShutdownEvent } from "../extensions/runner.ts";
import type { AgentPeerMessage } from "../messages.ts";
import { SessionManager } from "../session-manager.ts";
import { SettingsManager } from "../settings-manager.ts";
import type {
	AgentAwaitOptions,
	AgentChildSessionFactory,
	AgentInfo,
	AgentRef,
	AgentResult,
	AgentRunSettlement,
	AgentSendDisposition,
	AgentSendResult,
	AgentStatus,
	AgentStopResult,
	AgentsApi,
	AgentTranscript,
	AgentTreeEvent,
	AgentWake,
	SpawnAgentOptions,
} from "./types.ts";
import { WakeChannel } from "./wake.ts";

const AGENT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const MAX_TIMEOUT_MS = 2_147_483_647;

interface AwaitWaiter {
	settle(result: AgentResult): void;
}

interface AgentNode {
	readonly id: string;
	name: string;
	isRoot: boolean;
	parentId?: string;
	childIds: Set<string>;
	session: AgentSession;
	createdAt: number;
	wake: WakeChannel;
	running: boolean;
	stopped: boolean;
	lastStatus: AgentStatus;
	lastResult?: AgentResult;
	awaiters: Set<AwaitWaiter>;
	unsubscribeSession: () => void;
}

interface AwaitInternalOptions extends AgentAwaitOptions {
	signal?: AbortSignal;
}

type MessageContent = string | (TextContent | ImageContent)[];

function isTextOrImageBlock(block: unknown): block is TextContent | ImageContent {
	return (
		typeof block === "object" &&
		block !== null &&
		"type" in block &&
		(block.type === "text" || block.type === "image")
	);
}

function contentText(content: MessageContent): string {
	if (typeof content === "string") return content;
	return content
		.filter((block): block is TextContent => block.type === "text")
		.map((block) => block.text)
		.join("\n");
}

function previewContent(content: MessageContent): string {
	const text = contentText(content).replace(/\s+/g, " ").trim();
	return text.length > 80 ? `${text.slice(0, 79)}…` : text;
}

function copyContent(content: MessageContent): MessageContent {
	return typeof content === "string" ? content : content.map((block) => ({ ...block }));
}

function cloneResult(result: AgentResult): AgentResult {
	return {
		...result,
		...(result.content ? { content: result.content.map((block) => ({ ...block })) } : {}),
	};
}

function validateAgentName(input: string): string {
	const trimmed = input.trim();
	if (!trimmed) throw new Error("Agent name cannot be empty");
	if (trimmed !== input) throw new Error("Agent name cannot have leading or trailing whitespace");
	if (trimmed === "parent") throw new Error('Agent name "parent" is reserved for send_message');
	if (!AGENT_NAME_PATTERN.test(trimmed)) {
		throw new Error(
			"Agent name must start with a letter or digit and contain only letters, digits, dots, underscores, or hyphens",
		);
	}
	return trimmed;
}

function validateTimeout(timeoutMs: number | undefined): number | undefined {
	if (timeoutMs === undefined || timeoutMs === 0) return undefined;
	if (!Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > MAX_TIMEOUT_MS) {
		throw new Error(`Invalid timeoutMs: must be between 0 and ${MAX_TIMEOUT_MS}`);
	}
	return Math.trunc(timeoutMs);
}

function parseTextAndImages(content: MessageContent): { text: string; images: ImageContent[] } {
	if (typeof content === "string") return { text: content, images: [] };
	const textParts: string[] = [];
	const images: ImageContent[] = [];
	for (const block of content) {
		if (!isTextOrImageBlock(block)) continue;
		if (block.type === "text") textParts.push(block.text);
		else images.push(block);
	}
	return { text: textParts.join("\n"), images };
}

/** Owns the live agent registry for one root session. */
export class AgentTree {
	private readonly nodesById = new Map<string, AgentNode>();
	private readonly nodesByName = new Map<string, AgentNode>();
	private readonly nodesBySession = new Map<AgentSession, AgentNode>();
	private readonly listeners = new Set<(event: AgentTreeEvent) => void>();
	private readonly idleWaiters = new Set<() => void>();
	private readonly reservedNames = new Set<string>();
	private readonly createChildSession?: AgentChildSessionFactory;
	private rootNode?: AgentNode;
	private pendingWork = 0;
	private disposed = false;

	constructor(createChildSession?: AgentChildSessionFactory) {
		this.createChildSession = createChildSession;
	}

	/** The root session, valid after `registerRoot`. */
	get rootSession(): AgentSession {
		if (!this.rootNode) throw new Error("Agent tree has no root session");
		return this.rootNode.session;
	}

	/** Register the root session as agent `main` (or the configured name). */
	registerRoot(session: AgentSession, name = "main"): void {
		if (this.rootNode) throw new Error("Agent tree already has a root session");
		const validated = validateAgentName(name);
		const node = this.createNode(session, validated, undefined, true);
		this.rootNode = node;
	}

	/** Subscribe to tree and child-session events. */
	subscribe(listener: (event: AgentTreeEvent) => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	/** Live agents in creation order, marking the caller relative to `session`. */
	listForSession(session: AgentSession): AgentInfo[] {
		const caller = this.nodesBySession.get(session);
		return [...this.nodesById.values()].map((node) => this.getInfo(node, caller?.id));
	}

	/** Resolve a host's chat selection by stable identity, even if a name is reused. */
	getLiveSession(sessionId: string): AgentSession | undefined {
		return this.nodesById.get(sessionId)?.session;
	}

	/** Snapshot of a live agent's transcript. */
	viewForSession(session: AgentSession, name: string): AgentTranscript {
		const caller = this.nodesBySession.get(session);
		const node = this.requireLiveByName(name);
		return {
			agent: this.getInfo(node, caller?.id),
			entries: node.session.sessionManager.getBranch(),
			sessionId: node.session.sessionId,
			leafId: node.session.sessionManager.getLeafId(),
			messages: [...node.session.messages],
		};
	}

	/** Find a live agent by name. */
	findLiveByName(name: string): AgentInfo | undefined {
		const node = this.nodesByName.get(name);
		return node && !node.stopped ? this.getInfo(node) : undefined;
	}

	/** Spawn a child of `parentSession`, or of the root session when `parentSession` is undefined. */
	async spawnFromSession(
		parentSession: AgentSession,
		options: SpawnAgentOptions = {},
		context: { toolCallId?: string } = {},
	): Promise<AgentInfo> {
		const parentNode = this.nodesBySession.get(parentSession);
		if (!parentNode || parentNode.stopped) throw new Error("The spawning agent is no longer running");
		if (this.disposed) throw new Error("The agent tree has been disposed");
		if (options.message !== undefined && options.message.length === 0) {
			throw new Error("Message cannot be empty");
		}
		const name = options.name !== undefined ? validateAgentName(options.name) : this.allocateName();
		if (this.nodesByName.has(name) || this.reservedNames.has(name)) {
			throw new Error(`Agent "${name}" already exists. Choose another name or stop it first.`);
		}
		const cwd = this.resolveCwd(parentSession, options.cwd);
		const model = options.model !== undefined ? this.resolveModel(parentSession, options.model) : parentSession.model;
		if (!model) throw new Error("The parent agent has no model selected");
		const thinkingLevel = options.thinkingLevel ?? parentSession.thinkingLevel;
		const tools = options.tools !== undefined ? [...options.tools] : parentSession.getActiveToolNames();
		const settingsManager = SettingsManager.cloneWithOverrides(parentSession.settingsManager, options.settings);
		const fork = options.fork ?? false;
		const forkLeafId: string | null = fork ? parentSession.getForkBoundaryLeaf(context.toolCallId) : null;
		const sessionManager = fork
			? SessionManager.forkBranch(parentSession.sessionManager, forkLeafId, cwd)
			: parentSession.sessionManager.isPersisted()
				? SessionManager.create(cwd, parentSession.sessionManager.getCustomSessionDir())
				: SessionManager.inMemory(cwd);
		const factory = this.createChildSession;
		if (!factory) {
			throw new Error(
				"Spawning agents requires a child-session factory. Provide createChildSession or use createAgentSession().",
			);
		}

		this.reservedNames.add(name);
		this.pendingWork++;
		let node: AgentNode | undefined;
		try {
			const childSession = await factory({
				parent: parentSession,
				tree: this,
				name,
				fork,
				forkLeafId,
				cwd,
				sessionManager,
				settingsManager,
				model,
				thinkingLevel,
				tools,
				systemPrompt: options.systemPrompt,
			});
			if (this.disposed || parentNode.stopped) {
				try {
					childSession.dispose();
				} catch {}
				throw new Error("The spawning agent stopped before the child was created");
			}
			node = this.addNode(childSession, name, parentNode);
			childSession.setAgentIdentity(name, parentNode.name);
			await parentSession.bindChildSession(childSession);
			if (options.message !== undefined) {
				const disposition = await this.deliverAgentMessage(node, this.ref(parentNode), options.message, {
					kind: "message",
					report: options.report !== false,
					requesterId: parentNode.id,
				});
				if (disposition !== "handled") this.refreshStatus(node);
			}
			return this.getInfo(node, parentNode.id);
		} catch (error) {
			if (node && !node.stopped) {
				this.syncDisposeNode(node);
			}
			throw error;
		} finally {
			this.reservedNames.delete(name);
			this.pendingWork--;
			this.checkIdle();
		}
	}

	/** Send an agent message between two live agents. */
	async sendFromSession(
		senderSession: AgentSession,
		to: string,
		message: MessageContent,
		options: { report?: boolean; from?: string } = {},
	): Promise<AgentSendResult> {
		const fromNode = options.from
			? this.requireLiveByName(options.from)
			: (() => {
					const node = this.nodesBySession.get(senderSession);
					if (!node || node.stopped) throw new Error("The sending agent is no longer running");
					return node;
				})();
		const target = this.resolveTarget(fromNode, to);
		if (target.id === fromNode.id) throw new Error("Cannot send a message to the calling agent");
		if (previewContent(message).length === 0 && contentText(message).length === 0) {
			throw new Error("Message cannot be empty");
		}
		const report = options.report !== false;
		return this.withPendingWork(async () => {
			const disposition = await this.deliverAgentMessage(target, this.ref(fromNode), message, {
				kind: "message",
				report,
				requesterId: fromNode.id,
			});
			if (disposition !== "handled") this.refreshStatus(target);
			return { to: this.ref(target), disposition, report };
		});
	}

	/** Send a user message into a live agent's chat. */
	async sendUserTo(name: string, content: MessageContent): Promise<AgentSendResult> {
		const target = this.requireLiveByName(name);
		const parsed = parseTextAndImages(content);
		if (!parsed.text.trim() && parsed.images.length === 0) throw new Error("Message cannot be empty");
		const from: AgentRef = { name: "user", sessionId: "user" };
		return this.withPendingWork(async () => {
			target.wake.notifyMessage(
				{ type: "message", from, preview: previewContent(content) },
				target.session.isStreaming,
			);
			this.emit({
				type: "message",
				kind: "user",
				from,
				to: this.ref(target),
				content: copyContent(content),
				report: false,
			});
			const disposition = await this.startUserPrompt(target, parsed.text, parsed.images);
			if (disposition !== "handled") this.refreshStatus(target);
			return { to: this.ref(target), disposition, report: false };
		});
	}

	/** Wait for a live agent to settle and return its result. */
	async awaitForSession(
		callerSession: AgentSession,
		name: string,
		options: AwaitInternalOptions = {},
	): Promise<AgentResult> {
		const callerNode = this.nodesBySession.get(callerSession);
		if (!callerNode || callerNode.stopped) throw new Error("The waiting agent is no longer running");
		const target = this.requireLiveByName(name);
		if (target.id === callerNode.id) throw new Error("Cannot await the calling agent");
		const timeoutMs = validateTimeout(options.timeoutMs);
		if (!target.running && target.lastResult) return cloneResult(target.lastResult);
		if (!target.running) return { agent: target.name, outcome: "idle" };
		if (options.signal?.aborted) throw new Error("aborted");

		return new Promise<AgentResult>((resolve, reject) => {
			let done = false;
			let timer: ReturnType<typeof setTimeout> | undefined;
			let unsubscribeMessage: (() => void) | undefined;
			let onAbort: (() => void) | undefined;

			const cleanup = () => {
				if (timer) clearTimeout(timer);
				unsubscribeMessage?.();
				if (options.signal && onAbort) options.signal.removeEventListener("abort", onAbort);
				target.awaiters.delete(waiter);
			};
			const finish = (result: AgentResult) => {
				if (done) return;
				done = true;
				cleanup();
				resolve(result);
			};
			const fail = (error: Error) => {
				if (done) return;
				done = true;
				cleanup();
				reject(error);
			};
			const waiter: AwaitWaiter = {
				settle(result: AgentResult) {
					if (done) return;
					done = true;
					if (timer) clearTimeout(timer);
					unsubscribeMessage?.();
					if (options.signal && onAbort) options.signal.removeEventListener("abort", onAbort);
					resolve(cloneResult(result));
				},
			};
			target.awaiters.add(waiter);
			unsubscribeMessage = callerNode.wake.onMessage((wake) => {
				finish({
					agent: target.name,
					outcome: "interrupted",
					text: `Interrupted by a message from ${wake.from.name}.`,
					interruptedBy: wake.from.name,
				});
			});
			if (timeoutMs !== undefined) {
				timer = setTimeout(() => {
					finish({
						agent: target.name,
						outcome: "timeout",
						text: `Agent "${target.name}" is still running after ${timeoutMs} ms.`,
					});
				}, timeoutMs);
			}
			if (options.signal) {
				onAbort = () => fail(new Error("aborted"));
				options.signal.addEventListener("abort", onAbort, { once: true });
			}
		});
	}

	/** Stop a live agent and dispose its session. */
	async stopFromSession(
		callerSession: AgentSession,
		name: string,
		options: { recursive?: boolean } = {},
	): Promise<AgentStopResult> {
		const caller = this.nodesBySession.get(callerSession);
		if (!caller || caller.stopped) throw new Error("The calling agent is no longer running");
		const target = this.requireLiveByName(name);
		if (target.id === caller.id) throw new Error("Cannot stop the calling agent");
		if (target === this.rootNode) {
			throw new Error(`Cannot stop the root agent "${target.name}"; dispose the runtime or quit instead.`);
		}
		const recursive = options.recursive !== false;
		return this.withPendingWork(async () => ({
			name: target.name,
			recursive,
			stopped: await this.stopNode(target, recursive, recursive),
		}));
	}

	/** Wait until a live agent's blocking tool call wakes. */
	async waitForInput(session: AgentSession, timeoutMs: number | undefined, signal?: AbortSignal): Promise<AgentWake> {
		const node = this.nodesBySession.get(session);
		if (!node || node.stopped) return { type: "stopped" };
		const timeout = validateTimeout(timeoutMs);
		return node.wake.wait(timeout, signal);
	}

	/** Deliver an extension or host notification to an agent. */
	notify(session: AgentSession, kind: string, data?: unknown): void {
		const node = this.nodesBySession.get(session);
		if (!node || node.stopped) return;
		const wake: AgentWake = { type: "notification", notification: kind, data };
		node.wake.push(wake);
		this.emit({ type: "wake", agent: this.ref(node), wake });
	}

	/** Record background job completion as a wake for its agent. */
	notifyJob(
		session: AgentSession,
		event: { job: { id: string; toolName: string; status: string }; isError: boolean },
	): void {
		const node = this.nodesBySession.get(session);
		if (!node || node.stopped) return;
		const wake: AgentWake = {
			type: "job",
			jobId: event.job.id,
			toolName: event.job.toolName,
			status: event.job.status === "cancelled" ? "cancelled" : "completed",
			isError: event.isError,
		};
		node.wake.push(wake);
		this.emit({ type: "wake", agent: this.ref(node), wake });
	}

	/** Mirror descendant usage into the root session as `usage` entries once per response/entry. */
	recordUsage(session: AgentSession, usage: Usage, provider: string, model: string): void {
		if (this.disposed) return;
		const node = this.nodesBySession.get(session);
		if (!node || node.isRoot || node.stopped) return;
		const root = this.rootNode;
		if (!root || root.stopped) return;
		root.session.appendUsageEntry("agent", provider, model, usage, node.name);
	}

	/** Called when a session run starts, before the first model request. */
	onRunStarted(session: AgentSession): void {
		const node = this.nodesBySession.get(session);
		if (!node || node.stopped) return;
		node.running = true;
		this.refreshStatus(node);
	}

	/** Called once at voluntary or aborted run end, before `agent_settled` is emitted. */
	onRunSettled(session: AgentSession, settlement: AgentRunSettlement): void {
		const node = this.nodesBySession.get(session);
		if (!node || node.stopped) return;
		node.running = false;
		const result: AgentResult = {
			agent: node.name,
			outcome: settlement.outcome,
			...(settlement.text !== undefined ? { text: settlement.text } : {}),
			...(settlement.content ? { content: settlement.content.map((block) => ({ ...block })) } : {}),
			...(settlement.error !== undefined ? { error: settlement.error } : {}),
		};
		node.lastResult = result;
		this.resolveAwaiters(node, result);

		if (settlement.outcome !== "aborted") {
			const content: (TextContent | ImageContent)[] =
				settlement.outcome === "error"
					? [{ type: "text", text: `Agent "${node.name}" failed: ${settlement.error ?? "unknown error"}` }]
					: settlement.content?.length
						? settlement.content
						: [{ type: "text", text: settlement.text || "(no text)" }];
			for (const reporterId of settlement.reporters) {
				const reporter = this.nodesById.get(reporterId);
				if (!reporter || reporter.stopped || reporter.id === node.id) continue;
				void this.trackWork(() =>
					this.deliverAgentMessage(reporter, this.ref(node), copyContent(content), {
						kind: "report",
						report: false,
						requesterId: undefined,
					}),
				).catch((error: unknown) => {
					this.reportDeliveryError(error);
				});
			}
		}
		this.refreshStatus(node);
		this.checkIdle();
	}

	/** Wake idle waiters after settled/deferred work has finished. */
	notifySessionSettled(session: AgentSession): void {
		const node = this.nodesBySession.get(session);
		if (!node || node.stopped) return;
		node.running = node.session.isStreaming;
		this.refreshStatus(node);
		this.checkIdle();
	}

	/** Stop and dispose all agents below `session`, keeping `session` registered. */
	async disposeDescendantsOf(session: AgentSession): Promise<void> {
		const node = this.nodesBySession.get(session);
		if (!node || node.stopped) return;
		const descendants = this.collectDescendants(node);
		if (descendants.length === 0) return;
		await this.withPendingWork(async () => {
			for (const child of descendants) {
				if (!child.stopped) await this.stopOne(child, true);
			}
		});
	}

	/** Stop and dispose all non-root agents (session replacement and exit). */
	async disposeAllAgents(): Promise<void> {
		const nodes = [...this.nodesById.values()].filter((node) => node !== this.rootNode);
		if (nodes.length === 0) return;
		const ordered = this.postOrder(nodes);
		await this.withPendingWork(async () => {
			for (const node of ordered) {
				if (!node.stopped) await this.stopOne(node, true);
			}
		});
	}

	/** Synchronous cleanup from AgentSession.dispose(): abort and dispose any remaining sessions. */
	onSessionDisposed(session: AgentSession): void {
		const node = this.nodesBySession.get(session);
		if (!node) return;
		if (node.stopped) {
			this.nodesBySession.delete(session);
			return;
		}
		if (node === this.rootNode) {
			const descendants = this.postOrder([...this.nodesById.values()].filter((candidate) => candidate !== node));
			for (const child of descendants) this.syncDisposeNode(child);
			node.stopped = true;
			node.running = false;
			this.detachNode(node);
			node.wake.close();
			this.resolveAwaiters(node, { agent: node.name, outcome: "stopped" });
			node.unsubscribeSession();
			this.rootNode = undefined;
			this.disposed = true;
			this.resolveIdleWaiters();
			return;
		}
		const descendants = this.collectDescendants(node);
		for (const child of descendants) this.syncDisposeNode(child);
		this.syncDisposeNode(node);
	}

	/** Resolves when every live session is idle and no delivery/spawn is in progress. */
	waitForIdle(): Promise<void> {
		if (this.isIdle()) return Promise.resolve();
		return new Promise((resolve) => {
			this.idleWaiters.add(resolve);
		});
	}

	/** Whether the tree has no active work. */
	isIdle(): boolean {
		if (this.pendingWork > 0) return false;
		for (const node of this.nodesById.values()) {
			if (node.stopped) continue;
			if (node.running || !node.session.isIdle || node.session.isSettling) return false;
		}
		return true;
	}

	/** Re-evaluate idle waiters. */
	checkIdle(): void {
		if (this.idleWaiters.size === 0 || !this.isIdle()) return;
		this.resolveIdleWaiters();
	}

	/** Deliver a message to an agent and return its acceptance disposition. */
	private async deliverAgentMessage(
		target: AgentNode,
		from: AgentRef,
		content: MessageContent,
		options: { kind: "message" | "report" | "user"; report: boolean; requesterId?: string },
	): Promise<AgentSendDisposition> {
		if (target.stopped) throw new Error(`Agent "${target.name}" is not running`);
		target.wake.notifyMessage(
			{ type: "message", from, preview: previewContent(content) },
			target.session.isStreaming,
		);
		this.emit({
			type: "message",
			kind: options.kind,
			from,
			to: this.ref(target),
			content: copyContent(content),
			report: options.report,
		});
		const message: AgentPeerMessage = {
			role: "agent",
			from: { name: from.name, sessionId: from.sessionId },
			content: copyContent(content),
			timestamp: Date.now(),
		};
		return target.session.receiveAgentMessage(message, {
			requesterId: options.requesterId,
			report: options.report,
		});
	}

	private async startUserPrompt(
		target: AgentNode,
		text: string,
		images: ImageContent[],
	): Promise<AgentSendDisposition> {
		return new Promise<AgentSendDisposition>((resolve, reject) => {
			let settled = false;
			let run: Promise<void>;
			try {
				run = target.session.prompt(text, {
					images: images.length > 0 ? images : undefined,
					streamingBehavior: "steer",
					expandPromptTemplates: false,
					source: "extension",
					preflightResult: (disposition) => {
						settled = true;
						resolve(disposition);
					},
				});
			} catch (error) {
				reject(error);
				return;
			}
			void run.catch((error: unknown) => {
				if (!settled) reject(error);
				else target.session.reportAgentRunError(error, "agent_message");
			});
		});
	}

	private async stopNode(node: AgentNode, recursive: boolean, recursiveEvent: boolean): Promise<string[]> {
		if (node.stopped) return [];
		const stopped: string[] = [];
		const children = [...node.childIds]
			.map((id) => this.nodesById.get(id))
			.filter((child): child is AgentNode => child !== undefined);
		if (recursive) {
			for (const child of children) {
				stopped.push(...(await this.stopNode(child, true, true)));
			}
		} else {
			for (const child of children) {
				node.childIds.delete(child.id);
				child.parentId = undefined;
				this.emit({ type: "updated", agent: this.getInfo(child) });
			}
		}
		await this.stopOne(node, recursiveEvent);
		stopped.push(node.name);
		return stopped;
	}

	private async stopOne(node: AgentNode, recursiveEvent: boolean): Promise<void> {
		if (node.stopped) return;
		const info = this.getInfo(node);
		node.stopped = true;
		node.running = false;
		this.detachNode(node);
		node.wake.close();
		this.resolveAwaiters(node, { agent: node.name, outcome: "stopped", text: `Agent "${node.name}" was stopped.` });
		this.emit({ type: "stopped", agent: info, recursive: recursiveEvent });
		try {
			await emitSessionShutdownEvent(node.session.extensionRunner, {
				type: "session_shutdown",
				reason: "quit",
			});
		} catch {}
		try {
			await node.session.abort();
		} catch {}
		try {
			node.session.clearQueue();
		} catch {}
		try {
			node.session.dispose();
		} catch {}
		node.unsubscribeSession();
		node.unsubscribeSession = () => {};
		this.checkIdle();
	}

	private syncDisposeNode(node: AgentNode): void {
		if (node.stopped) return;
		node.stopped = true;
		node.running = false;
		this.detachNode(node);
		node.wake.close();
		this.resolveAwaiters(node, { agent: node.name, outcome: "stopped", text: `Agent "${node.name}" was stopped.` });
		try {
			node.session.agent.abort();
			node.session.clearQueue();
			node.session.dispose();
		} catch {}
		node.unsubscribeSession();
		node.unsubscribeSession = () => {};
	}

	private createNode(session: AgentSession, name: string, parent: AgentNode | undefined, isRoot: boolean): AgentNode {
		const node: AgentNode = {
			id: session.sessionId,
			name,
			isRoot,
			...(parent ? { parentId: parent.id } : {}),
			childIds: new Set(),
			session,
			createdAt: Date.now(),
			wake: new WakeChannel(),
			running: false,
			stopped: false,
			lastStatus: "idle",
			awaiters: new Set(),
			unsubscribeSession: () => {},
		};
		if (this.nodesById.has(node.id)) {
			throw new Error(`Session ID ${node.id} is already registered as an agent`);
		}
		this.nodesById.set(node.id, node);
		this.nodesByName.set(name, node);
		this.nodesBySession.set(session, node);
		if (parent) parent.childIds.add(node.id);
		node.unsubscribeSession = session.subscribe((event) => this.handleSessionEvent(node, event));
		if (!isRoot) this.emit({ type: "spawned", agent: this.getInfo(node) });
		return node;
	}

	private addNode(session: AgentSession, name: string, parent: AgentNode): AgentNode {
		const node = this.createNode(session, name, parent, false);
		return node;
	}

	private detachNode(node: AgentNode): void {
		this.nodesById.delete(node.id);
		this.nodesBySession.delete(node.session);
		if (this.nodesByName.get(node.name) === node) this.nodesByName.delete(node.name);
		if (node.parentId) {
			const parent = this.nodesById.get(node.parentId);
			parent?.childIds.delete(node.id);
		}
		node.childIds.clear();
		node.parentId = undefined;
	}

	private handleSessionEvent(node: AgentNode, event: Parameters<Parameters<AgentSession["subscribe"]>[0]>[0]): void {
		if (node.stopped) return;
		if (node !== this.rootNode) this.emit({ type: "session_event", agent: this.ref(node), event });
		if (event.type === "message_start" && (event.message.role === "agent" || event.message.role === "user")) {
			node.wake.clearQueuedMessageWakes();
		}
		if (
			event.type === "message_start" &&
			event.message.role === "custom" &&
			event.message.customType === "job_result"
		) {
			const details = event.message.details;
			if (details && typeof details === "object" && "jobId" in details && typeof details.jobId === "string") {
				node.wake.clearJobWake(details.jobId);
			}
		}
		if (event.type === "agent_start") {
			node.running = true;
			this.refreshStatus(node);
		} else if (event.type === "agent_settled") {
			node.running = false;
			this.refreshStatus(node);
			this.checkIdle();
		} else if (event.type === "compaction_start" || event.type === "compaction_end") {
			this.refreshStatus(node);
			this.checkIdle();
		}
	}

	private refreshStatus(node: AgentNode): void {
		if (node.stopped) return;
		const status: AgentStatus = node.running || !node.session.isIdle ? "running" : "idle";
		if (status === node.lastStatus) return;
		node.lastStatus = status;
		this.emit({ type: "updated", agent: this.getInfo(node) });
	}

	private resolveAwaiters(node: AgentNode, result: AgentResult): void {
		for (const waiter of node.awaiters) waiter.settle(result);
		node.awaiters.clear();
	}

	private getInfo(node: AgentNode, callerId?: string): AgentInfo {
		const parent = node.parentId ? this.nodesById.get(node.parentId) : undefined;
		const model = node.session.model;
		return {
			name: node.name,
			...(parent ? { parentName: parent.name } : {}),
			isRoot: node.isRoot,
			isCaller: callerId !== undefined && callerId === node.id,
			status: node.running || !node.session.isIdle ? "running" : "idle",
			sessionId: node.session.sessionId,
			...(node.session.sessionFile ? { sessionFile: resolvePath(node.session.sessionFile) } : {}),
			...(model ? { model: `${model.provider}/${model.id}` } : {}),
			cwd: node.session.sessionManager.getCwd(),
			createdAt: node.createdAt,
		};
	}

	private ref(node: AgentNode): AgentRef {
		return { name: node.name, sessionId: node.session.sessionId };
	}

	private requireLiveByName(name: string): AgentNode {
		const node = this.nodesByName.get(name);
		if (!node || node.stopped) {
			const live = [...this.nodesByName.keys()].sort().join(", ");
			throw new Error(
				`Agent "${name}" is not running${live ? `. Live agents: ${live}` : ". No agents are running"}.`,
			);
		}
		return node;
	}

	private resolveTarget(fromNode: AgentNode, to: string): AgentNode {
		if (to === "parent") {
			if (!fromNode.parentId) throw new Error(`Agent "${fromNode.name}" has no live parent`);
			const parent = this.nodesById.get(fromNode.parentId);
			if (!parent || parent.stopped) throw new Error(`Agent "${fromNode.name}" has no live parent`);
			return parent;
		}
		return this.requireLiveByName(to);
	}

	private allocateName(): string {
		for (let index = 1; ; index++) {
			const name = `agent-${index}`;
			if (!this.nodesByName.has(name) && !this.reservedNames.has(name)) return name;
		}
	}

	private resolveCwd(parent: AgentSession, input: string | undefined): string {
		if (input === undefined) return parent.sessionManager.getCwd();
		const cwd = resolvePath(input, parent.sessionManager.getCwd());
		if (!existsSync(cwd) || !statSync(cwd).isDirectory()) {
			throw new Error(`Working directory does not exist: ${input}`);
		}
		return cwd;
	}

	private resolveModel(parent: AgentSession, spec: string): Model<any> {
		const models = parent.modelRuntime.getAvailableSnapshot();
		let model: Model<any> | undefined;
		if (spec.includes("/")) {
			const separator = spec.indexOf("/");
			const provider = spec.slice(0, separator);
			const id = spec.slice(separator + 1);
			model = models.find((candidate) => candidate.provider === provider && candidate.id === id);
			if (!model) {
				throw new Error(
					`Model "${spec}" is not available. Available models: ${models.map((m) => `${m.provider}/${m.id}`).join(", ") || "(none)"}`,
				);
			}
		} else {
			const matches = models.filter((candidate) => candidate.id === spec);
			if (matches.length === 0) {
				throw new Error(
					`Model "${spec}" is not available. Available models: ${models.map((m) => `${m.provider}/${m.id}`).join(", ") || "(none)"}`,
				);
			}
			if (matches.length > 1) {
				const sameProvider = matches.find((candidate) => candidate.provider === parent.model?.provider);
				if (!sameProvider) {
					throw new Error(
						`Model id "${spec}" exists in multiple providers (${matches.map((m) => `${m.provider}/${m.id}`).join(", ")}); use provider/model`,
					);
				}
				model = sameProvider;
			} else {
				model = matches[0];
			}
		}
		if (!model) throw new Error(`Model "${spec}" is not available`);
		if (!parent.modelRuntime.hasConfiguredAuth(model.provider)) {
			throw new Error(`No API key for ${model.provider}/${model.id}`);
		}
		return model;
	}

	private collectDescendants(node: AgentNode): AgentNode[] {
		const result: AgentNode[] = [];
		for (const childId of node.childIds) {
			const child = this.nodesById.get(childId);
			if (!child) continue;
			result.push(...this.collectDescendants(child));
			result.push(child);
		}
		return result;
	}

	private postOrder(nodes: AgentNode[]): AgentNode[] {
		const byId = new Map(nodes.map((node) => [node.id, node]));
		const visited = new Set<string>();
		const result: AgentNode[] = [];
		const visit = (node: AgentNode) => {
			if (visited.has(node.id)) return;
			visited.add(node.id);
			for (const childId of node.childIds) {
				const child = byId.get(childId);
				if (child) visit(child);
			}
			result.push(node);
		};
		for (const node of nodes) {
			const parent = node.parentId ? byId.get(node.parentId) : undefined;
			if (!parent) visit(node);
		}
		for (const node of nodes) visit(node);
		return result;
	}

	private withPendingWork<T>(work: () => Promise<T>): Promise<T> {
		this.pendingWork++;
		return work().finally(() => {
			this.pendingWork--;
			this.checkIdle();
		});
	}

	private trackWork<T>(work: () => Promise<T>): Promise<T> {
		return this.withPendingWork(work);
	}

	private emit(event: AgentTreeEvent): void {
		for (const listener of [...this.listeners]) {
			try {
				listener(event);
			} catch (error) {
				console.error("Agent tree listener error:", error);
			}
		}
	}

	private resolveIdleWaiters(): void {
		const waiters = [...this.idleWaiters];
		this.idleWaiters.clear();
		for (const resolve of waiters) resolve();
	}

	private reportDeliveryError(error: unknown): void {
		const root = this.rootNode;
		if (!root || root.stopped) return;
		root.session.reportAgentRunError(error, "agent_report");
	}
}

/** Create the bound `session.agents` API facade for one agent session. */
export function createAgentsApi(session: AgentSession, tree: AgentTree): AgentsApi {
	return {
		list: () => tree.listForSession(session),
		view: (name) => tree.viewForSession(session, name),
		spawn: (options) => tree.spawnFromSession(session, options),
		send: (name, content, options) =>
			options?.from ? tree.sendFromSession(session, name, content, options) : tree.sendUserTo(name, content),
		await: (name, options) => tree.awaitForSession(session, name, options),
		stop: (name, options) => tree.stopFromSession(session, name, options),
		notify: (kind, data) => tree.notify(session, kind, data),
		subscribe: (listener) => tree.subscribe(listener),
		waitForIdle: () => tree.waitForIdle(),
	};
}
