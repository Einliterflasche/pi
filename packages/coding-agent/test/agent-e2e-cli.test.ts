import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { ENV_AGENT_DIR } from "../src/config.ts";

const cliPath = resolve(__dirname, "../src/cli.ts");
const sourceLoaderUrl = pathToFileURL(resolve(__dirname, "fixtures/source-loader.mjs")).href;
const providerFixtureUrl = pathToFileURL(resolve(__dirname, "fixtures/agents-e2e-provider.ts")).href;

interface CliTemp {
	root: string;
	agentDir: string;
	projectDir: string;
	env: NodeJS.ProcessEnv;
	cleanup(): void;
}

const temps: CliTemp[] = [];
const children: ChildProcessWithoutNullStreams[] = [];

afterEach(() => {
	for (const child of children.splice(0)) {
		if (child.exitCode === null) child.kill("SIGKILL");
	}
	for (const temp of temps.splice(0)) temp.cleanup();
});

function createCliTemp(scenario: "print" | "rpc"): CliTemp {
	const root = mkdtempSync(join(tmpdir(), `pi-agents-cli-${scenario}-`));
	const agentDir = join(root, "agent");
	const projectDir = join(root, "project");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(projectDir, { recursive: true });
	writeFileSync(
		join(agentDir, "models.json"),
		JSON.stringify({
			providers: {
				faux: {
					baseUrl: "http://127.0.0.1:9/v1",
					api: "faux",
					apiKey: "test-key",
					models: [
						{
							id: "faux-1",
							name: "Faux",
							reasoning: false,
							input: ["text"],
							contextWindow: 128000,
							maxTokens: 16384,
						},
					],
				},
			},
		}),
	);
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "faux", defaultModel: "faux-1" }));
	const env: NodeJS.ProcessEnv = {
		...process.env,
		[ENV_AGENT_DIR]: agentDir,
		HOME: root,
		PI_OFFLINE: "1",
		PI_TEST_AGENT_SCENARIO: scenario,
		NO_COLOR: "1",
	};
	return {
		root,
		agentDir,
		projectDir,
		env,
		cleanup() {
			rmSync(root, { recursive: true, force: true });
		},
	};
}

function spawnCli(
	temp: CliTemp,
	args: string[],
	options: { input?: string } = {},
): {
	child: ChildProcessWithoutNullStreams;
	stdout: () => string;
	stderr: () => string;
	closed: Promise<number | null>;
} {
	const child = spawn(
		process.execPath,
		["--import", sourceLoaderUrl, "--import", providerFixtureUrl, cliPath, ...args],
		{
			cwd: temp.projectDir,
			env: temp.env,
			stdio: ["pipe", "pipe", "pipe"],
		},
	);
	children.push(child);
	let stdout = "";
	let stderr = "";
	child.stdout.on("data", (chunk) => {
		stdout += chunk.toString();
	});
	child.stderr.on("data", (chunk) => {
		stderr += chunk.toString();
	});
	const closed = new Promise<number | null>((resolvePromise, reject) => {
		child.on("error", reject);
		child.on("close", (code) => resolvePromise(code));
	});
	if (options.input !== undefined) child.stdin.end(options.input);
	return { child, stdout: () => stdout, stderr: () => stderr, closed };
}

function parseJsonLines(text: string): Array<Record<string, unknown>> {
	return text
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean)
		.map((line) => JSON.parse(line) as Record<string, unknown>);
}

function findSessionFiles(agentDir: string): string[] {
	const sessionsRoot = join(agentDir, "sessions");
	if (!existsSync(sessionsRoot)) return [];
	const result: string[] = [];
	for (const cwdDir of readdirSync(sessionsRoot)) {
		const cwdPath = join(sessionsRoot, cwdDir);
		for (const file of readdirSync(cwdPath)) {
			if (file.endsWith(".jsonl")) result.push(join(cwdPath, file));
		}
	}
	return result;
}

class RpcHarness {
	readonly temp: CliTemp;
	readonly child: ChildProcessWithoutNullStreams;
	private readonly records: Array<Record<string, unknown>> = [];
	private buffer = "";
	private stderr = "";
	private waiters: Array<{
		predicate: (record: Record<string, unknown>) => boolean;
		resolve: (record: Record<string, unknown>) => void;
		reject: (error: Error) => void;
		timer: ReturnType<typeof setTimeout>;
	}> = [];

