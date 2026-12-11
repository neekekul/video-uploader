import { randomUUID } from "node:crypto";
import { rm, stat } from "node:fs/promises";
import path from "node:path";
import { extractArchive } from "../archive/extract.js";
import { parseArchiveName } from "../archive/formats.js";
import { type ArchiveContents, inspectArchive } from "../archive/inspect.js";
import type { Config } from "../config.js";
import { buildDescription } from "../description.js";
import { errorMessage, ValidationError } from "../errors.js";
import type { Logger } from "../logger.js";
import { loadMetadata } from "../metadata/load.js";
import type { DropPaths } from "../paths.js";
import type { Platform, UploadJob } from "../platforms/types.js";
import {
	createProgressLogger,
	formatBytes,
	formatDuration,
} from "../progress.js";
import type { LockOptions } from "./lock.js";
import { dropRelative, moveArchive } from "./move.js";
import {
	createReadinessCheck,
	PlatformNotReadyError,
	type ReadinessCheck,
} from "./readiness.js";
import {
	type AttemptRecord,
	type ResultLog,
	readLog,
	writeLog,
} from "./result-log.js";

export interface JobContext {
	config: Config;
	paths: DropPaths;
	platforms: Map<string, Platform>;
	logger: Logger;
	/** Overrides the drop-folder lock timings (used by tests). */
	lockOptions?: LockOptions;
	/** Shared across one run so each platform's preflight runs once. */
	checkReady?: ReadinessCheck;
}

export type ArchiveOutcome = "done" | "retrying" | "waiting" | "failed";

/**
 * Runs one archive that has already been claimed into processing/:
 * extract → inspect → validate → upload to each platform → write log → move to
 * done/, back to inbox/ (retry next run) or failed/. The extracted files are
 * always removed.
 */
export async function processArchive(
	archivePath: string,
	ctx: JobContext,
): Promise<ArchiveOutcome> {
	const { config, paths, logger } = ctx;
	const fileName = path.basename(archivePath);
	const parsed = parseArchiveName(fileName);
	if (!parsed) throw new Error(`Not a supported archive: ${fileName}`);

	const log = await readLog(archivePath, fileName);
	if (log.status === "done" || log.status === "failed") {
		// The archive was dropped back in by hand after finishing: start a fresh round of attempts.
		log.attemptsInRound = 0;
	}
	log.attemptsInRound += 1;
	log.status = "processing";
	const attempt: AttemptRecord = {
		attempt: log.attempts.length + 1,
		startedAt: new Date().toISOString(),
		warnings: [],
		platforms: {},
	};
	log.attempts.push(attempt);
	await writeLog(archivePath, log);
	logger.info(
		`Processing ${fileName} (attempt ${log.attemptsInRound} of ${config.maxAttempts})`,
	);

	const workDir = path.join(paths.work, randomUUID());
	const rel = (file: string) => dropRelative(config.dropDir, file);
	let failure: unknown;
	try {
		logger.info(`Extracting ${fileName} into ${rel(workDir)}/`);
		const extractStart = Date.now();
		let logExtract: ((bytesDone: number) => void) | undefined;
		await extractArchive(archivePath, parsed.format, workDir, (done, total) => {
			logExtract ??= createProgressLogger({
				label: `Extracting ${fileName}`,
				totalBytes: total,
				logger,
				stepPercent: 10,
			});
			logExtract(done);
		});
		logger.info(
			`Extracted ${fileName} in ${formatDuration(Date.now() - extractStart)}`,
		);

		const contents = await inspectArchive(workDir);
		attempt.warnings.push(...contents.warnings);
		logger.info(await describeContents(contents));
		for (const warning of contents.warnings) {
			logger.warn(`${fileName}: ${warning}`);
		}

		const metadata = await loadMetadata(contents.metadataFile);
		const job: UploadJob = {
			archiveName: fileName,
			title: metadata.title ?? parsed.baseName.trim(),
			description: await buildDescription({
				configDir: config.configDir,
				descriptionFile: contents.descriptionFile,
				includeHeader: metadata.description?.includeHeader,
				includeFooter: metadata.description?.includeFooter,
			}),
			tags: metadata.tags ?? [],
			video: contents.video,
			captions: contents.captions,
			metadata,
		};
		if (contents.thumbnail) job.thumbnail = contents.thumbnail;
		attempt.title = job.title;

		const targets = resolvePlatforms(
			metadata.platforms ?? config.defaultPlatforms,
			ctx.platforms,
		);
		const problems = (
			await Promise.all(
				targets.map(async (p) =>
					(await p.validate(job)).map((msg) => `${p.name}: ${msg}`),
				),
			)
		).flat();
		if (problems.length > 0) throw new ValidationError(problems);

		const checkReady = ctx.checkReady ?? createReadinessCheck(logger);
		for (const target of targets) {
			if (!log.uploaded[target.name]) await checkReady(target);
		}

		await uploadToPlatforms(job, targets, log, attempt, archivePath, logger);
	} catch (error) {
		failure = error;
	} finally {
		await rm(workDir, { recursive: true, force: true }).then(
			() => logger.info(`Removed extracted files in ${rel(workDir)}/`),
			(error: unknown) => {
				logger.warn(`Could not remove ${workDir}: ${errorMessage(error)}`);
			},
		);
	}

	attempt.finishedAt = new Date().toISOString();
	let outcome: ArchiveOutcome;
	let destDir: string;
	if (failure === undefined) {
		attempt.outcome = "success";
		outcome = "done";
		destDir = paths.done;
	} else if (failure instanceof PlatformNotReadyError) {
		attempt.outcome = "deferred";
		attempt.error = failure.message;
		log.attemptsInRound -= 1;
		outcome = "waiting";
		destDir = paths.inbox;
		logger.warn(`${fileName}: ${failure.message}; it will wait in the inbox`);
	} else {
		attempt.outcome = "failure";
		attempt.error = errorMessage(failure);
		const permanent = failure instanceof ValidationError;
		outcome =
			permanent || log.attemptsInRound >= config.maxAttempts
				? "failed"
				: "retrying";
		destDir = outcome === "failed" ? paths.failed : paths.inbox;
		logger.error(`${fileName}: ${attempt.error}`);
	}
	log.status = outcome;
	await writeLog(archivePath, log);
	const dest = await moveArchive(archivePath, destDir);
	logger.info(`Moved ${rel(archivePath)} → ${rel(dest)} (${outcome})`);
	return outcome;
}

