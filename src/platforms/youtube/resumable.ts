import { open, stat } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { errorMessage } from "../../errors.js";

const UPLOAD_URL = "https://www.googleapis.com/upload/youtube/v3/videos";

/** Bytes per request. The API requires a multiple of 256 KiB. */
export const DEFAULT_CHUNK_SIZE = 16 * 1024 * 1024;
/** Failures in a row, without YouTube receiving any new bytes, before giving up. */
export const DEFAULT_MAX_RETRIES = 10;
const MAX_BACKOFF_MS = 60_000;
const SMALL_REQUEST_TIMEOUT_MS = 60_000;
// 16 MiB in 5 minutes is about 56 KB/s; a connection slower than that for a
// whole chunk is treated as stalled and the chunk is resumed.
const CHUNK_TIMEOUT_MS = 5 * 60_000;

export interface UploadRequest {
	url: string;
	method: "POST" | "PUT";
	headers: Record<string, string>;
	/** JSON text for the session start, file bytes for a chunk. */
	data?: string | Buffer;
	timeoutMs: number;
}

export interface UploadResponse {
	status: number;
	headers: { get(name: string): string | null };
	data: unknown;
}

/**
 * Sends one authorized request. Resolves for 2xx and 308 (Resume Incomplete).
 * Rejects for any other status with `response.status` set, like a gaxios
 * error, and with a `NetworkError` when no answer came back (dropped
 * connection, DNS failure, timeout).
 */
export type UploadTransport = (
	request: UploadRequest,
) => Promise<UploadResponse>;

export interface RetryInfo {
	/** Bytes YouTube had confirmed when the request failed. */
	bytesSent: number;
	totalBytes: number;
	/** Short reason, e.g. "socket hang up" or "HTTP 503". */
	reason: string;
	delayMs: number;
	retry: number;
	maxRetries: number;
}

export interface ResumableUploadOptions {
	transport: UploadTransport;
	file: string;
	mimeType: string;
	/**
	 * Query parameters of `videos.insert`, e.g. `part`, `notifySubscribers`.
	 * Strings, numbers, booleans and arrays of them are sent; others are skipped.
	 */
	query: Record<string, unknown>;
	/** The video resource (`requestBody` of `videos.insert`). */
	resource: unknown;
	onProgress?: (bytesSent: number, totalBytes: number) => void;
	/** Called before waiting to retry a failed request. */
	onRetry?: (info: RetryInfo) => void;
	/** Called after a retry, with how much YouTube already has. */
	onResume?: (bytesSent: number, totalBytes: number) => void;
	chunkSize?: number;
	maxRetries?: number;
	/** Overrides YouTube's upload endpoint, for testing against a local server. */
	uploadUrl?: string;
	sleep?: (ms: number) => Promise<void>;
}

/** A request that got no answer. Always worth retrying. */
export class NetworkError extends Error {
	constructor(message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "NetworkError";
	}
}

/** A failure that is worth retrying even though it isn't an HTTP error. */
class RetryableError extends Error {}

/**
 * Uploads a video with YouTube's resumable upload protocol: start a session,
 * then send the file in chunks. After a dropped connection, timeout or 5xx,
 * it asks YouTube how many bytes arrived and continues from there, so a
 * network blip costs at most one chunk instead of the whole file.
 *
 * Returns the created video resource. The session start is what costs the
 * `videos.insert` quota; chunks and status checks are free.
 */
