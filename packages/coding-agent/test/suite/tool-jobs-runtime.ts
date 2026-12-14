import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FauxProviderRegistration } from "@earendil-works/pi-ai/compat";
import { registerFauxProvider } from "@earendil-works/pi-ai/compat";
import {
	type CreateAgentSessionRuntimeFactory,
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
} from "../../src/core/agent-session-runtime.ts";
import { AuthStorage } from "../../src/core/auth-storage.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { type Settings, SettingsManager } from "../../src/core/settings-manager.ts";
import type { ExtensionFactory } from "../../src/index.ts";
import { createInMemoryModelRegistry, getModelRuntime } from "../model-runtime-test-utils.ts";

export interface JobRuntimeOptions {
	/** Settings overrides; `autoBackgroundAfterMs` can also be set here. */
	settings?: Partial<Settings>;
	autoBackgroundAfterMs?: number;
	extensionFactories?: ExtensionFactory[];
	sessionManager?: SessionManager;
	sessionDir?: string;
}

export interface JobRuntimeFixture {
	runtime: Awaited<ReturnType<typeof createAgentSessionRuntime>>;
	faux: FauxProviderRegistration;
	tempDir: string;
	cleanup: (runtimeAlreadyDisposed?: boolean) => Promise<void>;
}

/** Create a persisted AgentSessionRuntime with a faux provider and real local job files. */
export async function createJobRuntime(options: JobRuntimeOptions = {}): Promise<JobRuntimeFixture> {
	const tempDir = mkdtempSync(join(tmpdir(), "pi-job-runtime-"));
	const faux = registerFauxProvider();
	faux.setResponses([]);

	const authStorage = AuthStorage.inMemory();
	await authStorage.modify(faux.getModel().provider, async () => ({ type: "api_key", key: "faux-key" }));
	const modelRegistry = await createInMemoryModelRegistry(authStorage);
	modelRegistry.registerProvider(faux.getModel().provider, {
		baseUrl: faux.getModel().baseUrl,
		apiKey: "faux-key",
		api: faux.api,
		models: faux.models.map((model) => ({
			id: model.id,
			name: model.name,
			api: model.api,
			reasoning: model.reasoning,
			input: model.input,
			inputLimits: model.inputLimits,
			cost: model.cost,
			contextWindow: model.contextWindow,
			maxTokens: model.maxTokens,
			baseUrl: model.baseUrl,
			rank: model.rank,
			label: model.label,
		})),
	});
	const modelRuntime = getModelRuntime(modelRegistry);
	const settingsManager = SettingsManager.inMemory({
		...options.settings,
		...(options.autoBackgroundAfterMs === undefined ? {} : { autoBackgroundAfterMs: options.autoBackgroundAfterMs }),
	});

	const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd, sessionManager, sessionStartEvent }) => {
		const services = await createAgentSessionServices({
			cwd,
			agentDir: tempDir,
			modelRuntime,
			settingsManager,
			resourceLoaderOptions: {
				extensionFactories: options.extensionFactories ?? [],
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
			},
		});
		return {
			...(await createAgentSessionFromServices({
				services,
				sessionManager,
				sessionStartEvent,
				model: faux.getModel(),
			})),
			services,
			diagnostics: services.diagnostics,
		};
	};
	const sessionManager =
		options.sessionManager ?? SessionManager.create(tempDir, options.sessionDir ?? join(tempDir, "sessions"));
	const runtime = await createAgentSessionRuntime(createRuntime, {
		cwd: tempDir,
		agentDir: tempDir,
		sessionManager,
	});
	await runtime.session.bindExtensions({});

	let disposed = false;
	return {
		runtime,
		faux,
		tempDir,
		async cleanup(runtimeAlreadyDisposed = false) {
			if (disposed) return;
			disposed = true;
			if (!runtimeAlreadyDisposed) await runtime.dispose();
			faux.unregister();
			rmSync(tempDir, { recursive: true, force: true });
		},
	};
}