	constructor(temp: CliTemp) {
		this.temp = temp;
		const spawned = spawnCli(temp, ["--mode", "rpc"]);
		this.child = spawned.child;
		this.child.stdout.on("data", (chunk: Buffer) => {
			this.buffer += chunk.toString();
			let newline = this.buffer.indexOf("\n");
			while (newline !== -1) {
				const line = this.buffer.slice(0, newline).trim();
				this.buffer = this.buffer.slice(newline + 1);
				if (line) {
					const record = JSON.parse(line) as Record<string, unknown>;
					this.records.push(record);
					for (let index = this.waiters.length - 1; index >= 0; index--) {
						const waiter = this.waiters[index]!;
						if (waiter.predicate(record)) {
							clearTimeout(waiter.timer);
							this.waiters.splice(index, 1);
							waiter.resolve(record);
						}
					}
				}
				newline = this.buffer.indexOf("\n");
			}
		});
		this.child.stderr.on("data", (chunk: Buffer) => {
			this.stderr += chunk.toString();
		});
	}

	allRecords(): Array<Record<string, unknown>> {
		return this.records;
	}

	stderrText(): string {
		return this.stderr;
	}

	waitFor(
		predicate: (record: Record<string, unknown>) => boolean,
		timeoutMs = 10000,
	): Promise<Record<string, unknown>> {
		const existing = this.records.find(predicate);
		if (existing) return Promise.resolve(existing);
		return new Promise((resolvePromise, reject) => {
			const waiter = {
				predicate,
				resolve: resolvePromise,
				reject,
				timer: setTimeout(() => {
					this.waiters = this.waiters.filter((candidate) => candidate !== waiter);
					reject(new Error(`Timeout waiting for RPC record. stderr:\n${this.stderr}`));
				}, timeoutMs),
			};
			this.waiters.push(waiter);
		});
	}

	async command(command: Record<string, unknown>, id: string): Promise<Record<string, unknown>> {
		const promise = this.waitFor((record) => record.type === "response" && record.id === id, 10000);
		this.child.stdin.write(`${JSON.stringify({ ...command, id })}\n`);
		return await promise;
	}

	async close(): Promise<number | null> {
		const closed = new Promise<number | null>((resolvePromise) => this.child.once("close", resolvePromise));
		this.child.stdin.end();
		return await Promise.race([
			closed,
			new Promise<number | null>((_, reject) =>
				setTimeout(() => reject(new Error(`RPC process did not exit. stderr:\n${this.stderr}`)), 10000),
			),
		]);
	}
}

