/**
 * Source loader for CLI subprocess E2E tests. Registers the workspace tsconfig aliases
 * and transpiles TypeScript sources with esbuild, so tests run against src without a build
 * or Node's compiled-in TypeScript support.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, extname, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { transformSync } from "esbuild";

const repositoryRoot = fileURLToPath(new URL("../../../../", import.meta.url));
const tsconfig = JSON.parse(readFileSync(resolve(repositoryRoot, "tsconfig.json"), "utf8"));
const paths = tsconfig.compilerOptions?.paths ?? {};

function matchAlias(pattern, specifier) {
	const wildcard = pattern.indexOf("*");
	if (wildcard === -1) return specifier === pattern ? "" : undefined;
	const prefix = pattern.slice(0, wildcard);
	const suffix = pattern.slice(wildcard + 1);
	if (!specifier.startsWith(prefix) || !specifier.endsWith(suffix)) return undefined;
	return specifier.slice(prefix.length, specifier.length - suffix.length);
}

function resolveSourcePath(input) {
	const basePath = resolve(repositoryRoot, input);
	const rootPrefix = repositoryRoot.endsWith(sep) ? repositoryRoot : `${repositoryRoot}${sep}`;
	if (!basePath.startsWith(rootPrefix)) return undefined;
	const extension = extname(basePath);
	const sourceExtension =
		extension === ".js" ? ".ts" : extension === ".mjs" ? ".mts" : extension === ".cjs" ? ".cts" : undefined;
	const candidates = sourceExtension
		? [basePath, `${basePath.slice(0, -extension.length)}${sourceExtension}`]
		: extension === ".ts" || extension === ".mts" || extension === ".cts" || extension === ".json"
			? [basePath]
			: [basePath, `${basePath}.ts`, resolve(basePath, "index.ts")];
	for (const candidate of candidates) {
		if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
	}
	return undefined;
}

const aliases = Object.entries(paths)
	.filter(([pattern]) => pattern.startsWith("@earendil-works/") || pattern.startsWith("@mariozechner/"))
	.map(([pattern, replacements]) => ({
		pattern,
		replacements,
	}))
	.sort((left, right) => right.pattern.length - left.pattern.length);

registerHooks({
	resolve(specifier, context, nextResolve) {
		for (const alias of aliases) {
			const wildcard = matchAlias(alias.pattern, specifier);
			if (wildcard === undefined) continue;
			for (const replacement of alias.replacements) {
				const resolved = resolveSourcePath(replacement.replace("*", wildcard));
				if (resolved) return { url: pathToFileURL(resolved).href, shortCircuit: true };
			}
			throw new Error(`Source loader could not resolve ${specifier} through tsconfig path ${alias.pattern}`);
		}
		if (context.parentURL?.startsWith("file:") && specifier.startsWith(".")) {
			const parentPath = fileURLToPath(context.parentURL);
			if (specifier.endsWith(".js")) {
				const candidate = resolve(dirname(parentPath), `${specifier.slice(0, -3)}.ts`);
				if (existsSync(candidate)) return { url: pathToFileURL(candidate).href, shortCircuit: true };
			}
		}
		return nextResolve(specifier, context);
	},
	load(url, context, nextLoad) {
		if (!url.startsWith("file:")) return nextLoad(url, context);
		const filename = fileURLToPath(url);
		if (!/\.(ts|mts|cts)$/.test(filename)) return nextLoad(url, context);
		const source = readFileSync(filename, "utf8");
		const transformed = transformSync(source, {
			loader: filename.endsWith(".mts") ? "ts" : filename.endsWith(".cts") ? "ts" : "ts",
			format: "esm",
			target: "node22",
			sourcefile: filename,
		});
		return { format: "module", source: transformed.code, shortCircuit: true };
	},
});
