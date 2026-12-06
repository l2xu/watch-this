import { isYouTubeHomepage, isYouTubeVideoPage } from "./utils";
import { showRecommendations, removeRecommendations } from "./homepage";
import {
	injectRecommendButton,
	removeRecommendButton,
	checkAndInjectReactionBanner,
	removeReactionBanner,
} from "./video";
import { initContextMenuSharing } from "./context-menu";

// State tracking
let isLoadingHomepage = false;
let videoRetryTimer: ReturnType<typeof setTimeout> | null = null;

// After an extension update the background injects a new copy of this script
// into open YouTube tabs. The older copy is cut off from the extension: the
// new copy removes its elements, and the older one stops (see main()).
let isActive = true;
const BUTTON_WRAPPER_ID = "watchthis-button-wrapper";
const instanceId = Math.random().toString(36).slice(2);

// Copies from before version 1.1 keep reacting to YouTube navigation and may
// inject their own button, which can no longer reach the extension: drop it
function removeOtherCopysButton() {
	const wrapper = document.getElementById(BUTTON_WRAPPER_ID);
	if (wrapper && wrapper.dataset.watchthisInstance !== instanceId) {
		wrapper.remove();
	}
}

function markOwnButton() {
	const wrapper = document.getElementById(BUTTON_WRAPPER_ID);
	if (wrapper) wrapper.dataset.watchthisInstance = instanceId;
}

// Remove everything an older copy of this script added to the page
function removeOlderCopysElements() {
	cleanupVideoPage();
	cleanupHomepage();
	document.getElementById("watchthis-button-styles")?.remove();
	document.getElementById("watchthis-modal-overlay")?.remove();
}

// Stop video page mechanisms
function cleanupVideoPage() {
	if (videoRetryTimer) {
		clearTimeout(videoRetryTimer);
		videoRetryTimer = null;
	}
	removeRecommendButton();
	removeReactionBanner();
}

// Stop homepage mechanisms
function cleanupHomepage() {
	isLoadingHomepage = false;
	removeRecommendations();
}

// Handle homepage - show recommendations section
async function handleHomepage() {
	// Prevent concurrent loads
	if (isLoadingHomepage) {
		return;
	}

	// Already exists, skip
	if (document.getElementById("watchthis-section")) {
		return;
	}

	isLoadingHomepage = true;

	// Wait for YouTube's grid to appear
	let attempts = 0;
	const maxAttempts = 30;

	const waitForGrid = (): Promise<boolean> => {
		return new Promise((resolve) => {
			const check = () => {
				// Abort if no longer on homepage
				if (!isActive || !isYouTubeHomepage()) {
					resolve(false);
					return;
				}

				const grid = document.querySelector("ytd-rich-grid-renderer");
				if (grid) {
					resolve(true);
					return;
				}

				attempts++;
				if (attempts < maxAttempts) {
					setTimeout(check, 200);
				} else {
					resolve(false);
				}
			};
			check();
		});
	};

	const gridReady = await waitForGrid();

	// Double-check we're still on homepage and section doesn't exist
	if (
		gridReady &&
		isActive &&
		isYouTubeHomepage() &&
		!document.getElementById("watchthis-section")
	) {
		await showRecommendations();
	}

	isLoadingHomepage = false;
}

// Handle video page - inject WatchThis button
function handleVideoPage() {
	// Clean up any existing timer
	if (videoRetryTimer) {
		clearTimeout(videoRetryTimer);
		videoRetryTimer = null;
	}

	// Wait for YouTube to finish rendering, then inject if needed
	videoRetryTimer = setTimeout(() => {
		if (!isActive) return;

		// Button already exists after YouTube finished - nothing to do
		removeOtherCopysButton();
		if (document.getElementById(BUTTON_WRAPPER_ID)) {
			return;
		}

		const startTime = Date.now();
		const maxTime = 10000; // Stop after 10 seconds

		const tryInject = () => {
			// Stop if no longer on video page
			if (!isActive || !isYouTubeVideoPage()) {
				return;
			}

			// Try to inject (returns true if successful or already exists)
			removeOtherCopysButton();
			if (injectRecommendButton()) {
				markOwnButton();
				// Button injected — also check for a reaction banner
				checkAndInjectReactionBanner();
				return; // Success, stop retrying
			}

			// Not successful yet, retry
			if (Date.now() - startTime < maxTime) {
				videoRetryTimer = setTimeout(tryInject, 100);
			}
		};

		tryInject();
	}, 500); // Wait 500ms for YouTube to finish rendering
}

// Main handler for page state changes
function handlePageState() {
	if (!isActive) return;

	if (isYouTubeHomepage()) {
		cleanupVideoPage();
		handleHomepage();
	} else if (isYouTubeVideoPage()) {
		cleanupHomepage();
		// Don't cleanup video page - just ensure button exists
		handleVideoPage();
	} else {
		cleanupVideoPage();
		cleanupHomepage();
	}
}

export default defineContentScript({
	matches: ["*://*.youtube.com/*"],
	runAt: "document_idle",
	main(ctx) {
		// Take over the page from an older copy of this script, if any
		removeOlderCopysElements();

		// WXT invalidates this context when a newer copy starts in the tab: stop
		// here, the newer copy removes this one's elements
		ctx.onInvalidated(() => {
			isActive = false;
			if (videoRetryTimer) clearTimeout(videoRetryTimer);
		});

		// Right-click → "Share with friends" (browser menu and player menu)
		initContextMenuSharing(ctx);

		// Handle initial page load
		handlePageState();

		// Listen for YouTube SPA navigation events (removed when invalidated)
		ctx.addEventListener(window, "yt-navigate-finish", handlePageState);
		// window.addEventListener("yt-page-data-updated", handlePageState);

		// Browser back/forward
		ctx.addEventListener(window, "popstate", () => {
			ctx.setTimeout(handlePageState, 50);
		});
	},
});
