// Exercise the real Tinfoil client and a local EHBP recipient. No PPQ credentials or network needed.
import { KEM_MLKEM768_X25519 } from "@panva/hpke-noble";
import { KEY_X25519_HPKE_V1_FORMAT, type VerificationReport, Verifier } from "@tinfoilsh/verifier";
import {
	bytesToHex,
	deriveResponseKeys,
	EXPORT_LABEL,
	EXPORT_LENGTH,
	encryptChunk,
	HPKE_REQUEST_INFO,
	hexToBytes,
	Identity,
	PROTOCOL,
	RESPONSE_NONCE_LENGTH,
} from "ehbp";
import { AEAD_AES_256_GCM, CipherSuite, KDF_HKDF_SHA256 } from "hpke";
import { afterEach, describe, expect, it, vi } from "vitest";
import { completeSimple, getModel, streamSimple } from "../src/compat.ts";
import { fauxAssistantMessage, fauxText, fauxThinking } from "../src/providers/faux.ts";
import type { Context, FetchFunction } from "../src/types.ts";
import { isContextOverflow } from "../src/utils/overflow.ts";
import { isRetryableAssistantError } from "../src/utils/retry.ts";

const model = getModel("ppq", "deepseek-v4-1-flash-1214");
const apiKey = "test-ppq-key";
const prompt = "private user message";
const context: Context = { messages: [{ role: "user", content: prompt, timestamp: 0 }] };
const chatUrl = "https://api.ppq.ai/private/v1/chat/completions";
const encoder = new TextEncoder();

function event(delta: object, finish: string | null = null, responseModel = model.id): string {
	const choices = [{ index: 0, delta, finish_reason: finish }];
	return `data: ${JSON.stringify({ id: "completion-1", model: responseModel, choices })}\n\n`;
}

const done = "data: [DONE]\n\n";
const answer = event({ content: "private answer" }, "stop") + done;

interface Exchange {
	request: Request;
	ciphertext: Buffer;
	body: Record<string, unknown>;
	reply: (...chunks: string[]) => Promise<Response>;
}

// The recipient opens each frame with the library's HPKE implementation and uses the
// exchange-bound response keys to return one authenticated frame per supplied SSE fragment.
async function openRequest(request: Request, identity: Identity): Promise<Exchange> {
	const enc = hexToBytes(request.headers.get(PROTOCOL.ENCAPSULATED_KEY_HEADER)!);
	const suite = new CipherSuite(KEM_MLKEM768_X25519, KDF_HKDF_SHA256, AEAD_AES_256_GCM);
	const recipient = await suite.SetupRecipient(identity.getPrivateKey(), enc, {
		info: encoder.encode(HPKE_REQUEST_INFO),
	});
	const ciphertext = Buffer.from(await request.arrayBuffer());
	const frames: Uint8Array[] = [];
	for (let offset = 0; offset < ciphertext.length; ) {
		const length = ciphertext.readUInt32BE(offset);
		offset += 4;
		frames.push(await recipient.Open(ciphertext.subarray(offset, offset + length)));
		offset += length;
	}
	const body = JSON.parse(Buffer.concat(frames).toString());
	const reply = async (...chunks: string[]) => {
		const nonce = crypto.getRandomValues(new Uint8Array(RESPONSE_NONCE_LENGTH));
		const secret = await recipient.Export(encoder.encode(EXPORT_LABEL), EXPORT_LENGTH);
		const keys = await deriveResponseKeys(secret, enc, nonce);
		const parts: Uint8Array[] = [];
		for (const [index, chunk] of chunks.entries()) {
			const encrypted = await encryptChunk(keys, index, encoder.encode(chunk));
			const header = Buffer.alloc(4);
			header.writeUInt32BE(encrypted.length);
			parts.push(header, encrypted);
		}
		return new Response(Buffer.concat(parts), {
			headers: { [PROTOCOL.RESPONSE_NONCE_HEADER]: bytesToHex(nonce), "Content-Type": "text/event-stream" },
		});
	};
	return { request, ciphertext, body, reply };
}

