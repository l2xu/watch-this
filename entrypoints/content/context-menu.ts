import { browser } from "wxt/browser";
import type { ContentScriptContext } from "wxt/utils/content-script-context";
import type { ContentMessage } from "../../types";
import { extractVideoId } from "./utils";
import { showRecommendModal } from "./video";

/**
 * Right-click sharing.
 *
 * - Video links (feed, sidebar, hover previews) and watch/Shorts pages get an
 *   entry in the browser's context menu (registered in background.ts), which
 *   sends "openShareModal" to this script.
 * - The video player itself shows YouTube's own context menu instead of the
 *   browser's, so we add the same entry to that menu.
 */

// Short label: the WatchThis logo next to it already names the extension
const MENU_ITEM_LABEL = "Share with friends";
const PLAYER_MENU_ITEM_CLASS = "watchthis-player-menuitem";

// Video the player menu entry shares, set on each right-click on a player
let playerVideoUrl: string | null = null;

async function openShareModal(url: string) {
	// The modal lives in the page, which is hidden behind a fullscreen player
	if (document.fullscreenElement) {
		await document.exitFullscreen().catch(() => {});
	}
	showRecommendModal(url);
}

// The page's main player (watch page or Shorts) plays the video in the address
// bar. Other players (e.g. the miniplayer on the homepage) are left alone.
function getVideoUrlForPlayer(player: Element): string | null {
	if (player.id !== "movie_player" && player.id !== "shorts-player") {
		return null;
	}
	return extractVideoId(window.location.href) ? window.location.href : null;
}

// YouTube closes its menu on Escape. Dispatch it on the menu itself: the Shorts
// player ignores an Escape that only reaches the document.
function closePlayerMenu(menuItem: Element) {
	menuItem.dispatchEvent(
		new KeyboardEvent("keydown", { key: "Escape", keyCode: 27, bubbles: true }),
	);
}

function createPlayerMenuItem(): HTMLElement {
	const item = document.createElement("div");
	item.className = `ytp-menuitem ${PLAYER_MENU_ITEM_CLASS}`;
	item.setAttribute("role", "menuitem");
	item.tabIndex = 0;

	const icon = document.createElement("div");
	icon.className = "ytp-menuitem-icon";
	const img = document.createElement("img");
	img.src = browser.runtime.getURL("/icon/white_logo_icon.svg");
	img.alt = "";
	img.style.cssText = "width: 20px; height: 20px; display: block; margin: auto;";
	icon.appendChild(img);

	const label = document.createElement("div");
	label.className = "ytp-menuitem-label";
	label.textContent = MENU_ITEM_LABEL;

	const content = document.createElement("div");
	content.className = "ytp-menuitem-content";

	item.appendChild(icon);
	item.appendChild(label);
	item.appendChild(content);

	const activate = (event: Event) => {
		event.preventDefault();
		event.stopPropagation();
		const url = playerVideoUrl;
		closePlayerMenu(item);
		if (url) openShareModal(url);
	};
	item.addEventListener("click", activate);
	item.addEventListener("keydown", (event) => {
		if (event.key === "Enter" || event.key === " ") activate(event);
	});

	return item;
}

// YouTube sizes its menu with inline heights when it opens
function growMenu(menu: HTMLElement, delta: number) {
	const sized = [
		menu,
		menu.querySelector<HTMLElement>(".ytp-panel"),
		menu.querySelector<HTMLElement>(".ytp-panel-menu"),
	];
	for (const el of sized) {
		if (el?.style.height) {
			el.style.height = `${parseFloat(el.style.height) + delta}px`;
		}
	}
}

// Add our entry to YouTube's player menus and show it only for a shareable video
function syncPlayerMenus() {
	document.querySelectorAll<HTMLElement>(".ytp-contextmenu").forEach((menu) => {
		const panelMenu = menu.querySelector<HTMLElement>(".ytp-panel-menu");
		if (!panelMenu) return;

		let item = panelMenu.querySelector<HTMLElement>(
			`.${PLAYER_MENU_ITEM_CLASS}`,
		);
		const isNew = !item;
		if (!item) {
			item = createPlayerMenuItem();
			panelMenu.prepend(item);
		}
		item.style.display = playerVideoUrl ? "" : "none";

		// YouTube measures its menu each time it opens, so an existing entry is
		// counted automatically. On the very first right-click the menu was only
		// just created and measured without our entry: make room for it.
		const isOpen = getComputedStyle(menu).display !== "none";
		if (isNew && isOpen && playerVideoUrl) {
			growMenu(menu, item.offsetHeight);
		}
	});
}

function onContextMenu(event: MouseEvent) {
	// After an extension update this script is cut off from the extension until
	// the tab reloads: remove our entry rather than offer one that cannot work
	if (!browser.runtime?.id) {
		window.removeEventListener("contextmenu", onContextMenu, true);
		document
			.querySelectorAll(`.${PLAYER_MENU_ITEM_CLASS}`)
			.forEach((item) => item.remove());
		return;
	}

	const target = event.target;
	if (!(target instanceof Element)) return;
	const player = target.closest(".html5-video-player");
	if (!player) return; // The browser's own menu handles everything else

	playerVideoUrl = getVideoUrlForPlayer(player);
	// Capture phase: runs before YouTube opens (and measures) its menu…
	syncPlayerMenus();
	// …which it only creates on the first right-click
	setTimeout(syncPlayerMenus, 0);
}

function onMessage(
	message: ContentMessage,
	_sender: unknown,
	sendResponse: (response: unknown) => void,
) {
	if (message?.type === "ping") {
		sendResponse({ success: true });
	} else if (message?.type === "openShareModal") {
		openShareModal(message.url);
		sendResponse({ success: true });
	}
}

export function initContextMenuSharing(ctx: ContentScriptContext) {
	// Entries an older copy of this script added hold its event handlers, which
	// can no longer reach the extension: start from fresh ones
	document
		.querySelectorAll(`.${PLAYER_MENU_ITEM_CLASS}`)
		.forEach((item) => item.remove());

	ctx.addEventListener(window, "contextmenu", onContextMenu, { capture: true });

	browser.runtime.onMessage.addListener(onMessage);
	ctx.onInvalidated(() => {
		try {
			browser.runtime.onMessage.removeListener(onMessage);
		} catch {
			// Already cut off from the extension
		}
	});
}
