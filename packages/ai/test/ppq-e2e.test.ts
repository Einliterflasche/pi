// From packages/ai, run PI_PPQ_LIVE=attest node ../../node_modules/vitest/dist/cli.js --run test/ppq-e2e.test.ts
// for public checks only. PI_PPQ_LIVE=inference with PPQ_API_KEY also makes one paid, synthetic request.
import { PROTOCOL } from "ehbp";
import { describe, expect, it } from "vitest";
import { completeSimple, getModel } from "../src/compat.ts";
import type { Context, FetchFunction } from "../src/types.ts";

const mode = process.env.PI_PPQ_LIVE;
const model = getModel("ppq", "deepseek-v4-1-flash-1214");
const prompt = "Reply with just the word verified";
const context: Context = { messages: [{ role: "user", content: prompt, timestamp: 0 }] };
const chatUrl = "https://api.ppq.ai/private/v1/chat/completions";

function isPublicChallenge(request: Request): boolean {
	const url = new URL(request.url);
	return (
		request.method === "GET" &&
		!request.headers.has("authorization") &&
		url.origin === "https://api.ppq.ai" &&
		url.pathname === "/private/.well-known/tinfoil-attestation"
	);
}

describe.skipIf(mode !== "attest" && mode !== "inference")("live PPQ encrypted chat", () => {
	it("still routes the private alias to the pinned model", async () => {
		const response = await fetch("https://api.ppq.ai/v1/models", { signal: AbortSignal.timeout(15_000) });
		expect(response.ok).toBe(true);
		expect(await response.json()).toMatchObject({
			data: expect.arrayContaining([
				expect.objectContaining({
					id: "private/deepseek-v4-1-flash",
					upstream_model: model.id,
					privacyLevel: "e2e",
				}),
			]),
		});
	});

	it("verifies live evidence, seals locally and rejects the same evidence for a new challenge", async () => {
		const apiKey = "local-test-only";
		const posts: Request[] = [];
		let evidence: ArrayBuffer | undefined;
		const capture: FetchFunction = async (input, init) => {
			const request = new Request(input, init);
			// Only the public challenge can leave this test. Never forward a key or a request body.
			if (isPublicChallenge(request)) {
				const response = await fetch(request);
				if (response.ok) evidence = await response.clone().arrayBuffer();
				return response;
			}
			posts.push(request);
			return new Response("untrusted response");
		};
		const result = await completeSimple(model, context, { apiKey, fetch: capture });
		expect(posts, result.errorMessage).toHaveLength(1);
		expect(posts[0].url).toBe(chatUrl);
		expect(posts[0].headers.has(PROTOCOL.ENCAPSULATED_KEY_HEADER)).toBe(true);
		expect(Buffer.from(await posts[0].arrayBuffer()).includes(prompt)).toBe(false);
		expect(result.stopReason).toBe("error");
		expect(result.content).toHaveLength(0);
		expect(evidence).toBeDefined();
		const replayed: Request[] = [];
		const replay: FetchFunction = async (input, init) => {
			replayed.push(new Request(input, init));
			return new Response(evidence);
		};
		const rejection = await completeSimple(model, context, { apiKey, fetch: replay });
		expect(rejection.stopReason).toBe("error");
		expect(rejection.errorMessage).toContain("attestation");
		expect(replayed.length).toBeGreaterThan(0);
		expect(replayed.every((request) => request.method === "GET")).toBe(true);
	}, 90_000);

	it.skipIf(mode !== "inference")(
		"streams a real encrypted completion",
		async () => {
			const apiKey = process.env.PPQ_API_KEY;
			if (!apiKey) throw new Error("PI_PPQ_LIVE=inference requires PPQ_API_KEY");
			let posted = false;
			// Limit even SDK-internal retries to a single potentially billable exchange.
			const send: FetchFunction = async (input, init) => {
				const request = new Request(input, init);
				if (isPublicChallenge(request)) return fetch(request);
				if (
					posted ||
					request.method !== "POST" ||
					request.url !== chatUrl ||
					request.redirect !== "manual" ||
					!request.headers.has(PROTOCOL.ENCAPSULATED_KEY_HEADER) ||
					Buffer.from(await request.clone().arrayBuffer()).includes(prompt)
				) {
					throw new Error("Unexpected request during PPQ live test");
				}
				posted = true;
				return fetch(request);
			};
			const reply = await completeSimple(model, context, {
				apiKey,
				fetch: send,
				maxTokens: 16,
				maxRetries: 0,
				timeoutMs: 90_000,
			});
			expect(reply.stopReason, reply.errorMessage).toBe("stop");
			expect(reply.content.some((block) => block.type === "text" && /verified/i.test(block.text))).toBe(true);
			expect(reply.usage.output).toBeGreaterThan(0);
			console.info(`PPQ usage: ${reply.usage.input} input tokens, ${reply.usage.output} output tokens`);
		},
		120_000,
	);
});