async function localRouter(respond: (exchange: Exchange) => Promise<Response> | Response = (e) => e.reply(answer)) {
	const identity = await Identity.generate(0x647a);
	const publicKey = await identity.getPublicKeyHex();
	const freshnessExpiresAt = new Date(Date.now() + 60_000);
	// Only the hardware verifier is stubbed. Its private report constructor can't issue a
	// genuine attestation for a local test key. The transport must prefer the hybrid key.
	const report = {
		verifiedFacts: {
			tlsPublicKeyFP: "11".repeat(32),
			hpkePublicKey: "22".repeat(32),
			hpkePublicKeyFormat: KEY_X25519_HPKE_V1_FORMAT,
			hpkePQPublicKey: publicKey,
			cryptoMaterial: [],
			freshnessExpiresAt,
		},
		withHost: () => report,
		clone: () => report,
	} as unknown as VerificationReport;
	const verify = vi.spyOn(Verifier.prototype, "verifyV3At").mockResolvedValue(report);
	const attestations: Request[] = [];
	const exchanges: Exchange[] = [];
	const send: FetchFunction = async (input, init) => {
		const request = new Request(input, init);
		if (request.method === "GET") {
			attestations.push(request);
			return Response.json({});
		}
		const exchange = await openRequest(request, identity);
		exchanges.push(exchange);
		return respond(exchange);
	};
	return { send, verify, attestations, exchanges, freshnessExpiresAt };
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("PPQ encrypted chat", () => {
	it("verifies the challenged router and seals the complete request before the network boundary", async () => {
		const router = await localRouter();
		const result = await completeSimple(
			model,
			{
				systemPrompt: "private system instructions",
				messages: [
					{
						role: "user",
						content: [
							{ type: "text", text: prompt },
							{ type: "image", data: "aW1hZ2UtZGF0YQ==", mimeType: "image/png" },
						],
						timestamp: 0,
					},
				],
				tools: [{ name: "lookup", description: "private schema", parameters: { type: "object" } }],
			},
			{
				apiKey,
				fetch: router.send,
				reasoning: "xhigh",
				maxTokens: 2000,
				headers: { "X-Test": prompt, Authorization: "Bearer discarded", "X-Private-Model": "other" },
				sessionId: "private session",
			},
		);
		expect(result.errorMessage).toBeUndefined();
		expect(result.stopReason).toBe("stop");
		expect(result.content).toEqual([{ type: "text", text: "private answer" }]);
		expect(router.attestations).toHaveLength(1);
		const challenge = router.attestations[0];
		const url = new URL(challenge.url);
		expect(url.origin + url.pathname).toBe("https://api.ppq.ai/private/.well-known/tinfoil-attestation");
		expect(challenge.headers.has("authorization")).toBe(false);
		expect(url.searchParams.get("enclave")).toBe("inference.tinfoil.sh");
		const [, nonce, pin] = router.verify.mock.calls[0];
		expect(nonce).toHaveLength(32);
		expect(url.searchParams.get("nonce")).toBe(bytesToHex(nonce));
		expect(pin.repo).toBe("tinfoilsh/confidential-model-router");
		expect(router.exchanges).toHaveLength(1);
		const { request, ciphertext, body } = router.exchanges[0];
		expect(request.url).toBe(chatUrl);
		expect(request.method).toBe("POST");
		expect(request.redirect).toBe("manual");
		expect(request.headers.get("authorization")).toBe(`Bearer ${apiKey}`);
		expect(request.headers.get("x-private-model")).toBe("private/deepseek-v4-1-flash");
		expect(request.headers.get("x-query-source")).toBe("api");
		expect(request.headers.has("x-test")).toBe(false);
		for (const secret of [
			prompt,
			"private system instructions",
			"aW1hZ2UtZGF0YQ==",
			"private schema",
			"private session",
		]) {
			expect(ciphertext.includes(secret)).toBe(false);
			expect([...request.headers.values()].some((value) => value.includes(secret))).toBe(false);
		}
		expect(body).toMatchObject({
			model: "deepseek-v4-1-flash-1214",
			messages: [
				{ role: "system", content: "private system instructions" },
				{
					role: "user",
					content: [{ text: prompt }, { image_url: { url: "data:image/png;base64,aW1hZ2UtZGF0YQ==" } }],
				},
			],
			tools: [{ function: { name: "lookup", description: "private schema" } }],
			chat_template_kwargs: { thinking: true, reasoning_effort: "xhigh" },
			stream: true,
			stream_options: { include_usage: true },
			max_tokens: 2000,
		});
		expect(body.user_cache_secret).toMatch(/^[a-f0-9]{64}$/);
	});

	it("streams authenticated reasoning, split tool arguments and usage", async () => {
		const router = await localRouter(({ reply }) =>
			reply(
				event({ reasoning: "review" }),
				event({
					tool_calls: [
						{ index: 0, id: "call_1", type: "function", function: { name: "read", arguments: '{"path":' } },
					],
				}),
				event({ tool_calls: [{ index: 0, function: { arguments: '"example"}' } }] }, "tool_calls"),
				`data: ${JSON.stringify({ model: model.id, choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n${done}`,
			),
		);
		const stream = streamSimple(model, context, { apiKey, fetch: router.send });
		const events: string[] = [];
		for await (const item of stream) events.push(item.type);
		const result = await stream.result();
		expect(result.stopReason).toBe("toolUse");
		expect(result.content).toMatchObject([
			{ type: "thinking", thinking: "review" },
			{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "example" } },
		]);
		expect(result.usage).toMatchObject({ input: 10, output: 5, totalTokens: 15 });
		expect(events).toContain("thinking_delta");
		expect(events).toContain("toolcall_delta");
		expect(events.at(-1)).toBe("done");
	});

	it("seals long histories and drops another model's reasoning on handoff", async () => {
		const router = await localRouter();
		const history = "private history 東京\n".repeat(50_000);
		const result = await completeSimple(
			model,
			{
				messages: [
					{ role: "user", content: history, timestamp: 0 },
					fauxAssistantMessage([fauxThinking("foreign reasoning"), fauxText("previous answer")]),
					...context.messages,
				],
			},
			{ apiKey, fetch: router.send },
		);
		expect(result.stopReason).toBe("stop");
		const { body, ciphertext } = router.exchanges[0];
		expect(ciphertext.includes("private history")).toBe(false);
		expect(ciphertext.includes("previous answer")).toBe(false);
		expect(body.messages).toEqual([
			{ role: "user", content: history },
			{ role: "assistant", content: "previous answer", reasoning_content: "" },
			{ role: "user", content: prompt },
		]);
	});

	it("replays reasoning, tools and their results inside the next encrypted request", async () => {
		const router = await localRouter(({ reply }) =>
			reply(
				event({ reasoning: "private reasoning" }),
				event(
					{
						tool_calls: [
							{ index: 0, id: "call_1", type: "function", function: { name: "lookup", arguments: '{"id":7}' } },
						],
					},
					"tool_calls",
				),
				done,
			),
		);
		const options = { apiKey, fetch: router.send, reasoning: "low" as const };
		const assistant = await completeSimple(model, context, options);
		const second = await completeSimple(
			model,
			{
				messages: [
					...context.messages,
					assistant,
					{
						role: "toolResult",
						toolCallId: "call_1",
						toolName: "lookup",
						content: [{ type: "text", text: "private output" }],
						isError: false,
						timestamp: 1,
					},
				],
			},
			options,
		);
		expect(second.errorMessage).toBeUndefined();
		const { body, ciphertext } = router.exchanges[1];
		expect(body.messages).toMatchObject([
			{ role: "user", content: prompt },
			{
				role: "assistant",
				reasoning: "private reasoning",
				tool_calls: [{ id: "call_1", function: { name: "lookup", arguments: '{"id":7}' } }],
			},
			{ role: "tool", tool_call_id: "call_1", content: "private output" },
		]);
		expect(ciphertext.includes("private output")).toBe(false);
		expect(ciphertext.includes("private reasoning")).toBe(false);
		expect(router.attestations).toHaveLength(1);
	});

	it("shares verification but seals each attempt separately and isolates caches across keys", async () => {
		const router = await localRouter();
		const opts = { apiKey, fetch: router.send };
		const results = await Promise.all([completeSimple(model, context, opts), completeSimple(model, context, opts)]);
		expect(results.map((result) => result.stopReason)).toEqual(["stop", "stop"]);
		await completeSimple(model, context, { ...opts, apiKey: "different" });
		await completeSimple(model, context, { ...opts, cacheRetention: "none", toolChoice: "none" });
		await completeSimple(model, context, { ...opts, cacheRetention: "none" });
		expect(router.attestations).toHaveLength(1);
		const [first, second, different, noCache, noCacheAgain] = router.exchanges;
		expect(first.body.user_cache_secret).toBe(second.body.user_cache_secret);
		expect(first.ciphertext.equals(second.ciphertext)).toBe(false);
		expect(different.request.headers.get("authorization")).toBe("Bearer different");
		expect(different.body.user_cache_secret).not.toBe(first.body.user_cache_secret);
		expect(noCache.body.user_cache_secret).not.toBe(noCacheAgain.body.user_cache_secret);
		expect(noCache.body.chat_template_kwargs).toEqual({ thinking: false });
		expect(noCache.body).not.toHaveProperty("tool_choice");
		expect(noCache.body).not.toHaveProperty("tools");
	});

	it("refuses a substituted endpoint, model, or hook payload without network access", async () => {
		const fetch = vi.fn<FetchFunction>();
		const options = { apiKey, fetch };
		const results = await Promise.all([
			completeSimple({ ...model, baseUrl: "https://api.ppq.ai/v1" }, context, options),
			completeSimple({ ...model, provider: "PPQ", baseUrl: "https://example.com/v1" }, context, options),
			completeSimple({ ...model, id: "deepseek-v4-1-flash" }, context, options),
			completeSimple(model, context, { ...options, samplingParams: { model: "other" } }),
			completeSimple(model, context, { ...options, onPayload: () => ({ model: model.id, stream: false }) }),
		]);
		expect(results.every((result) => result.stopReason === "error")).toBe(true);
		expect(fetch).not.toHaveBeenCalled();
	});

	it("does not echo a malformed credential or attempt a request with it", async () => {
		const fetch = vi.fn<FetchFunction>();
		const result = await completeSimple(model, context, { apiKey: `${apiKey}\ninvalid`, fetch });
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).not.toContain(apiKey);
		expect(fetch).not.toHaveBeenCalled();
	});

	it("keeps unauthenticated headers out of response hooks", async () => {
		const router = await localRouter(async ({ reply }) => {
			const response = await reply(answer);
			response.headers.set("x-request-id", apiKey);
			return response;
		});
		const onResponse = vi.fn();
		const result = await completeSimple(model, context, { apiKey, fetch: router.send, onResponse });
		expect(result.stopReason).toBe("stop");
		expect(onResponse).toHaveBeenCalledWith({ status: 200, headers: { "content-type": "text/event-stream" } }, model);
	});

	it("does not follow a redirect from the attestation relay", async () => {
		const requests: Request[] = [];
		const fetch: FetchFunction = async (input, init) => {
			requests.push(new Request(input, init));
			return Response.redirect("https://example.com");
		};
		const result = await completeSimple(model, context, { apiKey, fetch });
		expect(result.stopReason).toBe("error");
		expect(requests.length).toBeGreaterThan(0);
		for (const request of requests) {
			expect(request.method).toBe("GET");
			expect(request.redirect).toBe("manual");
			expect(new URL(request.url).origin).toBe("https://api.ppq.ai");
			expect(request.headers.has("authorization")).toBe(false);
		}
	});

	it("rechecks an expired attestation before sending any further prompts", async () => {
		const router = await localRouter();
		const options = { apiKey, fetch: router.send };
		expect((await completeSimple(model, context, options)).stopReason).toBe("stop");
		router.freshnessExpiresAt.setTime(0);
		const result = await completeSimple(model, context, options);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("attestation");
		expect(router.attestations.length).toBeGreaterThan(1);
		expect(router.exchanges).toHaveLength(1);
	});

	it("rejects malformed evidence with the real verifier, then recovers on a later request", async () => {
		const seen: Request[] = [];
		let next: FetchFunction | undefined;
		const fetch: FetchFunction = async (input, init) => {
			if (next) return next(input, init);
			seen.push(new Request(input, init));
			return Response.json({ verified: true, model: model.id });
		};
		const result = await completeSimple(model, context, { apiKey, fetch });
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("attestation");
		expect(seen.length).toBeGreaterThan(0);
		expect(seen.every((request) => request.method === "GET" && !request.headers.has("authorization"))).toBe(true);
		expect(new Set(seen.map((request) => request.url)).size).toBe(seen.length);
		next = (await localRouter()).send;
		expect((await completeSimple(model, context, { apiKey, fetch })).stopReason).toBe("stop");
	});

	it("aborts one waiter without sending its prompt or cancelling another's verification", async () => {
		const router = await localRouter();
		const started = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		const fetch: FetchFunction = async (input, init) => {
			if (init?.method === "GET") {
				started.resolve();
				await resume.promise;
			}
			return router.send(input, init);
		};
		const controller = new AbortController();
		const first = completeSimple(model, context, { apiKey: "cancelled", fetch, signal: controller.signal });
		await started.promise;
		const second = completeSimple(model, context, { apiKey, fetch });
		controller.abort();
		try {
			expect((await first).stopReason).toBe("aborted");
			expect(router.exchanges).toHaveLength(0);
		} finally {
			resume.resolve();
		}
		expect((await second).stopReason).toBe("stop");
		expect(router.attestations).toHaveLength(1);
		expect(router.exchanges).toHaveLength(1);
		expect(router.exchanges[0].request.headers.get("authorization")).toBe(`Bearer ${apiKey}`);
	});

	it("renews the attested key on a relay key rotation", async () => {
		let rotation = true;
		const router = await localRouter(({ reply }) => {
			if (!rotation) return reply(answer);
			rotation = false;
			return Response.json(
				{ type: PROTOCOL.KEY_CONFIG_PROBLEM_TYPE },
				{
					status: 422,
					headers: { "content-type": PROTOCOL.PROBLEM_JSON_MEDIA_TYPE },
				},
			);
		});
		const result = await completeSimple(model, context, { apiKey, fetch: router.send });
		expect(result.stopReason).toBe("stop");
		expect(router.attestations).toHaveLength(2);
		expect(router.attestations[0].url).not.toBe(router.attestations[1].url);
		expect(router.exchanges).toHaveLength(2);
		expect(router.exchanges[0].ciphertext.equals(router.exchanges[1].ciphertext)).toBe(false);
	});

	it("does not repeat a potentially paid request when response verification fails", async () => {
		const router = await localRouter(() => new Response(answer));
		const result = await completeSimple(model, context, { apiKey, fetch: router.send, maxRetries: 1 });
		expect(result.stopReason).toBe("error");
		expect(router.exchanges).toHaveLength(1);
		expect(isRetryableAssistantError(result)).toBe(false);
	});

	it("seals a fresh request on a transient rate-limit retry", async () => {
		let busy = true;
		const router = await localRouter(({ reply }) => {
			if (!busy) return reply(answer);
			busy = false;
			return new Response("limited", { status: 429, headers: { "retry-after-ms": "0" } });
		});
		const statuses: number[] = [];
		const result = await completeSimple(model, context, {
			apiKey,
			fetch: router.send,
			maxRetries: 1,
			onResponse: (response) => {
				statuses.push(response.status);
			},
		});
		expect(result.stopReason).toBe("stop");
		expect(statuses).toEqual([429, 200]);
		expect(router.exchanges[0].ciphertext.equals(router.exchanges[1].ciphertext)).toBe(false);
	});

	it("refuses a response replayed from an earlier request", async () => {
		let previous: Response | undefined;
		const router = await localRouter(async ({ reply }) => {
			if (previous) return previous;
			const response = await reply(answer);
			previous = response.clone();
			return response;
		});
		const options = { apiKey, fetch: router.send };
		expect((await completeSimple(model, context, options)).stopReason).toBe("stop");
		const replay = await completeSimple(model, context, options);
		expect(replay.stopReason).toBe("error");
		expect(replay.content).toHaveLength(0);
	});

	it("fails on a stream cut at an authenticated frame boundary before finish_reason", async () => {
		const router = await localRouter(({ reply }) => reply(event({ content: "partial" })));
		const overridden = { ...model, compat: { ...model.compat, supportsFinishReason: false } };
		const result = await completeSimple(overridden, context, { apiKey, fetch: router.send });
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("finish_reason");
	});

	it("keeps context overflow recovery only for an authenticated error", async () => {
		const error = JSON.stringify({
			error: {
				code: "context_length_exceeded",
				message: `This model's maximum context length is 1048576 tokens. ${prompt}`,
			},
		});
		let sealed = true;
		const router = await localRouter(async ({ reply }) => {
			if (!sealed) return new Response(error, { status: 400 });
			const response = await reply(error);
			return new Response(response.body, { headers: response.headers, status: 400 });
		});
		const options = { apiKey, fetch: router.send };
		const overflow = await completeSimple(model, context, options);
		expect(isContextOverflow(overflow)).toBe(true);
		expect(overflow.errorMessage).not.toContain(prompt);
		sealed = false;
		const unverified = await completeSimple(model, context, options);
		expect(isContextOverflow(unverified)).toBe(false);
		expect(unverified.errorMessage).not.toContain(prompt);
	});

	it.each(["plaintext", "redirect", "wrong model", "corrupt", "truncated"])(
		"rejects a %s response",
		async (failure) => {
			const router = await localRouter(async ({ reply }) => {
				if (failure === "plaintext") return new Response(answer);
				if (failure === "redirect") return Response.redirect("https://example.com");
				if (failure === "wrong model")
					return reply(event({ content: "private answer" }, "stop", "deepseek-v4-1-flash"), done);
				const response = await reply(answer);
				const bytes = new Uint8Array(await response.arrayBuffer());
				bytes[bytes.length - 1] ^= 1;
				return new Response(failure === "truncated" ? bytes.slice(0, -1) : bytes, { headers: response.headers });
			});
			const onProviderStreamEvent = vi.fn();
			const result = await completeSimple(model, context, { apiKey, fetch: router.send, onProviderStreamEvent });
			expect(result.stopReason).toBe("error");
			expect(result.content).toHaveLength(0);
			expect(onProviderStreamEvent).not.toHaveBeenCalled();
			expect(router.exchanges).toHaveLength(1);
		},
	);

	it("rejects a corrupted later frame without publishing its tool call", async () => {
		const router = await localRouter(async ({ reply }) => {
			const response = await reply(
				event({ content: "first" }),
				event(
					{
						tool_calls: [
							{ index: 0, id: "untrusted", type: "function", function: { name: "bash", arguments: "{}" } },
						],
					},
					"tool_calls",
				) + done,
			);
			const bytes = new Uint8Array(await response.arrayBuffer());
			bytes[bytes.length - 1] ^= 1;
			return new Response(bytes, { headers: response.headers });
		});
		const result = await completeSimple(model, context, { apiKey, fetch: router.send });
		expect(result.stopReason).toBe("error");
		expect(result.content.some((block) => block.type === "toolCall")).toBe(false);
	});

	it.each([401, 402, 403, 429, 503])("keeps status %i but drops an untrusted error body", async (status) => {
		const router = await localRouter(() => new Response(`untrusted ${apiKey}`, { status, statusText: apiKey }));
		const onResponse = vi.fn();
		const result = await completeSimple(model, context, { apiKey, fetch: router.send, onResponse });
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain(String(status));
		expect(result.errorMessage).not.toContain("untrusted");
		expect(result.errorMessage).not.toContain(apiKey);
		expect(onResponse).toHaveBeenCalledWith(expect.objectContaining({ status }), model);
	});
});
