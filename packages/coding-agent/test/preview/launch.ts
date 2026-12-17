// Watch only the selected entry point's imports so component previews never load the agent.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export function previewCommand(args: string[]) {
	const full = args[0] === "full";
	const entry = new URL(full ? "./full.ts" : "./main.ts", import.meta.url);
	const resolver = new URL("../../src/experimental/source-resolver.ts", import.meta.url);
	// Keep terminal capabilities, but don't forward provider keys or Pi configuration overrides.
	const env: NodeJS.ProcessEnv = {};
	for (const key of [
		"PATH",
		"HOME",
		"USERPROFILE",
		"SystemRoot",
		"TMPDIR",
		"TEMP",
		"TMP",
		"LANG",
		"TERM",
		"TERM_PROGRAM",
		"COLORTERM",
		"TMUX",
		"ZELLIJ",
		"NO_COLOR",
		"FORCE_COLOR",
	]) {
		env[key] = process.env[key];
	}
	return {
		args: ["--import", resolver.href, fileURLToPath(entry), ...(full ? args.slice(1) : args)],
		env: full ? env : process.env,
	};
}

if (import.meta.main) {
	const { args, env } = previewCommand(process.argv.slice(2));
	const result = spawnSync(process.execPath, ["--watch", ...args], { stdio: "inherit", env });
	if (result.error) throw result.error;
	process.exitCode = result.status ?? 1;
}
