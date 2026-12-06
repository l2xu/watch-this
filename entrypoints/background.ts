import { getAuthState } from "../lib/auth";
import {
	getReceivedRecommendations,
	markAsSeen,
	sendRecommendations,
	findRecommendationsByVideoId,
	submitReaction,
} from "../lib/recommendations";
import type { ContentMessage, ReactionType } from "../types";
import { getFriends } from "../lib/friends";
import { ensureDeviceKeyRegistered } from "../lib/e2ee";
import pb from "../lib/pocketbase";
import {
	getNotifications,
	markNotificationRead,
	markAllNotificationsRead,
} from "../lib/notifications";

// Message types for communication between content scripts and background
export type BackgroundMessage =
	| { type: "getRecommendations" }
	| { type: "markAsSeen"; id: string }
	| { type: "checkAuth" }
	| { type: "getFriends" }
	| {
			type: "sendRecommendation";
			receiverIds: string[];
			url: string;
			timestampSeconds?: number | null;
			message?: string;
	  }
	| { type: "checkRecommendationForVideo"; videoId: string }
	| {
			type: "submitReaction";
			recommendationIds: string[];
			reaction: ReactionType | "";
	  }
	| { type: "getNotifications" }
	| { type: "markNotificationRead"; id: string }
	| { type: "markAllNotificationsRead" };

// Standard response type
type MessageResponse<T = unknown> =
	| ({ success: true } & T)
	| { success: false; error: string };

// Helper to wrap handlers that require authentication
async function withAuth<T>(
	handler: () => Promise<T>,
): Promise<MessageResponse<T>> {
	try {
		const authState = await getAuthState();
		if (!authState.isAuthenticated) {
			return { success: false, error: "Not authenticated" };
		}
		const result = await handler();
		return { success: true, ...result } as MessageResponse<T>;
	} catch (error: any) {
		return { success: false, error: error?.message || "Unknown error" };
	}
}

// Right-click menu entries for sharing videos
const SHARE_MENU_TITLE = "Share with friends (WatchThis!)";
const SHARE_LINK_MENU_ID = "watchthis-share-link";
const SHARE_PAGE_MENU_ID = "watchthis-share-page";
const YOUTUBE_VIDEO_URL_PATTERNS = [
	"*://*.youtube.com/watch*",
	"*://*.youtube.com/shorts/*",
];

async function createContextMenus() {
	// Menus survive background restarts in Chrome: clear first to avoid duplicate IDs
	await browser.contextMenus.removeAll();

	// A video link anywhere on YouTube (feed thumbnails, titles, sidebar, ...)
	browser.contextMenus.create({
		id: SHARE_LINK_MENU_ID,
		title: SHARE_MENU_TITLE,
		contexts: ["link"],
		documentUrlPatterns: ["*://*.youtube.com/*"],
		targetUrlPatterns: YOUTUBE_VIDEO_URL_PATTERNS,
	});

	// Anywhere on a watch or Shorts page: shares the video that is open
	browser.contextMenus.create({
		id: SHARE_PAGE_MENU_ID,
		title: SHARE_MENU_TITLE,
		contexts: ["page", "video"],
		documentUrlPatterns: YOUTUBE_VIDEO_URL_PATTERNS,
	});
}

// Make sure the tab runs a content script that can reach the extension.
// Tabs opened before the extension was installed have none, and after an
// update the old one is cut off from the extension: inject the current one.
async function ensureContentScript(tabId: number): Promise<void> {
	const ping: ContentMessage = { type: "ping" };
	try {
		await browser.tabs.sendMessage(tabId, ping);
		return;
	} catch {
		// No content script answered
	}
	const contentScript =
		browser.runtime.getManifest().content_scripts?.[0]?.js?.[0];
	if (!contentScript) throw new Error("No content script in the manifest");
	await browser.scripting.executeScript({
		target: { tabId },
		files: [contentScript],
	});
}

