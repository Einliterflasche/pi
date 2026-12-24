import { openAICompletionsApi } from "../api/openai-completions.lazy.ts";
import { envApiKeyAuth } from "../auth/helpers.ts";
import { createProvider, type Provider } from "../models.ts";
import { PPQ_MODELS } from "./ppq.models.ts";
import { PPQ_BASE_URL } from "./ppq-config.ts";

export function ppqProvider(): Provider<"openai-completions"> {
	return createProvider({
		id: "ppq",
		name: "PPQ.ai",
		baseUrl: PPQ_BASE_URL,
		auth: { apiKey: envApiKeyAuth("PPQ.ai API key", ["PPQ_API_KEY"]) },
		models: Object.values(PPQ_MODELS),
		api: openAICompletionsApi(),
	});
}
