import pb from "./pocketbase";
import {
	normalizeYouTubeUrl,
	sanitizeYouTubeUrl,
	validateMessage,
} from "./validation";
import { extractVideoId } from "./youtube";
import {
	decryptRecommendation,
	encryptRecommendation,
	ensureDeviceKeyRegistered,
	getDeviceKeysForUsers,
	getOwnDeviceKey,
	type RecommendationContent,
} from "./e2ee";
import type { LinkRecommendation, ReactionType } from "../types";

function registerDeviceKeyInBackground(userId: string) {
	ensureDeviceKeyRegistered(userId).catch((error) =>
		console.warn("WatchThis: could not register encryption key", error),
	);
}

/**
 * Decrypt a recommendation's url and message for the current user.
 * Returns null when this device cannot read it or its content is invalid.
 */
export async function decryptLinkRecommendation<T extends LinkRecommendation>(
	rec: T,
	userId: string,
): Promise<T | null> {
	const { payload, ...record } = rec;

	let content: RecommendationContent | null;
	if (payload) {
		content = await decryptRecommendation(payload, userId, {
			sender: rec.sender,
			receiver: rec.receiver,
		});
	} else {
		// Plain-text record from before end-to-end encryption
		content = rec.url ? { url: rec.url, message: rec.message } : null;
	}
	if (!content) return null;

	// The server cannot check encrypted content, so check it here
	const url = normalizeYouTubeUrl(content.url);
	if (!url) return null;
	const message =
		content.message && validateMessage(content.message).valid
			? content.message
			: undefined;

	return { ...record, url, message } as T;
}

async function decryptAll(
	records: LinkRecommendation[],
	userId: string,
): Promise<LinkRecommendation[]> {
	registerDeviceKeyInBackground(userId);
	const decrypted = await Promise.all(
		records.map((rec) => decryptLinkRecommendation(rec, userId)),
	);
	return decrypted.filter((rec): rec is LinkRecommendation => rec !== null);
}

/**
 * Check if a URL is a valid YouTube video or shorts URL
 * Valid formats:
 * - https://www.youtube.com/watch?v=VIDEO_ID
 * - https://youtube.com/watch?v=VIDEO_ID
 * - https://www.youtube.com/shorts/VIDEO_ID
 * - https://youtube.com/shorts/VIDEO_ID
 */
export function isValidYouTubeUrl(url: string): boolean {
	if (!url) return false;
	const pattern =
		/^https?:\/\/(www\.)?youtube\.com\/(watch\?v=|shorts\/)[a-zA-Z0-9_-]+/;
	return pattern.test(url);
}

/**
 * Send a link recommendation to multiple friends
 * Creates one recommendation record per receiver
 */
export async function sendRecommendations(
	receiverIds: string[],
	url: string,
	timestampSeconds?: number | null,
	message?: string,
): Promise<{ success: boolean; count?: number; error?: string }> {
	try {
		const currentUser = pb.authStore.model;
		if (!currentUser) {
			return { success: false, error: "You must be logged in" };
		}

		if (receiverIds.length === 0) {
			return { success: false, error: "Please select at least one friend" };
		}

		if (!url) {
			return { success: false, error: "No URL to share" };
		}

		// Validate message if provided
		if (message) {
			const messageValidation = validateMessage(message);
			if (!messageValidation.valid) {
				return { success: false, error: messageValidation.error };
			}
		}

		// Sanitize and validate the YouTube URL; optionally append timestamp
		const sanitizedUrl = normalizeYouTubeUrl(
			sanitizeYouTubeUrl(url, timestampSeconds) || "",
		);
		if (!sanitizedUrl) {
			return {
				success: false,
				error: "Only YouTube videos and shorts can be shared",
			};
		}

		// Encrypt for every device of each receiver, and for the sender's own
		// devices so the recommendation shows up in their "Sent" list
		const keysByUser = await getDeviceKeysForUsers([
			...receiverIds,
			currentUser.id,
		]);
		const receiversWithoutKeys = receiverIds.filter(
			(id) => !keysByUser.get(id)?.keys.length,
		);
		if (receiversWithoutKeys.length > 0) {
			const names = receiversWithoutKeys
				.map((id) => keysByUser.get(id)?.username || "A friend")
				.join(", ");
			const verb = receiversWithoutKeys.length === 1 ? "needs" : "need";
			return {
				success: false,
				error: `${names} ${verb} to update WatchThis! before receiving new recommendations`,
			};
		}

		const ownKeys = [
			...(keysByUser.get(currentUser.id)?.keys ?? []),
			await getOwnDeviceKey(currentUser.id),
		];
		registerDeviceKeyInBackground(currentUser.id);

		const content: RecommendationContent = {
			url: sanitizedUrl,
			message: message?.trim() || undefined,
		};

		// Create a recommendation for each selected friend; only the encrypted
		// payload reaches the server
		const promises = receiverIds.map(async (receiverId) => {
			const payload = await encryptRecommendation(
				content,
				[...keysByUser.get(receiverId)!.keys, ...ownKeys],
				{ sender: currentUser.id, receiver: receiverId },
			);
			return pb.collection("link_recommendations").create({
				sender: currentUser.id,
				receiver: receiverId,
				seen: false,
				payload,
			});
		});

		await Promise.all(promises);

		return {
			success: true,
			count: receiverIds.length,
		};
	} catch (error: any) {
		return {
			success: false,
			error: error?.message || "Failed to send recommendations",
		};
	}
}

