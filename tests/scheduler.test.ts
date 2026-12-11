import { afterEach, describe, expect, it, vi } from "vitest";
import type { RunSummary } from "../src/job/run.js";
import { startScheduler } from "../src/scheduler.js";
import { makeContext, recordingLogger } from "./helpers.js";

const MINUTE = 60_000;
const emptySummary: RunSummary = { ran: true, results: [], skipped: [] };

afterEach(() => {
	vi.useRealTimers();
});

describe("startScheduler", () => {
	it("logs one skip when a start-up run is still going at the next scheduled time", async () => {
		vi.useFakeTimers();
		// 4m30s before the 06:00 slot of "0 */2 * * *", like a container restart.
		vi.setSystemTime(new Date("2026-12-11T05:55:30Z"));
		const logger = recordingLogger();
		const { lines } = logger;
		const ctx = { ...(await makeContext([])), logger };
		ctx.config.runOnStart = true;

		let finish: (() => void) | undefined;
		let runs = 0;
		const job = startScheduler(ctx, async () => {
			runs++;
			if (runs === 1) await new Promise<void>((r) => (finish = r));
			return emptySummary;
		});
		try {
			// The start-up run keeps going well past the 06:00 slot.
			await vi.advanceTimersByTimeAsync(30 * MINUTE);
			const skips = lines.filter((l) => l.includes("still in progress"));
			expect(skips).toEqual([
				"Previous run still in progress; skipping this one",
			]);

			finish?.();
			await vi.advanceTimersByTimeAsync(MINUTE);
			// The skipped slot is not caught up straight after the long run.
			expect(runs).toBe(1);

			// 08:00 runs as normal.
			await vi.advanceTimersByTimeAsync(2 * 60 * MINUTE);
			expect(runs).toBe(2);
		} finally {
			job.stop();
		}
	});
});
