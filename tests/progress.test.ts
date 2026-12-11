import { describe, expect, it } from "vitest";
import {
	createProgressLogger,
	formatBytes,
	formatDuration,
	formatRemaining,
} from "../src/progress.js";
import { recordingLogger } from "./helpers.js";

const GB = 1024 ** 3;

function progress(totalBytes: number, stepPercent?: number) {
	const logger = recordingLogger();
	const clock = { time: 0 };
	const log = createProgressLogger({
		label: "[youtube] Upload progress",
		totalBytes,
		logger,
		now: () => clock.time,
		...(stepPercent === undefined ? {} : { stepPercent }),
	});
	return { log, lines: logger.lines, clock };
}

describe("createProgressLogger", () => {
	it("logs every 5% with rate and time left, then once at 100%", () => {
		const { log, lines, clock } = progress(20 * GB);

		clock.time = 100_000;
		log(0.5 * GB); // 2.5%: below the first step
		expect(lines).toEqual([]);

		clock.time = 200_000;
		log(1 * GB); // 5%
		clock.time = 210_000;
		log(1.1 * GB); // 5.5%: same step, skipped
		clock.time = 400_000;
		log(2 * GB); // 10%
		log(20 * GB);
		log(20 * GB); // no second 100% line

		expect(lines).toEqual([
			"[youtube] Upload progress: 1.0 GB of 20.0 GB (5%), 5.1 MB/s, about 1h 03m left",
			"[youtube] Upload progress: 2.0 GB of 20.0 GB (10%), 5.1 MB/s, about 1h 00m left",
			"[youtube] Upload progress: 20.0 GB of 20.0 GB (100%)",
		]);
	});

	it("skips steps a big jump passes over", () => {
		const { log, lines, clock } = progress(100 * GB);
		clock.time = 1000;
		log(12 * GB); // 12%: one line, next step is 15%
		clock.time = 2000;
		log(14 * GB);
		clock.time = 3000;
		log(15 * GB);
		expect(lines.map((l) => l.match(/\((\d+)%\)/)?.[1])).toEqual(["12", "15"]);
	});

	it("uses a custom step", () => {
		const { log, lines, clock } = progress(100 * GB, 10);
		clock.time = 1000;
		log(5 * GB);
		log(10 * GB);
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("(10%)");
	});

	it("logs at least every 5 minutes on a slow upload", () => {
		const { log, lines, clock } = progress(100 * GB);
		clock.time = 60_000;
		log(0.1 * GB);
		expect(lines).toHaveLength(0);
		clock.time = 5 * 60_000;
		log(0.2 * GB);
		expect(lines).toHaveLength(1);
		clock.time = 6 * 60_000;
		log(0.3 * GB);
		expect(lines).toHaveLength(1);
	});
});

describe("formatting", () => {
	it("formats sizes in B, KB, MB and GB", () => {
		expect(formatBytes(14)).toBe("14 B");
		expect(formatBytes(2048)).toBe("2.0 KB");
		expect(formatBytes(512 * 1024 ** 2)).toBe("512.0 MB");
		expect(formatBytes(23 * GB)).toBe("23.0 GB");
	});

	it("formats time left", () => {
		expect(formatRemaining(30)).toBe("under a minute left");
		expect(formatRemaining(12 * 60)).toBe("about 12m left");
		expect(formatRemaining(2 * 3600 + 60)).toBe("about 2h 01m left");
	});

	it("formats durations", () => {
		expect(formatDuration(10_000)).toBe("10s");
		expect(formatDuration(4 * 60_000)).toBe("4m");
		expect(formatDuration(65 * 60_000)).toBe("1h 05m");
	});
});
