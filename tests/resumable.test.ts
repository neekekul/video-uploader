import { writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
	NetworkError,
	type ResumableUploadOptions,
	resumableUpload,
	type UploadRequest,
	type UploadResponse,
} from "../src/platforms/youtube/resumable.js";
import { tempDir } from "./helpers.js";

const SESSION = "https://upload.example/session";
const CONTENT = Buffer.from("0123456789");

type Fault = "drop" | "partial" | number;

/**
 * A stand-in for YouTube's upload endpoint. `fault(n)` decides what happens to
 * the n-th chunk PUT (1-based): "drop" loses it, "partial" keeps half of it
 * and then drops the connection, a number answers with that HTTP status.
 */
function fakeServer(
	fault: (chunk: number) => Fault | undefined = () => undefined,
) {
	const requests: string[] = [];
	const received: Buffer[] = [];
	let chunks = 0;
	const size = () => Buffer.concat(received).length;
	const reply = (status: number, headers: Record<string, string> = {}) => ({
		status,
		headers: new Headers(headers),
		data: status === 308 ? "" : { id: "vid123" },
	});
	const progress = (total: number): UploadResponse =>
		size() === total
			? reply(201)
			: reply(308, size() > 0 ? { range: `bytes=0-${size() - 1}` } : {});
	const httpError = (status: number) =>
		Object.assign(new Error(`Request failed with status code ${status}`), {
			response: { status },
		});

	const transport = async (req: UploadRequest): Promise<UploadResponse> => {
		const range = req.headers["Content-Range"];
		requests.push(`${req.method} ${range ?? req.url}`);
		if (req.method === "POST") return reply(200, { location: SESSION });

		const [, spec, totalText] = range?.match(/^bytes (\S+)\/(\d+)$/) ?? [];
		const total = Number(totalText);
		if (spec === "*") return progress(total);

		const start = Number(spec?.split("-")[0]);
		if (start !== size()) throw httpError(400);
		const body = req.data as Buffer;
		const f = fault(++chunks);
		if (typeof f === "number") throw httpError(f);
		if (f === "partial")
			received.push(body.subarray(0, Math.ceil(body.length / 2)));
		if (f === "drop" || f === "partial") {
			throw new NetworkError(
				`request to ${SESSION} failed, reason: socket hang up`,
			);
		}
		received.push(Buffer.from(body));
		return progress(total);
	};
	return { transport, requests, content: () => Buffer.concat(received) };
}

async function upload(
	server: ReturnType<typeof fakeServer>,
	extra: Partial<ResumableUploadOptions> = {},
) {
	const file = path.join(await tempDir(), "video.mp4");
	await writeFile(file, CONTENT);
	const sleeps: number[] = [];
	const events: string[] = [];
	const result = resumableUpload({
		transport: server.transport,
		file,
		mimeType: "video/mp4",
		query: { part: ["snippet", "status"], notifySubscribers: false },
		resource: { snippet: { title: "Hi" } },
		chunkSize: 4,
		sleep: async (ms) => {
			sleeps.push(ms);
		},
		onProgress: (sent, total) => events.push(`progress ${sent}/${total}`),
		onRetry: (r) =>
			events.push(
				`retry ${r.retry}/${r.maxRetries} at ${r.bytesSent}: ${r.reason}`,
			),
		onResume: (sent) => events.push(`resume ${sent}`),
		...extra,
	});
	return { result, sleeps, events };
}

describe("resumableUpload", () => {
	it("starts a session and sends the file in chunks", async () => {
		const requests: UploadRequest[] = [];
		const server = fakeServer();
		const { result, events } = await upload(server, {
			transport: (req) => {
				requests.push(req);
				return server.transport(req);
			},
		});

		expect(await result).toEqual({ id: "vid123" });
		expect(server.content()).toEqual(CONTENT);
		expect(server.requests).toEqual([
			"POST https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet&part=status&notifySubscribers=false",
			"PUT bytes 0-3/10",
			"PUT bytes 4-7/10",
			"PUT bytes 8-9/10",
		]);
		const start = requests[0];
		expect(start?.headers).toMatchObject({
			"X-Upload-Content-Length": "10",
			"X-Upload-Content-Type": "video/mp4",
		});
		expect(JSON.parse(String(start?.data))).toEqual({
			snippet: { title: "Hi" },
		});
		expect(events).toEqual([
			"progress 4/10",
			"progress 8/10",
			"progress 10/10",
		]);
	});

	it("asks how much arrived after a dropped connection and continues from there", async () => {
		const server = fakeServer((n) => (n === 2 ? "partial" : undefined));
		const { result, sleeps, events } = await upload(server);

		expect(await result).toEqual({ id: "vid123" });
		expect(server.content()).toEqual(CONTENT);
		expect(server.requests.slice(1)).toEqual([
			"PUT bytes 0-3/10",
			"PUT bytes 4-7/10",
			"PUT bytes */10",
			"PUT bytes 6-9/10",
		]);
		expect(sleeps).toEqual([1000]);
		expect(events).toEqual([
			"progress 4/10",
			"retry 1/10 at 4: socket hang up",
			"resume 6",
			"progress 6/10",
			"progress 10/10",
		]);
	});

	it("waits longer each time and gives up after maxRetries failures in a row", async () => {
		const server = fakeServer(() => 503);
		const { result, sleeps } = await upload(server, { maxRetries: 3 });

		await expect(result).rejects.toMatchObject({ response: { status: 503 } });
		expect(sleeps).toEqual([1000, 2000, 4000]);
	});

	it("starts counting failures again once YouTube receives more bytes", async () => {
		// Every chunk is cut off halfway, but each one still moves the upload on.
		const server = fakeServer(() => "partial");
		const { result } = await upload(server, { maxRetries: 1 });

		expect(await result).toEqual({ id: "vid123" });
		expect(server.content()).toEqual(CONTENT);
	});

	it("retries a lost session start", async () => {
		const server = fakeServer();
		let starts = 0;
		const { result, sleeps } = await upload(server, {
			transport: async (req) => {
				if (req.method === "POST" && ++starts === 1) {
					throw new NetworkError("request failed, reason: ETIMEDOUT");
				}
				return server.transport(req);
			},
		});

		expect(await result).toEqual({ id: "vid123" });
		expect(sleeps).toEqual([1000]);
	});

	it("does not retry client errors or errors that aren't from the network", async () => {
		for (const error of [
			Object.assign(new Error("quota"), { response: { status: 403 } }),
			new Error("something else"),
		]) {
			const { result, sleeps } = await upload(fakeServer(), {
				transport: async () => {
					throw error;
				},
			});
			await expect(result).rejects.toBe(error);
			expect(sleeps).toEqual([]);
		}
	});

	it("explains an expired upload session", async () => {
		const { result } = await upload(
			fakeServer((n) => (n === 2 ? 404 : undefined)),
		);
		await expect(result).rejects.toThrow("upload session expired");
	});
});