// Give open YouTube tabs the current content script, so the button, the
// recommendations and the share menu keep working without a page reload
async function refreshOpenYouTubeTabs() {
	const tabs = await browser.tabs.query({ url: "*://*.youtube.com/*" });
	await Promise.all(
		tabs.map(async (tab) => {
			// Discarded tabs load the content script when they are reopened
			if (tab.id === undefined || tab.discarded) return;
			await ensureContentScript(tab.id).catch((error) =>
				console.warn("WatchThis: could not refresh a YouTube tab", error),
			);
		}),
	);
}

// Ask the tab's content script to show the share modal for a video URL
async function openShareModalInTab(tabId: number, url: string) {
	const message: ContentMessage = { type: "openShareModal", url };
	try {
		await ensureContentScript(tabId);
		await browser.tabs.sendMessage(tabId, message);
	} catch (error) {
		console.error("WatchThis: could not open the share modal", error);
	}
}

export default defineBackground(() => {
	browser.runtime.onInstalled.addListener((details) => {
		if (details.reason === "install") {
			browser.tabs.create({
				url: "https://watch-this.app/welcome",
				active: true,
			});
		}
		if (details.reason === "install" || details.reason === "update") {
			refreshOpenYouTubeTabs().catch((error) =>
				console.warn("WatchThis: could not refresh YouTube tabs", error),
			);
		}
	});

	createContextMenus().catch((error) =>
		console.error("WatchThis: could not create the context menu", error),
	);

	// Publish this device's encryption key so friends can send to it
	getAuthState()
		.then((state) => state.user && ensureDeviceKeyRegistered(state.user.id))
		.catch((error) =>
			console.warn("WatchThis: could not register encryption key", error),
		);

	browser.contextMenus.onClicked.addListener((info, tab) => {
		if (tab?.id === undefined) return;
		const url =
			info.menuItemId === SHARE_LINK_MENU_ID ? info.linkUrl : info.pageUrl;
		if (!url) return;
		openShareModalInTab(tab.id, url);
	});

	// Listen for messages from content scripts
	browser.runtime.onMessage.addListener(
		(message: BackgroundMessage, _sender, sendResponse) => {
			handleMessage(message).then(sendResponse);
			return true; // Indicate async response
		},
	);
});

async function handleMessage(
	message: BackgroundMessage,
): Promise<MessageResponse<any>> {
	switch (message.type) {
		case "checkAuth": {
			try {
				const authState = await getAuthState();
				return {
					success: true,
					isAuthenticated: authState.isAuthenticated,
					user: authState.user,
				};
			} catch (error: any) {
				return { success: false, error: error?.message || "Auth check failed" };
			}
		}

		case "getRecommendations":
			return withAuth(async () => {
				const result = await getReceivedRecommendations();
				if (!result.success) throw new Error(result.error);
				return { recommendations: result.recommendations };
			});

		case "markAsSeen":
			return withAuth(async () => {
				const result = await markAsSeen(message.id);
				if (!result.success) throw new Error(result.error);
				return {};
			});

		case "getFriends":
			return withAuth(async () => {
				const result = await getFriends();
				if (!result.success) throw new Error(result.error);
				return { friends: result.friends };
			});

		case "sendRecommendation":
			return withAuth(async () => {
				const result = await sendRecommendations(
					message.receiverIds,
					message.url,
					message.timestampSeconds,
					message.message,
				);
				if (!result.success) throw new Error(result.error);
				return { count: result.count };
			});

		case "checkRecommendationForVideo":
			return withAuth(async () => {
				const result = await findRecommendationsByVideoId(message.videoId);
				if (!result.success) throw new Error(result.error);
				return { recommendations: result.recommendations };
			});

		case "submitReaction":
			return withAuth(async () => {
				const result = await submitReaction(
					message.recommendationIds,
					message.reaction,
				);
				if (!result.success) throw new Error(result.error);
				return {};
			});

		case "getNotifications":
			return withAuth(async () => {
				const notifications = await getNotifications();
				return { notifications };
			});

		case "markNotificationRead":
			return withAuth(async () => {
				await markNotificationRead(message.id);
				return {};
			});

		case "markAllNotificationsRead":
			return withAuth(async () => {
				const userId = pb.authStore.model!.id;
				await markAllNotificationsRead(userId);
				return {};
			});

		default:
			return { success: false, error: "Unknown message type" };
	}
}