/** One line listing what the archive contains, e.g. for the logs. */
async function describeContents(contents: ArchiveContents): Promise<string> {
	// Only for the log line, so a failed stat must not fail the archive.
	const bytes = await stat(contents.video).then(
		(s) => s.size,
		() => undefined,
	);
	const size = bytes === undefined ? "size unknown" : formatBytes(bytes);
	const extras = [
		contents.metadataFile && path.basename(contents.metadataFile),
		contents.descriptionFile && "description.txt",
		contents.thumbnail && path.basename(contents.thumbnail),
		...contents.captions.map((c) => path.basename(c.path)),
	].filter(Boolean);
	const found = `Found ${path.basename(contents.video)} (${size})`;
	return extras.length > 0 ? `${found} with ${extras.join(", ")}` : found;
}

function resolvePlatforms(
	names: string[],
	available: Map<string, Platform>,
): Platform[] {
	const unknown = names.filter((n) => !available.has(n));
	if (unknown.length > 0) {
		throw new ValidationError([
			`Unknown platform(s): ${unknown.join(", ")}. Available: ${[...available.keys()].join(", ")}`,
		]);
	}
	return [...new Set(names)].map((n) => available.get(n) as Platform);
}

async function uploadToPlatforms(
	job: UploadJob,
	targets: Platform[],
	log: ResultLog,
	attempt: AttemptRecord,
	archivePath: string,
	logger: Logger,
): Promise<void> {
	const failures: string[] = [];
	for (const platform of targets) {
		const previous = log.uploaded[platform.name];
		if (previous) {
			const reason = `already uploaded in attempt ${previous.attempt} (id ${previous.id})`;
			attempt.platforms[platform.name] = { status: "skipped", reason };
			logger.info(`Skipping ${platform.name}: ${reason}`);
			continue;
		}
		try {
			const result = await platform.upload(job, logger);
			const uploadedAt = new Date().toISOString();
			log.uploaded[platform.name] = {
				id: result.id,
				...(result.url === undefined ? {} : { url: result.url }),
				attempt: attempt.attempt,
				uploadedAt,
			};
			attempt.platforms[platform.name] = {
				status: "success",
				id: result.id,
				...(result.url === undefined ? {} : { url: result.url }),
			};
			attempt.warnings.push(
				...(result.warnings ?? []).map((w) => `${platform.name}: ${w}`),
			);
			// Persist right away so a crash after this point can't cause a duplicate upload.
			await writeLog(archivePath, log);
		} catch (error) {
			const message = errorMessage(error);
			attempt.platforms[platform.name] = { status: "failure", error: message };
			failures.push(`${platform.name}: ${message}`);
		}
	}
	if (failures.length > 0) {
		throw new Error(`Upload failed for ${failures.join("; ")}`);
	}
}
