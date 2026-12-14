import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { cleanAbandonedJobFiles } from "../src/utils/job-files.ts";

it("reclaims only stale job directories with a dead owner", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-job-cleanup-"));
	try {
		const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
		const dead = 2147483647;
		function job(id: number, pid?: number): string {
			const path = join(root, `pi-job-jtest-${id}`);
			mkdirSync(path, { mode: 0o700 });
			if (pid) writeFileSync(join(path, `.pi-owner-${pid}`), "");
			writeFileSync(join(path, "input.json"), "{}");
			utimesSync(path, old, old);
			return path;
		}
		const stale = job(1, dead);
		const live = job(2, process.pid);
		const unknown = job(3);
		const recent = job(4, dead);
		utimesSync(recent, new Date(), new Date());
		const target = join(root, "unrelated");
		mkdirSync(target);
		symlinkSync(target, join(root, "pi-job-jtest-5"), "junction");
		await cleanAbandonedJobFiles(root);
		expect(existsSync(stale)).toBe(false);
		for (const path of [live, unknown, recent, target]) expect(existsSync(path)).toBe(true);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
