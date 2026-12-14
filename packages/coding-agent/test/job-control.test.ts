import { describe, expect, it } from "vitest";
import { parseJobTimeoutMs } from "../src/core/tools/job-control.ts";

describe("job control timeouts", () => {
	it("treats zero as no timeout and positive values as seconds", () => {
		expect(parseJobTimeoutMs(undefined)).toBeUndefined();
		expect(parseJobTimeoutMs(0)).toBeUndefined();
		expect(parseJobTimeoutMs(-0)).toBeUndefined();
		expect(parseJobTimeoutMs(0.02)).toBe(20);
		expect(parseJobTimeoutMs(30)).toBe(30_000);
	});

	it("rejects negative, non-finite, and overflowing timeouts", () => {
		for (const value of [-0.01, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
			expect(() => parseJobTimeoutMs(value)).toThrow(/Invalid timeout_seconds/);
		}
		expect(() => parseJobTimeoutMs(2_147_483.648)).toThrow(/Invalid timeout_seconds: maximum/);
	});
});
