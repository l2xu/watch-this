import type { RecordModel } from "pocketbase";

// User type from PocketBase
export interface User extends RecordModel {
	email: string;
	username: string;
	verified: boolean;
	onboarding_completed: boolean;
}

// Auth state type
export interface AuthState {
	isAuthenticated: boolean;
	user: User | null;
	token: string | null;
}

// Friend request status
export type FriendRequestStatus = "pending" | "accepted" | "rejected";

// Friend request type from PocketBase
export interface FriendRequest extends RecordModel {
	sender: string;
	receiver: string;
	status: FriendRequestStatus;
	// Expanded relations (when using expand parameter)
	expand?: {
		sender?: User;
		receiver?: User;
	};
}

// Reaction options for video feedback
export type ReactionType = "like" | "dislike";

// A device's public encryption key, as listed in a user's `public_keys` field
export interface PublicDeviceKey {
	id: string;
	jwk: JsonWebKey;
	created: string;
}

// End-to-end encrypted content of a recommendation (see lib/e2ee.ts)
export interface EncryptedPayload {
	v: number;
	// One-time public key the content key was wrapped with
	epk: JsonWebKey;
	iv: string;
	ct: string;
	// Wrapped content key per device key id
	keys: Record<string, string>;
}

// Link recommendation type from PocketBase
export interface LinkRecommendation extends RecordModel {
	sender: string;
	receiver: string;
	// url and message are stored encrypted in `payload` and filled in after
	// decryption; older records may still carry them in plain text
	url: string;
	seen: boolean;
	message?: string;
	payload?: EncryptedPayload | null;
	reaction?: ReactionType | "";
	// Expanded relations (when using expand parameter)
	expand?: {
		sender?: User;
		receiver?: User;
	};
}

// oEmbed response data from YouTube API
export interface OEmbedData {
	title: string;
	author_name: string;
	author_url: string;
	thumbnail_url: string;
}

// Extended recommendation type with video metadata
export interface RecommendationWithMeta extends LinkRecommendation {
	meta?: OEmbedData | null;
	thumbnailUrl?: string;
}

// Messages the background script sends to the content script
export type ContentMessage =
	| { type: "openShareModal"; url: string }
	// Answered by a content script that can still reach the extension
	| { type: "ping" };

// Notification types
export type NotificationType = "seen" | "liked" | "disliked";

export interface Notification extends RecordModel {
	recipient: string;
	type: NotificationType;
	recommendation: string;
	read: boolean;
	expand?: {
		recommendation?: LinkRecommendation & {
			expand?: { receiver?: User };
		};
	};
}

export interface NotificationWithMeta extends Notification {
	meta?: OEmbedData | null;
	thumbnailUrl?: string;
}
