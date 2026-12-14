/**
 * Shared validation/formatting for the background job control tools.
 */

const MAX_TIMEOUT_MS = 2_147_483_647;

export function parseJobTimeoutMs(timeoutSeconds: number | undefined): number | undefined {
	// Optional fields are sometimes filled with 0 by strict-schema models; treat it as "no timeout".
	if (timeoutSeconds === undefined || timeoutSeconds === 0) return undefined;
	if (!Number.isFinite(timeoutSeconds) || timeoutSeconds < 0) {
		throw new Error("Invalid timeout_seconds: must be a finite positive number, or 0 for no timeout");
	}
	const timeoutMs = timeoutSeconds * 1000;
	if (timeoutMs > MAX_TIMEOUT_MS) {
		throw new Error(`Invalid timeout_seconds: maximum is ${MAX_TIMEOUT_MS / 1000} seconds`);
	}
	return timeoutMs;
}

export function formatJobStatus(id: string, toolName: string, status: string, isError: boolean): string {
	const outcome = status === "cancelled" ? "was cancelled" : isError ? "failed" : "completed";
	return `Job ${id} (${toolName}) ${outcome}.`;
}

export function formatJobLogs(
	files: { directory: string; stdoutPath: string; stderrPath: string; inputPath: string } | undefined,
): string {
	if (!files) return "";
	return `\nLogs: ${files.directory}\n  stdout: ${files.stdoutPath}\n  stderr: ${files.stderrPath}\n  input: ${files.inputPath}`;
}
