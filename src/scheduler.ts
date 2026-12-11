import { Cron } from "croner";
import { errorMessage } from "./errors.js";
import type { JobContext } from "./job/process-archive.js";
import { type RunSummary, runOnce } from "./job/run.js";

/**
 * Runs the inbox on the configured cron schedule. A run that is due while the
 * previous one is still uploading is skipped rather than overlapped, with one
 * warning per skipped slot.
 *
 * Overlap is tracked here instead of with croner's `protect` option. When the
 * blocking run was started by `trigger()` (RUN_ON_START), croner keeps
 * re-checking the missed slot every 30 seconds and calls `protect` each time,
 * then runs the missed slot as soon as the long run ends.
 */
export function startScheduler(
	ctx: JobContext,
	run: (ctx: JobContext) => Promise<RunSummary> = runOnce,
): Cron {
	const { logger, config } = ctx;
	let running = false;
	const job = new Cron(
		config.schedule,
		{ catch: (error) => logger.error(`Run failed: ${errorMessage(error)}`) },
		async () => {
			if (running) {
				logger.warn("Previous run still in progress; skipping this one");
				return;
			}
			running = true;
			try {
				logger.info("Run started");
				const summary = await run(ctx);
				logger.info(
					`Run finished: ${summary.results.length} processed, ${summary.skipped.length} skipped`,
				);
			} finally {
				running = false;
			}
		},
	);
	if (config.runOnStart) job.trigger();
	logger.info(
		`Scheduled with "${config.schedule}"; next run ${job.nextRun()?.toISOString() ?? "never"}`,
	);
	return job;
}
