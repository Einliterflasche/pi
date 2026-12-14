/**
 * Filesystem-backed log files for background jobs. Each job gets a fresh, private temp
 * directory with stdout.log, stderr.log, and input.json. Directories are never reused.
 */

import { createWriteStream, rmSync, type WriteStream } from "node:fs";
import { lstat, mkdir, open, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	ToolJobFileHandle,
	ToolJobFileStore,
	ToolJobFileStoreInput,
	ToolJobFiles,
	ToolJobStream,
} from "@earendil-works/pi-agent-core";

const FILE_MODE = 0o600;
const DIR_MODE = 0o700;
const ownedDirectories = new Set<string>();
let cleanupStarted = false;

/** Reclaim only old private job directories whose owner is known to have exited. */
export async function cleanAbandonedJobFiles(root: string): Promise<void> {
	const cutoff = Date.now() - 24 * 60 * 60 * 1000;
	for (const name of await readdir(root)) {
		if (!/^pi-job-j[a-z0-9]+-\d+(?:-\d+)?$/.test(name)) continue;
		const directory = join(root, name);
		try {
			const stat = await lstat(directory);
			if (!stat.isDirectory() || stat.mtimeMs >= cutoff) continue;
			if (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0)) continue;
			const files = await readdir(directory);
			const owner = files.find((file) => /^\.pi-owner-[1-9]\d*$/.test(file));
			if (!owner || files.some((file) => ![owner, "input.json", "stdout.log", "stderr.log"].includes(file)))
				continue;
			try {
				process.kill(Number(owner.slice(".pi-owner-".length)), 0);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ESRCH")
					await rm(directory, { recursive: true, force: true });
			}
		} catch {
			// Another session can remove the directory during the scan.
		}
	}
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

class FileStream {
	private readonly stream: WriteStream;
	private readonly closed: Promise<void>;
	private error: string | undefined;

	constructor(path: string) {
		this.stream = createWriteStream(path, { mode: FILE_MODE, flags: "a" });
		this.stream.on("error", (cause) => {
			this.error ??= errorText(cause);
		});
		this.closed = new Promise((resolve) => this.stream.once("close", resolve));
	}

	write(data: Uint8Array): void {
		if (this.error === undefined && this.stream.writable) {
			this.stream.write(data);
		}
	}

	async close(): Promise<string | undefined> {
		if (!this.stream.destroyed) this.stream.end();
		await this.closed;
		return this.error;
	}

	destroy(): void {
		this.stream.destroy();
	}
}

class LocalJobFileHandle implements ToolJobFileHandle {
	readonly id: string;
	readonly files: ToolJobFiles;
	private readonly directory: string;
	private readonly stdout: FileStream;
	private readonly stderr: FileStream;
	private closed = false;

	constructor(id: string, directory: string, stdout: FileStream, stderr: FileStream) {
		this.id = id;
		this.directory = directory;
		this.files = {
			directory,
			inputPath: join(directory, "input.json"),
			stdoutPath: join(directory, "stdout.log"),
			stderrPath: join(directory, "stderr.log"),
		};
		this.stdout = stdout;
		this.stderr = stderr;
	}

	write(stream: ToolJobStream, data: Uint8Array): void {
		if (stream === "stdout") this.stdout.write(data);
		else this.stderr.write(data);
	}

	async close(): Promise<string | undefined> {
		if (this.closed) return undefined;
		this.closed = true;
		const [stdoutError, stderrError] = await Promise.all([this.stdout.close(), this.stderr.close()]);
		return stdoutError ?? stderrError;
	}

	async discard(): Promise<void> {
		this.closed = true;
		this.stdout.destroy();
		this.stderr.destroy();
		await rm(this.directory, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
		ownedDirectories.delete(this.directory);
	}
}

/** Create a per-session job file store. */
export function createLocalJobFileStore(): ToolJobFileStore {
	if (!cleanupStarted) {
		cleanupStarted = true;
		void cleanAbandonedJobFiles(tmpdir()).catch(() => {});
		// Explicit process.exit() does not wait for asynchronous disposal.
		process.once("exit", () => {
			for (const directory of ownedDirectories) {
				try {
					rmSync(directory, { recursive: true, force: true });
				} catch {
					// A later startup can retry after the process has exited.
				}
			}
		});
	}

	async function createJobFiles(input: ToolJobFileStoreInput): Promise<ToolJobFileHandle> {
		let id: string | undefined;
		let directory: string | undefined;
		let attempt = 0;
		while (true) {
			const candidate = attempt === 0 ? input.suggestedId : `${input.suggestedId}-${attempt + 1}`;
			attempt++;
			const candidateDirectory = join(tmpdir(), `pi-job-${candidate}`);
			try {
				await mkdir(candidateDirectory, { mode: DIR_MODE });
				id = candidate;
				directory = candidateDirectory;
				break;
			} catch (error) {
				if (error && typeof error === "object" && "code" in error && error.code === "EEXIST") continue;
				throw error;
			}
		}

		ownedDirectories.add(directory);
		try {
			await writeFile(join(directory, `.pi-owner-${process.pid}`), "", { mode: FILE_MODE, flag: "wx" });
			await writeFile(
				join(directory, "input.json"),
				`${JSON.stringify({ id, toolCallId: input.toolCallId, toolName: input.toolName, args: input.args, blocking: input.blocking }, null, 2)}\n`,
				{
					mode: FILE_MODE,
					flag: "wx",
				},
			);
			for (const name of ["stdout.log", "stderr.log"]) {
				const file = await open(join(directory, name), "wx", FILE_MODE);
				await file.close();
			}
			const stdout = new FileStream(join(directory, "stdout.log"));
			const stderr = new FileStream(join(directory, "stderr.log"));
			return new LocalJobFileHandle(id, directory, stdout, stderr);
		} catch (error) {
			await rm(directory, { recursive: true, force: true }).catch(() => {});
			ownedDirectories.delete(directory);
			throw error;
		}
	}

	return { createJobFiles };
}
