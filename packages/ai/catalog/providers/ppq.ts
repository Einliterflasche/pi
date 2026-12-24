import { PPQ_BASE_URL, PPQ_MODEL } from "../../src/providers/ppq-config.ts";
import { defineProvider } from "../define.ts";

// https://api.ppq.ai/v1/models gives the rates for private/deepseek-v4-1-flash.
// The encrypted body uses the model and reasoning parameters from https://inference.tinfoil.sh/v1/models.
export default defineProvider({
	id: "ppq",
	models: () => [
		{
			id: PPQ_MODEL,
			name: "DeepSeek V4.1 Flash 1214 (E2EE)",
			provider: "ppq",
			api: "openai-completions",
			baseUrl: PPQ_BASE_URL,
			reasoning: true,
			thinkingLevelMap: { minimal: null, low: "low", medium: null, high: "high", xhigh: "xhigh", max: "max" },
			input: ["text", "image"],
			cost: { input: 0.633, output: 1.52975, cacheRead: 0.01055, cacheWrite: 0.633 },
			contextWindow: 1048576,
			maxTokens: 65536,
		},
	],
	compat: {
		"openai-completions": {
			supportsStore: false,
			supportsLongCacheRetention: false,
			maxTokensField: "max_tokens",
			thinkingFormat: "chat-template",
			chatTemplateKwargs: {
				thinking: { $var: "thinking.enabled" },
				reasoning_effort: { $var: "thinking.effort", omitWhenOff: true },
			},
		},
	},
});
