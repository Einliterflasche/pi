/**
 * Reserved tool-call controls: the literal `blocking` parameter is added to model-facing
 * tool declarations and parsed out before a tool sees its arguments.
 */

import { toToolDeclaration } from "@earendil-works/pi-ai";
import type { AgentTool, ToolCallBlocking } from "./types.ts";

export const AWAIT_JOB_TOOL_NAME = "await_job";
export const ABORT_JOB_TOOL_NAME = "abort_job";
export const BLOCKING_PARAMETER = "blocking";

const BLOCKING_DESCRIPTION =
	"Whether to wait for this tool call to finish. Omit (or null) to wait, but move the call to a background job if it takes longer than the configured delay. true waits indefinitely. false returns a job handle immediately.";

export interface ParsedToolControl {
	/** Arguments without the reserved `blocking` property. */
	args: unknown;
	blocking: ToolCallBlocking;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
	return Object.hasOwn(record, key);
}

/** Remove the reserved control property from arguments object, returning the same object when absent. */
export function stripBlockingParameter(args: unknown): unknown {
	if (!isRecord(args) || !hasOwn(args, BLOCKING_PARAMETER)) return args;
	const { [BLOCKING_PARAMETER]: _blocking, ...rest } = args;
	return rest;
}

/**
 * Parse the reserved control parameter from raw model arguments and strip it.
 * Missing and explicit null both mean unspecified. This is a wire trust boundary:
 * model arguments can be arbitrary JSON.
 */
export function parseToolControl(rawArgs: unknown): ParsedToolControl {
	if (!isRecord(rawArgs) || !hasOwn(rawArgs, BLOCKING_PARAMETER)) {
		return { args: rawArgs, blocking: null };
	}
	const value = rawArgs[BLOCKING_PARAMETER];
	let blocking: ToolCallBlocking;
	if (value === null) blocking = null;
	else if (value === true || value === false) blocking = value;
	else {
		throw new Error(`Invalid "${BLOCKING_PARAMETER}" parameter: expected true, false, or null`);
	}
	return { args: stripBlockingParameter(rawArgs), blocking };
}

/** Whether both background control tools are declared in this tool set. */
export function hasJobControlTools(tools: readonly AgentTool<any>[]): boolean {
	let hasAwait = false;
	let hasAbort = false;
	for (const tool of tools) {
		if (tool.name === AWAIT_JOB_TOOL_NAME) hasAwait = true;
		else if (tool.name === ABORT_JOB_TOOL_NAME) hasAbort = true;
	}
	return hasAwait && hasAbort;
}

/** Model declarations for tools, with the reserved control parameter added when jobs are enabled. */
export function declareToolsForModel(
	tools: readonly AgentTool<any>[],
	jobsEnabled: boolean,
): ReturnType<typeof toToolDeclaration>[] {
	const hasControls = jobsEnabled && hasJobControlTools(tools);
	return tools.map((tool) => {
		const declaration = toToolDeclaration(tool);
		const parameters = declaration.parameters as Record<string, unknown>;
		const properties = parameters.properties;
		if (isRecord(properties) && hasOwn(properties, BLOCKING_PARAMETER)) {
			throw new Error(`Tool "${tool.name}" declares the reserved parameter "${BLOCKING_PARAMETER}"`);
		}
		if (!hasControls || tool.allowBackground === false) return declaration;
		if (properties !== undefined && !isRecord(properties)) {
			throw new Error(`Tool "${tool.name}" has an unsupported parameter schema for background jobs`);
		}
		if (parameters.type !== undefined && parameters.type !== "object") {
			throw new Error(`Tool "${tool.name}" has an unsupported parameter schema for background jobs`);
		}
		declaration.parameters = {
			...parameters,
			type: "object",
			properties: {
				...(properties ?? {}),
				[BLOCKING_PARAMETER]: {
					type: "boolean",
					description: BLOCKING_DESCRIPTION,
				},
			},
		} as typeof declaration.parameters;
		return declaration;
	});
}