/**
 * Get all recommendations received by the current user
 * Sorted by newest first
 */
export async function getReceivedRecommendations(): Promise<{
	success: boolean;
	recommendations?: LinkRecommendation[];
	error?: string;
}> {
	try {
		const currentUser = pb.authStore.model;
		if (!currentUser) {
			return { success: false, error: "You must be logged in" };
		}

		const result = await pb
			.collection("link_recommendations")
			.getList<LinkRecommendation>(1, 50, {
				filter: `receiver = "${currentUser.id}"`,
				expand: "sender",
				sort: "-created",
			});

		return {
			success: true,
			recommendations: await decryptAll(result.items, currentUser.id),
		};
	} catch (error: any) {
		return {
			success: false,
			error: error?.message || "Failed to get recommendations",
		};
	}
}

/**
 * Get all recommendations sent by the current user
 * Sorted by newest first
 */
export async function getSentRecommendations(): Promise<{
	success: boolean;
	recommendations?: LinkRecommendation[];
	error?: string;
}> {
	try {
		const currentUser = pb.authStore.model;
		if (!currentUser) {
			return { success: false, error: "You must be logged in" };
		}

		const result = await pb
			.collection("link_recommendations")
			.getList<LinkRecommendation>(1, 50, {
				filter: `sender = "${currentUser.id}"`,
				expand: "receiver",
				sort: "-created",
			});

		return {
			success: true,
			recommendations: await decryptAll(result.items, currentUser.id),
		};
	} catch (error: any) {
		return {
			success: false,
			error: error?.message || "Failed to get sent recommendations",
		};
	}
}

/**
 * Mark a recommendation as seen
 */
export async function markAsSeen(
	recommendationId: string,
): Promise<{ success: boolean; error?: string }> {
	try {
		await pb.collection("link_recommendations").update(recommendationId, {
			seen: true,
		});

		return { success: true };
	} catch (error: any) {
		return {
			success: false,
			error: error?.message || "Failed to mark as seen",
		};
	}
}

/**
 * Find all unreacted recommendations for the current user matching a given video ID.
 * Expands the sender relation to show usernames in the reaction banner.
 */
export async function findRecommendationsByVideoId(videoId: string): Promise<{
	success: boolean;
	recommendations?: LinkRecommendation[];
	error?: string;
}> {
	try {
		const currentUser = pb.authStore.model;
		if (!currentUser) {
			return { success: false, error: "You must be logged in" };
		}

		const result = await pb
			.collection("link_recommendations")
			.getList<LinkRecommendation>(1, 100, {
				filter: `receiver = "${currentUser.id}"`,
				expand: "sender",
				sort: "-created",
			});

		const decrypted = await decryptAll(result.items, currentUser.id);
		const matching = decrypted.filter(
			(rec) => extractVideoId(rec.url) === videoId,
		);

		return { success: true, recommendations: matching };
	} catch (error: any) {
		return {
			success: false,
			error: error?.message || "Failed to find recommendations",
		};
	}
}

/**
 * Save a reaction for a recommendation (and all related recommendation IDs
 * if multiple senders recommended the same video).
 */
export async function submitReaction(
	recommendationIds: string[],
	reaction: ReactionType | "",
): Promise<{ success: boolean; error?: string }> {
	try {
		await Promise.all(
			recommendationIds.map((id) =>
				pb.collection("link_recommendations").update(id, { reaction }),
			),
		);
		return { success: true };
	} catch (error: any) {
		return {
			success: false,
			error: error?.message || "Failed to submit reaction",
		};
	}
}