export async function resumableUpload(
	options: ResumableUploadOptions,
): Promise<unknown> {
	const {
		transport,
		file,
		chunkSize = DEFAULT_CHUNK_SIZE,
		maxRetries = DEFAULT_MAX_RETRIES,
		sleep = (ms) => delay(ms),
	} = options;
	const totalBytes = (await stat(file)).size;
	if (totalBytes === 0) throw new Error("The video file is empty");

	let failures = 0;
	let bytesSent = 0;
	/** Waits before the next try, or rethrows if the error isn't worth retrying. */
	const handleFailure = async (error: unknown) => {
		if (!isRetryable(error) || failures >= maxRetries) throw error;
		failures++;
		const delayMs = Math.min(1000 * 2 ** (failures - 1), MAX_BACKOFF_MS);
		options.onRetry?.({
			bytesSent,
			totalBytes,
			reason: shortReason(error),
			delayMs,
			retry: failures,
			maxRetries,
		});
		await sleep(delayMs);
	};

	let sessionUrl: string | undefined;
	while (!sessionUrl) {
		try {
			sessionUrl = await startSession(options, totalBytes);
		} catch (error) {
			await handleFailure(error);
		}
	}

	const handle = await open(file, "r");
	try {
		let checkStatus = false;
		for (;;) {
			try {
				let response: UploadResponse;
				if (checkStatus) {
					response = await transport({
						url: sessionUrl,
						method: "PUT",
						headers: { "Content-Range": `bytes */${totalBytes}` },
						timeoutMs: SMALL_REQUEST_TIMEOUT_MS,
					});
				} else {
					const end = Math.min(bytesSent + chunkSize, totalBytes);
					const chunk = Buffer.allocUnsafe(end - bytesSent);
					const { bytesRead } = await handle.read(
						chunk,
						0,
						chunk.length,
						bytesSent,
					);
					if (bytesRead !== chunk.length) {
						throw new Error("The video file got shorter during the upload");
					}
					response = await transport({
						url: sessionUrl,
						method: "PUT",
						headers: {
							"Content-Range": `bytes ${bytesSent}-${end - 1}/${totalBytes}`,
						},
						data: chunk,
						timeoutMs: CHUNK_TIMEOUT_MS,
					});
				}

				if (response.status !== 308) {
					options.onProgress?.(totalBytes, totalBytes);
					return response.data;
				}
				const confirmed = confirmedBytes(response.headers.get("range"));
				const progressed = confirmed > bytesSent;
				if (progressed) failures = 0;
				bytesSent = confirmed;
				if (checkStatus) {
					checkStatus = false;
					options.onResume?.(bytesSent, totalBytes);
				} else if (!progressed) {
					throw new RetryableError("YouTube accepted none of the chunk");
				}
				options.onProgress?.(bytesSent, totalBytes);
			} catch (error) {
				if (isGone(error)) {
					throw new Error(
						"The YouTube upload session expired; the next attempt starts the upload again",
					);
				}
				await handleFailure(error);
				checkStatus = true;
			}
		}
	} finally {
		await handle.close();
	}
}

async function startSession(
	options: ResumableUploadOptions,
	totalBytes: number,
): Promise<string> {
	const url = new URL(options.uploadUrl ?? UPLOAD_URL);
	url.searchParams.set("uploadType", "resumable");
	for (const [key, value] of Object.entries(options.query)) {
		for (const v of Array.isArray(value) ? value : [value]) {
			if (["string", "number", "boolean"].includes(typeof v)) {
				url.searchParams.append(key, String(v));
			}
		}
	}
	const response = await options.transport({
		url: url.toString(),
		method: "POST",
		headers: {
			"Content-Type": "application/json; charset=UTF-8",
			"X-Upload-Content-Length": String(totalBytes),
			"X-Upload-Content-Type": options.mimeType,
		},
		data: JSON.stringify(options.resource),
		timeoutMs: SMALL_REQUEST_TIMEOUT_MS,
	});
	const location = response.headers.get("location");
	if (!location) {
		throw new Error("YouTube did not return an upload session URL");
	}
	return location;
}

/** `Range: bytes=0-999` means bytes 0 to 999 arrived, so 1000 bytes. */
function confirmedBytes(range: string | null): number {
	const match = range?.match(/bytes=\d+-(\d+)/);
	return match?.[1] ? Number(match[1]) + 1 : 0;
}

function statusOf(error: unknown): number | undefined {
	const status = (error as { response?: { status?: unknown } })?.response
		?.status;
	return typeof status === "number" ? status : undefined;
}

function isGone(error: unknown): boolean {
	const status = statusOf(error);
	return status === 404 || status === 410;
}

function isRetryable(error: unknown): boolean {
	if (error instanceof RetryableError || error instanceof NetworkError) {
		return true;
	}
	const status = statusOf(error);
	return (
		status !== undefined && (status === 408 || status === 429 || status >= 500)
	);
}

function shortReason(error: unknown): string {
	const status = statusOf(error);
	if (status !== undefined) return `HTTP ${status}`;
	if (error instanceof RetryableError) return error.message;
	// "request to https://… failed, reason: socket hang up" → "socket hang up"
	const message = errorMessage(error);
	return message.match(/reason: (.+)$/)?.[1] ?? message;
}
