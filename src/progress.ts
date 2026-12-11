import type { Logger } from "./logger.js";

/** At least this often, so a slow transfer never looks frozen. */
const MAX_SILENCE_MS = 5 * 60 * 1000;

export interface ProgressOptions {
	/** Start of each line, e.g. `[youtube] Upload progress`. */
	label: string;
	totalBytes: number;
	logger: Logger;
	/** Log each time this many more percent are done. Defaults to 5. */
	stepPercent?: number;
	now?: () => number;
}

/**
 * Returns a callback for progress events (bytes done so far) that logs a line
 * at every `stepPercent`, or every 5 minutes if that comes first, plus one line
 * when everything is done.
 */
export function createProgressLogger({
	label,
	totalBytes,
	logger,
	stepPercent = 5,
	now = Date.now,
}: ProgressOptions): (bytesDone: number) => void {
	const start = now();
	let lastLogAt = start;
	let nextPercent = stepPercent;
	let finished = false;

	return (bytesDone) => {
		if (finished || totalBytes <= 0) return;
		const done = Math.min(bytesDone, totalBytes);
		const percent = (done / totalBytes) * 100;
		const time = now();
		const amounts = `${formatBytes(done)} of ${formatBytes(totalBytes)}`;

		if (done === totalBytes) {
			finished = true;
			logger.info(`${label}: ${amounts} (100%)`);
			return;
		}
		if (percent < nextPercent && time - lastLogAt < MAX_SILENCE_MS) return;

		lastLogAt = time;
		while (nextPercent <= percent) nextPercent += stepPercent;

		let message = `${label}: ${amounts} (${Math.floor(percent)}%)`;
		const seconds = (time - start) / 1000;
		if (seconds > 0 && done > 0) {
			const rate = done / seconds;
			message += `, ${formatBytes(rate)}/s, ${formatRemaining((totalBytes - done) / rate)}`;
		}
		logger.info(message);
	};
}

const KB = 1024;
const MB = 1024 * KB;
const GB = 1024 * MB;

/** Binary units, so sizes match what Windows Explorer shows. */
export function formatBytes(bytes: number): string {
	if (bytes >= GB) return `${(bytes / GB).toFixed(1)} GB`;
	if (bytes >= MB) return `${(bytes / MB).toFixed(1)} MB`;
	if (bytes >= KB) return `${(bytes / KB).toFixed(1)} KB`;
	return `${Math.round(bytes)} B`;
}

export function formatRemaining(seconds: number): string {
	if (seconds < 60) return "under a minute left";
	return `about ${formatMinutes(seconds)} left`;
}

/** How long something took, e.g. `12s`, `4m` or `1h 05m`. */
export function formatDuration(ms: number): string {
	const seconds = ms / 1000;
	if (seconds < 60) return `${Math.max(Math.round(seconds), 0)}s`;
	return formatMinutes(seconds);
}

function formatMinutes(seconds: number): string {
	const totalMinutes = Math.round(seconds / 60);
	const hours = Math.floor(totalMinutes / 60);
	const minutes = totalMinutes % 60;
	if (hours === 0) return `${minutes}m`;
	return `${hours}h ${String(minutes).padStart(2, "0")}m`;
}
