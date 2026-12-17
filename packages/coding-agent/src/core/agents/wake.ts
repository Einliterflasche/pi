/**
 * Per-agent wake channel for `wait_for_input` and interruptible awaits.
 */

import type { AgentWake } from "./types.ts";

interface Waiter {
	resolve: (wake: AgentWake) => void;
	timer?: ReturnType<typeof setTimeout>;
	signal?: AbortSignal;
	onAbort?: () => void;
}

/** Queues non-message wakes and resolves active waits on messages, notifications, jobs, timeout, or stop. */
export class WakeChannel {
	private readonly queued: AgentWake[] = [];
	private readonly waiters = new Set<Waiter>();
	private readonly messageListeners = new Set<(wake: Extract<AgentWake, { type: "message" }>) => void>();
	private closed = false;

	/** True while a `wait_for_input` call is waiting. */
	get waiting(): boolean {
		return this.waiters.size > 0;
	}

	/** Register a non-message wake. Active waiter gets it first; otherwise it stays queued. */
	push(wake: AgentWake): void {
		if (this.closed) return;
		const waiter = this.waiters.values().next().value as Waiter | undefined;
		if (waiter) {
			this.settle(waiter, wake);
			return;
		}
		this.queued.push(wake);
	}

	/**
	 * Notify active waits that a message arrived. The message itself stays queued for normal delivery.
	 * When no wait is active and the target is busy, keep the wake queued so the next `wait_for_input`
	 * in the same run sees the pending message instead of blocking on a message already headed for it.
	 */
	notifyMessage(wake: Extract<AgentWake, { type: "message" }>, queueIfBusy = false): void {
		if (this.closed) return;
		for (const listener of [...this.messageListeners]) listener(wake);
		if (this.waiters.size > 0) {
			for (const waiter of [...this.waiters]) this.settle(waiter, wake);
			return;
		}
		if (queueIfBusy) this.queued.push(wake);
	}

	/** A job already delivered to the model must not wake a later wait. */
	clearJobWake(jobId: string): void {
		const index = this.queued.findIndex((wake) => wake.type === "job" && wake.jobId === jobId);
		if (index !== -1) this.queued.splice(index, 1);
	}

	/** Drop queued message wakes once the corresponding message has entered the transcript. */
	clearQueuedMessageWakes(): void {
		for (let index = this.queued.length - 1; index >= 0; index--) {
			if (this.queued[index]?.type === "message") this.queued.splice(index, 1);
		}
	}

	/** Subscribe to incoming messages, used by `await_agent` to break a blocking wait. */
	onMessage(listener: (wake: Extract<AgentWake, { type: "message" }>) => void): () => void {
		this.messageListeners.add(listener);
		return () => {
			this.messageListeners.delete(listener);
		};
	}

	/** Wait for the next wake. Pending job/notification wakes are consumed in order. */
	wait(timeoutMs: number | undefined, signal?: AbortSignal): Promise<AgentWake> {
		if (this.closed) return Promise.resolve({ type: "stopped" });
		const pending = this.queued.shift();
		if (pending) return Promise.resolve(pending);
		if (signal?.aborted) return Promise.reject(new Error("aborted"));

		return new Promise<AgentWake>((resolve, reject) => {
			const waiter: Waiter = { resolve, signal };
			this.waiters.add(waiter);

			if (timeoutMs !== undefined) {
				waiter.timer = setTimeout(() => {
					if (this.waiters.delete(waiter)) {
						this.cleanup(waiter);
						resolve({ type: "timeout", timeoutMs });
					}
				}, timeoutMs);
			}
			if (signal) {
				waiter.onAbort = () => {
					if (this.waiters.delete(waiter)) {
						this.cleanup(waiter);
						reject(new Error("aborted"));
					}
				};
				signal.addEventListener("abort", waiter.onAbort, { once: true });
			}
		});
	}

	/** Resolve all active waits with a stopped payload and ignore later events. */
	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.queued.length = 0;
		for (const waiter of [...this.waiters]) this.settle(waiter, { type: "stopped" });
		this.messageListeners.clear();
	}

	private settle(waiter: Waiter, wake: AgentWake): void {
		if (!this.waiters.delete(waiter)) return;
		this.cleanup(waiter);
		waiter.resolve(wake);
	}

	private cleanup(waiter: Waiter): void {
		if (waiter.timer) clearTimeout(waiter.timer);
		if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener("abort", waiter.onAbort);
	}
}
