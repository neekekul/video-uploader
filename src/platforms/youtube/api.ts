import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { youtube, type youtube_v3 } from "@googleapis/youtube";
import type { OAuth2Client } from "google-auth-library";

/**
 * The few YouTube Data API calls the uploader makes. Kept narrow so the
 * platform can be tested against a fake.
 *
 * Quota cost per call (default quota is 10,000 units/day): insertVideo 1600,
 * setThumbnail 50, insertCaption 400, addToPlaylist 50.
 */
export interface YoutubeApi {
	/** `onProgress` gets the bytes sent so far and the file's total size. */
	insertVideo(
		params: Omit<youtube_v3.Params$Resource$Videos$Insert, "media">,
		videoFile: string,
		onProgress?: (bytesSent: number, totalBytes: number) => void,
	): Promise<youtube_v3.Schema$Video>;
	setThumbnail(videoId: string, file: string, mimeType: string): Promise<void>;
	insertCaption(videoId: string, language: string, file: string): Promise<void>;
	addToPlaylist(playlistId: string, videoId: string): Promise<void>;
}

export function createYoutubeApi(auth: OAuth2Client): YoutubeApi {
	const client = youtube({ version: "v3", auth });
	return {
		async insertVideo(params, videoFile, onProgress) {
			const totalBytes = onProgress ? (await stat(videoFile)).size : 0;
			const res = await client.videos.insert(
				{
					...params,
					media: { mimeType: "video/mp4", body: createReadStream(videoFile) },
				},
				onProgress
					? {
							// bytesRead counts bytes read from the file into the request,
							// which the network send holds back to within a small buffer.
							onUploadProgress: (event: { bytesRead?: unknown }) => {
								if (typeof event.bytesRead === "number") {
									onProgress(event.bytesRead, totalBytes);
								}
							},
						}
					: {},
			);
			return res.data;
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
