// Only the attested router can open PPQ chat bodies. PPQ authenticates and bills the outer HTTP request.
import type { webcrypto } from "node:crypto";
import OpenAI from "openai";
import { attestationRelay, ConfigurationError, EnclaveHTTPClient, TinfoilError } from "tinfoil";
import { PPQ_BASE_URL, PPQ_MODEL, PPQ_RELAY } from "../providers/ppq-config.ts";
import type { CacheRetention, FetchFunction, Model } from "../types.ts";
import { raceWithAbortSignal } from "../utils/abort.ts";
import { isContextOverflowError } from "../utils/overflow.ts";

class PpqError extends Error {}

/** A PPQ provider name or the private endpoint must always select the sealed transport. */
export function isPpqModel(model: Model<"openai-completions">): boolean {
	return model.provider.trim().toLowerCase() === "ppq" || model.baseUrl === PPQ_BASE_URL;
}

/** Undo the OpenAI SDK's connection error wrapper before pi retries a rejected exchange. */
export function rethrowPpqError(error: unknown): never {
	if (error instanceof Error && error.cause instanceof PpqError) throw error.cause;
	throw error;
}

// Each transport shares verification work, never credentials. The SDK refreshes expired evidence
// and re-verifies on a key rotation. Its EHBP transport holds no sockets of its own.
const clients = new WeakMap<FetchFunction, Promise<EnclaveHTTPClient>>();

function verifiedRouter(send: FetchFunction): Promise<EnclaveHTTPClient> {
	let pending = clients.get(send);
	if (!pending) {
		// The SDK normally follows HTTPS redirects for public attestation documents.
		// PPQ serves both paths directly. Keep the challenge on the same origin as the sealed POST.
		const relay: FetchFunction = async (input, init) => {
			const response = await send(input, init);
			if (response.status >= 300 && response.status < 400) {
				void response.body?.cancel().catch(() => {});
				throw new ConfigurationError("Unexpected PPQ relay redirect");
			}
			return response;
		};
		pending = EnclaveHTTPClient.create(
			"inference.tinfoil.sh",
			{ kind: "repoPin", repo: "tinfoilsh/confidential-model-router" },
			{
				transport: { kind: "ehbp", proxyURL: PPQ_RELAY, fetch: relay },
				fetchAttestation: attestationRelay(PPQ_RELAY, { fetch: relay }),
			},
		).catch((error: unknown) => {
			clients.delete(send);
			throw error;
		});
		clients.set(send, pending);
	}
	return pending;
}

// PPQ uses a shared upstream credential. Partition the router's prompt cache by caller without
// keeping API keys around or exposing them to the model. The secret changes on process restart.
let cacheKey: Promise<webcrypto.CryptoKey> | undefined;

async function cacheSecret(apiKey: string, retention: CacheRetention): Promise<string> {
	if (retention === "none") return crypto.randomUUID();
	cacheKey ??= crypto.subtle.generateKey({ name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
	const bytes = await crypto.subtle.sign("HMAC", await cacheKey, new TextEncoder().encode(apiKey));
	return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}

// Relay errors can be plaintext. Don't put an unauthenticated body, status text, or echoed
// credentials in pi's transcript. Preserve the HTTP status and retry timing for normal backoff.
async function relayError(response: Response): Promise<Response> {
	const { status } = response;
	const headers = new Headers();
	for (const name of ["retry-after", "retry-after-ms"]) {
		const value = response.headers.get(name);
		if (!value) continue;
		if (/^\d+(\.\d+)?$/.test(value)) headers.set(name, value);
		else if (name === "retry-after" && Number.isFinite(Date.parse(value))) {
			headers.set(name, new Date(value).toUTCString());
		}
	}
	let message = "PPQ encrypted request failed";
	// With a response nonce the SDK authenticates the body as it is read, including for errors.
	// Without one the relay may have generated the error itself. Only the former can request compaction.
	if ((status === 400 || status === 422) && response.headers.has("ehbp-response-nonce")) {
		if (isContextOverflowError("ppq", await response.text())) message = "PPQ input exceeds the context window.";
	} else {
		void response.body?.cancel().catch(() => {});
	}
	if (status === 401 || status === 403) message = "PPQ authentication failed. Check your PPQ API key.";
	if (status === 402) message = "Insufficient PPQ balance.";
	if (status === 429) message = "PPQ rate limit exceeded.";
	return Response.json({ error: { message } }, { status, headers });
}

/** Reuse the OpenAI streaming parser while keeping both the destination and network headers fixed. */
export function createPpqClient(
	model: Model<"openai-completions">,
	apiKey: string,
	retention: CacheRetention,
	send: FetchFunction = globalThis.fetch,
): OpenAI {
	if (model.id !== PPQ_MODEL || model.baseUrl !== PPQ_BASE_URL) {
		throw new Error(`PPQ only supports ppq/${PPQ_MODEL} through its encrypted relay.`);
	}
	// Fetch can include the entire header value in errors about invalid credentials.
	if (!/^[\x21-\x7e]+$/.test(apiKey)) throw new Error("Invalid PPQ API key. Check for spaces or line breaks.");
	return new OpenAI({
		apiKey: "unused",
		baseURL: PPQ_BASE_URL,
		dangerouslyAllowBrowser: true,
		logLevel: "off",
		fetch: async (_url, init) => {
			const signal = init?.signal;
			signal?.throwIfAborted();
			// Check the final wire payload after sampling overrides, extensions and SDK serialization.
			// A bodyless request would opt out of EHBP in both directions.
			if (init?.method !== "POST" || typeof init.body !== "string") {
				throw new PpqError("PPQ requires a JSON chat request.");
			}
			const body: Record<string, unknown> = JSON.parse(init.body);
			if (body?.model !== PPQ_MODEL || body.stream !== true) {
				throw new PpqError(`PPQ requires a streaming request for ${PPQ_MODEL}.`);
			}
			if (!Array.isArray(body.tools) || body.tools.length === 0) {
				delete body.tools;
				delete body.tool_choice;
			}
			body.user_cache_secret = await cacheSecret(apiKey, retention);
			signal?.throwIfAborted();
			try {
				const pending = verifiedRouter(send);
				const router = await (signal ? raceWithAbortSignal(pending, signal) : pending);
				signal?.throwIfAborted();
				const response = await router.fetch(new URL("v1/chat/completions", router.baseURL), {
					method: "POST",
					headers: {
						Authorization: `Bearer ${apiKey}`,
						"Content-Type": "application/json",
						"X-Private-Model": "private/deepseek-v4-1-flash",
						"x-query-source": "api",
					},
					body: JSON.stringify(body),
					signal,
				});
				if (!response.ok) return await relayError(response);
				// EHBP authenticates the stream, but the relay controls the HTTP headers.
				return new Response(response.body, {
					status: response.status,
					headers: { "content-type": "text/event-stream" },
				});
			} catch (error) {
				signal?.throwIfAborted();
				if (error instanceof TinfoilError && error.category !== "network") {
					throw new PpqError("PPQ enclave attestation or encrypted response verification failed.");
				}
				throw new Error("Could not establish an encrypted connection to PPQ.");
			}
		},
	});
}
