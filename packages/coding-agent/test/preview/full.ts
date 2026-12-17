// Run the production CLI against a fresh transcript and local model on every save.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { SessionManager } from "../../src/core/session-manager.ts";
import { main } from "../../src/main.ts";
import { seedTranscript } from "./transcript.ts";

const agentDir = mkdtempSync(join(tmpdir(), "pi-preview-"));
process.once("exit", () => rmSync(agentDir, { recursive: true, force: true }));
// The CLI migrates loose JSONL files out of the agent directory on startup.
const session = SessionManager.create(process.cwd(), join(agentDir, "fixtures"));
const scenario = process.argv[2] ?? "default";
const previewJobs =
	scenario === "jobs" || scenario === "agents"
		? [
				"cargo test --workspace --all-features --locked --no-fail-fast --test integration -- --nocapture --test-threads=4 --skip slow_network_tests",
				"cargo clippy --workspace --all-targets --all-features --locked -- -D warnings",
			]
		: [];
// Keep job logs inside the disposable preview directory across watch restarts.
if (previewJobs.length) process.env[process.platform === "win32" ? "TEMP" : "TMPDIR"] = agentDir;
seedTranscript(session, previewJobs.length ? "tools" : scenario);
const file = session.getSessionFile();
if (!file) throw new Error("Could not create preview session");

const faux = createFauxCore({ api: "faux" });
faux.setResponder(() => {
	if (previewJobs.length && faux.state.callCount === 1) {
		return fauxAssistantMessage(
			previewJobs.map((command) => fauxToolCall("shell", { command, blocking: false })),
			{ stopReason: "toolUse" },
		);
	}
	return fauxAssistantMessage("**Preview reply.** This response was generated locally.");
});
const model = faux.getModel();
const args = [
	"--agent-dir",
	agentDir,
	"--session",
	file,
	"--model",
	`${model.provider}/${model.id}`,
	"--models",
	`${model.provider}/${model.id}`,
	"--offline",
	"--no-approve",
	"--no-context-files",
	"--no-extensions",
	"--no-mcp",
	...(previewJobs.length ? ["--tools", "shell,await_job,abort_job", "Start the background checks."] : ["--no-tools"]),
];
await main(args, {
	extensionFactories: [
		{
			name: "preview",
			hidden: true,
			factory(pi) {
				if (scenario === "agents") {
					pi.on("session_start", async (_event, ctx) => {
						if (!ctx.agents.list().some((agent) => agent.isRoot && agent.isCaller)) return;
						await ctx.agents.spawn({ name: "scout" });
						await ctx.agents.spawn({ name: "reviewer" });
					});
				}
				// Use real job events without running commands or touching the working tree.
				if (previewJobs.length) {
					pi.registerTool({
						name: "shell",
						label: "Shell",
						description: "Simulate a background check",
						parameters: Type.Object({ command: Type.String() }),
						async execute(_id, { command }, signal, _onUpdate, ctx) {
							await ctx.job?.ensureFiles();
							const testing = command.startsWith("cargo test");
							ctx.job?.writeOutput("stderr", Buffer.from("    Checking workspace v0.1.0\n"));
							for (let i = 1; i <= 60; i++) {
								const line = testing
									? `test integration::layout::case_${i} ... ok`
									: `Checking crate ${i} of 60`;
								ctx.job?.writeOutput("stdout", Buffer.from(`${line}\n`));
								await delay(1000, undefined, { signal });
							}
							return { content: [{ type: "text", text: "Passed" }], details: {} };
						},
					});
				}
				pi.registerProvider(model.provider, {
					api: model.api,
					baseUrl: model.baseUrl,
					apiKey: "preview",
					models: [model],
					streamSimple: faux.streamSimple,
				});
			},
		},
	],
});
