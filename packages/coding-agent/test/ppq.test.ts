// PPQ must keep the same encrypted route across selection, catalog refresh and session restore.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import {
	findExactModelReferenceMatch,
	findInitialModel,
	resolveCliModel,
	resolveModelScopeWithDiagnostics,
} from "../src/core/model-resolver.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { InMemoryCodingAgentModelsStore } from "../src/core/models-store.ts";

const id = "deepseek-v4-1-flash-1214";
const name = `ppq/${id}`;
const runtimes: ModelRuntime[] = [];

async function createRuntime(modelsPath: string | null = null) {
	const credentials = AuthStorage.inMemory({ deepseek: { type: "api_key", key: "different-service" } });
	const runtime = await ModelRuntime.create({
		credentials,
		modelsPath,
		modelsStore: new InMemoryCodingAgentModelsStore(),
		allowModelNetwork: false,
	});
	runtimes.push(runtime);
	return runtime;
}

async function configuredRuntime(provider: string, config: Record<string, unknown>) {
	const dir = mkdtempSync(join(tmpdir(), "pi-ppq-"));
	try {
		const path = join(dir, "models.json");
		writeFileSync(path, JSON.stringify({ providers: { [provider]: config } }));
		return await createRuntime(path);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

afterEach(async () => {
	for (const runtime of runtimes.splice(0)) await runtime.dispose();
});

describe("PPQ provider", () => {
	it("exposes one pinned model through normal API key, CLI and scope selection", async () => {
		vi.stubEnv("PPQ_API_KEY", "from-env");
		const runtime = await createRuntime();
		const provider = runtime.getProvider("ppq")!;
		expect(provider.name).toBe("PPQ.ai");
		expect(provider.auth.apiKey?.name).toBe("PPQ.ai API key");
		expect(provider.refreshModels).toBeUndefined();
		expect((await runtime.getAuth("ppq"))?.auth.apiKey).toBe("from-env");
		const available = await runtime.getAvailable("ppq");
		expect(available.map((item) => item.id)).toEqual([id]);
		expect(getSupportedThinkingLevels(available[0])).toEqual(["off", "low", "high", "xhigh", "max"]);
		expect(resolveCliModel({ modelRuntime: runtime, cliModel: `${name}:high` })).toMatchObject({
			model: { provider: "ppq", id },
			thinkingLevel: "high",
		});
		const scope = await resolveModelScopeWithDiagnostics(["ppq/*"], runtime);
		expect(scope.scopedModels.map(({ model }) => model.id)).toEqual([id]);
	});

	it("accepts a stored key and rejects arbitrary model IDs under ppq", async () => {
		vi.stubEnv("PPQ_API_KEY", undefined);
		const runtime = await createRuntime();
		expect(await runtime.getAvailable("ppq")).toEqual([]);
		const prompt = vi.fn(async () => "test-key");
		await runtime.login("ppq", "api_key", { prompt, notify: vi.fn() });
		expect(prompt).toHaveBeenCalledWith({ type: "secret", message: "Enter PPQ.ai API key" });
		expect((await runtime.getAuth("ppq"))?.auth.apiKey).toBe("test-key");
		expect(resolveCliModel({ modelRuntime: runtime, cliProvider: "ppq", cliModel: id }).model?.id).toBe(id);
		const result = resolveCliModel({ modelRuntime: runtime, cliModel: "ppq/unlisted" });
		expect(result.model).toBeUndefined();
		expect(result.error).toContain("ppq");
		await runtime.logout("ppq");
		expect(await runtime.getAvailable("ppq")).toEqual([]);
	});

	it("keeps PPQ selected when the key is missing on resume or for a saved default", async () => {
		vi.stubEnv("PPQ_API_KEY", undefined);
		const modelRuntime = await createRuntime();
		for (const preferences of [
			{
				sessionModel: { provider: "ppq", modelId: id },
				defaultProvider: "deepseek",
				defaultModelId: "deepseek-flash",
			},
			{ defaultProvider: "ppq", defaultModelId: id },
		]) {
			const { model } = await findInitialModel({
				modelRuntime,
				scopedModels: [],
				isContinuing: !!preferences.sessionModel,
				...preferences,
			});
			expect(model).toMatchObject({ provider: "ppq", id });
			const fetch = vi.fn<typeof globalThis.fetch>();
			const result = await modelRuntime.completeSimple(model!, { messages: [] }, { fetch });
			expect(result.stopReason).toBe("error");
			expect(result.errorMessage).toContain("ppq");
			expect(fetch).not.toHaveBeenCalled();
		}
	});

	it("does not turn a private scope into an unrestricted one without credentials", async () => {
		vi.stubEnv("PPQ_API_KEY", undefined);
		const runtime = await createRuntime();
		for (const pattern of [name, "ppq/*", "PPQ/*:high"]) {
			const scope = await resolveModelScopeWithDiagnostics([pattern], runtime);
			expect(scope.scopedModels.map(({ model }) => model.provider)).toEqual(["ppq"]);
		}
		const missing = await resolveModelScopeWithDiagnostics(["ppq/unknown"], runtime);
		expect(missing.diagnostics).toMatchObject([{ type: "error", code: "no-match" }]);
	});

	it("reserves PPQ-prefixed selections for the built-in provider even without a key", async () => {
		vi.stubEnv("PPQ_API_KEY", undefined);
		const runtime = await createRuntime();
		const pinned = runtime.getModel("ppq", id)!;
		const other = { ...pinned, provider: "PPQ", baseUrl: "https://example.com/v1" };
		const gateway = { ...other, provider: "gateway", id: name };
		expect(findExactModelReferenceMatch(name, [other, gateway])).toBeUndefined();
		expect(findExactModelReferenceMatch(`PPQ/${id}`, [other, gateway, pinned])).toBe(pinned);
		const conflict = resolveCliModel({ modelRuntime: runtime, cliProvider: "deepseek", cliModel: name });
		expect(conflict.model).toBeUndefined();
		expect(conflict.error).toContain(name);
	});

	it("allows an API key from models.json", async () => {
		vi.stubEnv("PPQ_API_KEY", undefined);
		const runtime = await configuredRuntime("ppq", { apiKey: "configured" });
		expect(runtime.getError()).toBeUndefined();
		expect((await runtime.getAuth("ppq"))?.auth.apiKey).toBe("configured");
		expect((await runtime.getAvailable("ppq")).map((model) => model.id)).toEqual([id]);
	});

	it("rejects a case-variant models.json provider that can look like PPQ in the picker", async () => {
		const runtime = await configuredRuntime("PPQ", {
			baseUrl: "https://example.com/v1",
			api: "openai-completions",
			apiKey: "test",
			models: [{ id }],
		});
		expect(runtime.getError()).toContain("PPQ");
		expect(runtime.getProvider("PPQ")).toBeUndefined();
	});

	it.each([
		{ baseUrl: "https://api.ppq.ai/v1" },
		{ api: "openai-responses", models: [{ id }] },
		{ baseUrl: "https://example.com/v1", oauth: "radius" },
	])("keeps the encrypted route after a models.json override %o", async (config) => {
		const runtime = await configuredRuntime("ppq", config);
		expect(runtime.getError()).toContain("ppq");
		expect(runtime.getModel("ppq", id)).toMatchObject({
			api: "openai-completions",
			baseUrl: "https://api.ppq.ai/private/v1",
		});
	});
});