describe("CLI E2E: real source CLI with scripted provider", () => {
	it("runs a forkable child and report flow in print JSON mode with ordinary session files", async () => {
		const temp = createCliTemp("print");
		temps.push(temp);
		const { stdout, stderr, closed } = spawnCli(temp, ["--mode", "json", "start"], { input: "" });
		const exitCode = await Promise.race([
			closed,
			new Promise<never>((_, reject) =>
				setTimeout(() => reject(new Error(`CLI did not exit. stderr:\n${stderr()}`)), 20000),
			),
		]);
		expect(exitCode, stderr()).toBe(0);
		const output = parseJsonLines(stdout());
		const header = output.find((line) => line.type === "session") as { id: string } | undefined;
		expect(header?.id).toBeTruthy();
		const agentUpdate = output.find(
			(line) => line.type === "agent_update" && (line.agent as { name?: string } | undefined)?.name === "scout",
		);
		expect(agentUpdate).toBeDefined();
		const childEvents = output.filter(
			(line) => line.type === "agent_event" && (line.agent as { name?: string } | undefined)?.name === "scout",
		);
		expect(childEvents.some((line) => (line.event as { type?: string }).type === "message_end")).toBe(true);
		const reportEvent = output.find(
			(line) =>
				line.type === "agent_message" &&
				line.kind === "report" &&
				(line.from as { name?: string } | undefined)?.name === "scout",
		);
		expect(reportEvent).toBeDefined();
		const messages = output
			.filter((line) => line.type === "message_end")
			.map((line) => line.message as Record<string, unknown>);
		expect(
			messages.some(
				(message) => message.role === "agent" && (message.from as { name?: string } | undefined)?.name === "scout",
			),
		).toBe(true);
		const lastAssistant = messages.filter((message) => message.role === "assistant").at(-1);
		expect(JSON.stringify(lastAssistant?.content)).toContain("child report received");

		const files = findSessionFiles(temp.agentDir);
		expect(files.length).toBeGreaterThanOrEqual(2);
		const records = files.map((file) => ({
			file,
			entries: readFileSync(file, "utf8")
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line) as Record<string, unknown>),
		}));
		const root = records.find(({ entries }) => (entries[0] as { id?: string } | undefined)?.id === header!.id);
		expect(root).toBeDefined();
		const child = records.find(
			({ entries }) => (entries[0] as { parentSession?: string } | undefined)?.parentSession === root!.file,
		);
		expect(child).toBeDefined();
		const childMessages = child!.entries
			.filter((entry) => entry.type === "message")
			.map((entry) => (entry as { message: Record<string, unknown> }).message);
		expect(
			childMessages.some(
				(message) =>
					message.role === "assistant" && JSON.stringify(message.content ?? "").includes('"name":"spawn_agent"'),
			),
		).toBe(false);
		expect(childMessages.some((message) => message.role === "assistant")).toBe(true);
	}, 60_000);

	it("supports agent RPC commands and wrapped child events over a real CLI process", async () => {
		const temp = createCliTemp("rpc");
		temps.push(temp);
		const rpc = new RpcHarness(temp);
		const initial = await rpc.command({ type: "get_agents" }, "a1");
		expect(initial).toMatchObject({ type: "response", command: "get_agents", success: true });
		const initialAgents = (initial.data as { agents: Array<{ name: string }> }).agents;
		expect(initialAgents.map((agent) => agent.name)).toEqual(["main"]);

		const prompt = await rpc.command({ type: "prompt", message: "spawn" }, "a2");
		expect(prompt).toMatchObject({ success: true, data: { disposition: "started" } });
		await rpc.waitFor(
			(record) =>
				record.type === "agent_update" && (record.agent as { name?: string } | undefined)?.name === "worker",
		);
		await rpc.waitFor((record) => record.type === "agent_settled");

		const listed = await rpc.command({ type: "get_agents" }, "a3");
		expect(
			(listed.data as { agents: Array<{ name: string; parentName?: string; status: string }> }).agents.map(
				(agent) => `${agent.name}:${agent.parentName ?? ""}:${agent.status}`,
			),
		).toEqual(["main::idle", "worker:main:idle"]);

		const sent = await rpc.command({ type: "send_agent_message", agent: "worker", message: "hello" }, "a4");
		expect(sent).toMatchObject({ success: true, data: { to: { name: "worker" }, disposition: "started" } });
		await rpc.waitFor(
			(record) =>
				record.type === "agent_event" &&
				(record.agent as { name?: string } | undefined)?.name === "worker" &&
				(record.event as { type?: string } | undefined)?.type === "message_end" &&
				(record.event as { message?: { role?: string } } | undefined)?.message?.role === "assistant",
		);

		const transcript = await rpc.command({ type: "get_agent_transcript", name: "worker" }, "a5");
		expect(transcript).toMatchObject({ success: true });
		const transcriptMessages = (transcript.data as { messages: Array<{ role: string; content?: unknown }> }).messages;
		expect(
			transcriptMessages.some(
				(message) => message.role === "assistant" && JSON.stringify(message.content).includes("worker reply"),
			),
		).toBe(true);

		const stopped = await rpc.command({ type: "stop_agent", name: "worker" }, "a6");
		expect(stopped).toMatchObject({ success: true, data: { stopped: ["worker"] } });
		const after = await rpc.command({ type: "get_agents" }, "a7");
		expect((after.data as { agents: Array<{ name: string }> }).agents.map((agent) => agent.name)).toEqual(["main"]);
		const exited = await rpc.close();
		expect(exited).toBe(0);
	}, 60_000);
});
