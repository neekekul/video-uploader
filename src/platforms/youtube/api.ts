import { createReadStream } from "node:fs";
import { youtube, type youtube_v3 } from "@googleapis/youtube";
import type { OAuth2Client } from "google-auth-library";
import { errorMessage } from "../../errors.js";
import {
	NetworkError,
	type ResumableUploadOptions,
	resumableUpload,
	type UploadTransport,
} from "./resumable.js";

/**
 * The few YouTube Data API calls the uploader makes. Kept narrow so the
 * platform can be tested against a fake.
 *
 * Quota cost per call (default quota is 10,000 units/day): insertVideo 1600,
 * setThumbnail 50, insertCaption 400, addToPlaylist 50.
 */
export interface YoutubeApi {
	/** Uploads in resumable chunks; see `resumableUpload`. */
	insertVideo(
		params: Omit<youtube_v3.Params$Resource$Videos$Insert, "media">,
		videoFile: string,
		events?: UploadEvents,
	): Promise<youtube_v3.Schema$Video>;
	setThumbnail(videoId: string, file: string, mimeType: string): Promise<void>;
	insertCaption(videoId: string, language: string, file: string): Promise<void>;
	addToPlaylist(playlistId: string, videoId: string): Promise<void>;
}

export type UploadEvents = Pick<
	ResumableUploadOptions,
	"onProgress" | "onRetry" | "onResume"
>;

/** The real transport: authorized requests that refresh the access token as needed. */
export function createUploadTransport(auth: OAuth2Client): UploadTransport {
	return async (request) => {
		try {
			const res = await auth.request({
				url: request.url,
				method: request.method,
				headers: request.headers,
				...(request.data === undefined ? {} : { data: request.data }),
				timeout: request.timeoutMs,
				responseType: "json",
				// resumableUpload does its own retrying, from where YouTube left off.
				retry: false,
				validateStatus: (status) =>
					(status >= 200 && status < 300) || status === 308,
			});
			return { status: res.status, headers: res.headers, data: res.data };
		} catch (error) {
			if ((error as { response?: unknown })?.response) throw error;
			throw new NetworkError(errorMessage(error), { cause: error });
		}
	};
}

export function createYoutubeApi(auth: OAuth2Client): YoutubeApi {
	const client = youtube({ version: "v3", auth });
	return {
		async insertVideo(params, videoFile, events = {}) {
			const { requestBody, ...query } = params;
			const video = await resumableUpload({
				transport: createUploadTransport(auth),
				file: videoFile,
				mimeType: "video/mp4",
				query,
				resource: requestBody ?? {},
				...events,
			});
			return video as youtube_v3.Schema$Video;
		},
		async setThumbnail(videoId, file, mimeType) {
			await client.thumbnails.set({
				videoId,
				media: { mimeType, body: createReadStream(file) },
			});
		},
		async insertCaption(videoId, language, file) {
			await client.captions.insert({
				part: ["snippet"],
				requestBody: { snippet: { videoId, language, name: "" } },
				media: {
					mimeType: "application/octet-stream",
					body: createReadStream(file),
				},
			});
		},
		async addToPlaylist(playlistId, videoId) {
			await client.playlistItems.insert({
				part: ["snippet"],
				requestBody: {
					snippet: {
						playlistId,
						resourceId: { kind: "youtube#video", videoId },
					},
				},
			});
		},
	};
}
