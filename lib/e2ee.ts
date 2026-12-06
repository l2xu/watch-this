/**
 * End-to-end encryption for link recommendations.
 *
 * Every browser install has its own ECDH P-256 key pair (a "device key"). The
 * private key never leaves the extension's local storage. The public key is
 * listed in the user's `public_keys` field so friends can encrypt for it.
 *
 * A recommendation's content ({ url, message }) is encrypted once with a
 * random AES-GCM key. That content key is then wrapped for every device of the
 * receiver and of the sender (so it also shows up in the sender's "Sent" tab),
 * using ECDH with a one-time key, HKDF and AES-KW. The server only stores the
 * result and cannot read it.
 */
import pb from "./pocketbase";
import { getFromStorage, setInStorage, removeFromStorage } from "./browser";
import type { EncryptedPayload, PublicDeviceKey } from "../types";

export interface RecommendationContent {
	url: string;
	message?: string;
}

// Who a recommendation is from and to; bound to the ciphertext so the server
// cannot move an encrypted payload to another sender or receiver
export interface RecommendationParties {
	sender: string;
	receiver: string;
}

interface LocalDeviceKey {
	id: string;
	publicJwk: JsonWebKey;
	privateJwk: JsonWebKey;
	created: string;
}

const PAYLOAD_VERSION = 1;
const ECDH_PARAMS: EcKeyGenParams = { name: "ECDH", namedCurve: "P-256" };
// The oldest device keys are dropped beyond this. A device that is still in
// use adds itself back at its next registration check.
const MAX_DEVICE_KEYS = 5;
const REGISTRATION_CHECK_INTERVAL_MS = 60 * 60 * 1000;
const KEY_LOCK_NAME = "watchthis-e2ee-device-key";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const HKDF_INFO = encoder.encode("watchthis-e2ee-v1");

const deviceKeyStorageKey = (userId: string) => `e2ee_device_key_${userId}`;
const registrationStorageKey = (userId: string) =>
	`e2ee_registration_checked_${userId}`;

// ---------------------------------------------------------------------------
// Encoding helpers

function toBase64(data: ArrayBuffer | Uint8Array): string {
	const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary);
}

function fromBase64(value: string): Uint8Array<ArrayBuffer> {
	const binary = atob(value);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
	return bytes;
}

function associatedData({ sender, receiver }: RecommendationParties) {
	return encoder.encode(`watchthis-recommendation:${sender}:${receiver}`);
}

function publicPart(jwk: JsonWebKey): JsonWebKey {
	return { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y };
}

function isPublicJwk(value: any): value is JsonWebKey {
	return (
		value?.kty === "EC" &&
		value?.crv === "P-256" &&
		typeof value?.x === "string" &&
		typeof value?.y === "string"
	);
}

async function computeKeyId(jwk: JsonWebKey): Promise<string> {
	const digest = await crypto.subtle.digest(
		"SHA-256",
		encoder.encode(`${jwk.x}.${jwk.y}`),
	);
	return toBase64(digest)
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "")
		.slice(0, 16);
}

// ---------------------------------------------------------------------------
// Key handling

function importPublicKey(jwk: JsonWebKey): Promise<CryptoKey> {
	return crypto.subtle.importKey("jwk", publicPart(jwk), ECDH_PARAMS, false, []);
}

const privateKeyCache = new Map<string, Promise<CryptoKey>>();

function importPrivateKey(device: LocalDeviceKey): Promise<CryptoKey> {
	let key = privateKeyCache.get(device.id);
	if (!key) {
		key = crypto.subtle.importKey(
			"jwk",
			device.privateJwk,
			ECDH_PARAMS,
			false,
			["deriveBits"],
		);
		privateKeyCache.set(device.id, key);
	}
	return key;
}

// Derive the AES-KW key that wraps a content key for one device
async function deriveWrappingKey(
	privateKey: CryptoKey,
	publicKey: CryptoKey,
	usage: "wrapKey" | "unwrapKey",
): Promise<CryptoKey> {
	const sharedSecret = await crypto.subtle.deriveBits(
		{ name: "ECDH", public: publicKey },
		privateKey,
		256,
	);
	const hkdfKey = await crypto.subtle.importKey(
		"raw",
		sharedSecret,
		"HKDF",
		false,
		["deriveKey"],
	);
	return crypto.subtle.deriveKey(
		{ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: HKDF_INFO },
		hkdfKey,
		{ name: "AES-KW", length: 256 },
		false,
		[usage],
	);
}

// The popup and the background worker may both ask for the key at first run:
// a lock keeps them from creating two different keys
async function withKeyLock<T>(fn: () => Promise<T>): Promise<T> {
	if (typeof navigator !== "undefined" && navigator.locks) {
		return navigator.locks.request(KEY_LOCK_NAME, () => fn()) as Promise<T>;
	}
	return fn();
}

const localKeyCache = new Map<string, Promise<LocalDeviceKey>>();

/**
 * This device's key pair for a user, created on first use.
 */
function getLocalDeviceKey(userId: string): Promise<LocalDeviceKey> {
	let device = localKeyCache.get(userId);
	if (!device) {
		device = withKeyLock(() => loadOrCreateDeviceKey(userId));
		device.catch(() => localKeyCache.delete(userId));
		localKeyCache.set(userId, device);
	}
	return device;
}

async function loadOrCreateDeviceKey(userId: string): Promise<LocalDeviceKey> {
	const stored = await getFromStorage<LocalDeviceKey>(
		deviceKeyStorageKey(userId),
	);
	if (stored?.id && stored.privateJwk && isPublicJwk(stored.publicJwk)) {
		return stored;
	}

	const pair = await crypto.subtle.generateKey(ECDH_PARAMS, true, [
		"deriveBits",
	]);
	const publicJwk = publicPart(
		await crypto.subtle.exportKey("jwk", pair.publicKey),
	);
	const device: LocalDeviceKey = {
		id: await computeKeyId(publicJwk),
		publicJwk,
		privateJwk: await crypto.subtle.exportKey("jwk", pair.privateKey),
		created: new Date().toISOString(),
	};
	await setInStorage(deviceKeyStorageKey(userId), device);
	return device;
}

function parseDeviceKeys(value: unknown): PublicDeviceKey[] {
	if (!Array.isArray(value)) return [];
	return value.filter(
		(key: any): key is PublicDeviceKey =>
			typeof key?.id === "string" &&
			typeof key?.created === "string" &&
			isPublicJwk(key?.jwk),
	);
}

const registrationChecks = new Map<string, Promise<void>>();

/**
 * Make sure this device's public key is listed on the user's profile, so
 * friends encrypt new recommendations for it. Checks the server at most once
 * an hour.
 */
export function ensureDeviceKeyRegistered(userId: string): Promise<void> {
	let check = registrationChecks.get(userId);
	if (!check) {
		check = registerDeviceKey(userId);
		check.catch(() => registrationChecks.delete(userId));
		registrationChecks.set(userId, check);
	}
	return check;
}

async function registerDeviceKey(userId: string): Promise<void> {
	const device = await getLocalDeviceKey(userId);

	const checkedAt = await getFromStorage<number>(
		registrationStorageKey(userId),
	);
	if (checkedAt && Date.now() - checkedAt < REGISTRATION_CHECK_INTERVAL_MS) {
		return;
	}

	const user = await pb
		.collection("users")
		.getOne(userId, { fields: "id,public_keys" });
	const keys = parseDeviceKeys(user.public_keys);

	if (!keys.some((key) => key.id === device.id)) {
		const ownKey: PublicDeviceKey = {
			id: device.id,
			jwk: device.publicJwk,
			created: new Date().toISOString(),
		};
		const others = keys.sort((a, b) => b.created.localeCompare(a.created));
		await pb.collection("users").update(userId, {
			public_keys: [ownKey, ...others].slice(0, MAX_DEVICE_KEYS),
		});
	}

	await setInStorage(registrationStorageKey(userId), Date.now());
}

/**
 * This device's public key, to encrypt for even before it is registered.
 */
export async function getOwnDeviceKey(
	userId: string,
): Promise<PublicDeviceKey> {
	const device = await getLocalDeviceKey(userId);
	return { id: device.id, jwk: device.publicJwk, created: device.created };
}

/**
 * The listed device keys and usernames of the given users.
 */
export async function getDeviceKeysForUsers(
	userIds: string[],
): Promise<Map<string, { username: string; keys: PublicDeviceKey[] }>> {
	const ids = [...new Set(userIds)];
	if (ids.length === 0) return new Map();

	const users = await pb.collection("users").getFullList({
		filter: ids.map((id) => pb.filter("id = {:id}", { id })).join(" || "),
		fields: "id,username,public_keys",
	});

	return new Map(
		users.map((user) => [
			user.id,
			{ username: user.username, keys: parseDeviceKeys(user.public_keys) },
		]),
	);
}

/**
 * Remove this device's keys for a user, e.g. when the account is deleted.
 */
export async function forgetDeviceKey(userId: string): Promise<void> {
	const device = await localKeyCache.get(userId)?.catch(() => null);
	if (device) privateKeyCache.delete(device.id);
	localKeyCache.delete(userId);
	registrationChecks.delete(userId);
	await removeFromStorage(deviceKeyStorageKey(userId));
	await removeFromStorage(registrationStorageKey(userId));
}

// ---------------------------------------------------------------------------
// Encryption

/**
 * Encrypt a recommendation so that only the given devices can read it.
 */
export async function encryptRecommendation(
	content: RecommendationContent,
	deviceKeys: PublicDeviceKey[],
	parties: RecommendationParties,
): Promise<EncryptedPayload> {
	const recipients = [
		...new Map(deviceKeys.map((key) => [key.id, key])).values(),
	];
	if (recipients.length === 0) {
		throw new Error("No encryption keys to encrypt for");
	}

	const contentKey = await crypto.subtle.generateKey(
		{ name: "AES-GCM", length: 256 },
		true,
		["encrypt"],
	);
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const ciphertext = await crypto.subtle.encrypt(
		{ name: "AES-GCM", iv, additionalData: associatedData(parties) },
		contentKey,
		encoder.encode(JSON.stringify(content)),
	);

	const oneTimeKey = await crypto.subtle.generateKey(ECDH_PARAMS, true, [
		"deriveBits",
	]);
	const wrappedKeys: Record<string, string> = {};
	for (const recipient of recipients) {
		const wrappingKey = await deriveWrappingKey(
			oneTimeKey.privateKey,
			await importPublicKey(recipient.jwk),
			"wrapKey",
		);
		const wrapped = await crypto.subtle.wrapKey(
			"raw",
			contentKey,
			wrappingKey,
			"AES-KW",
		);
		wrappedKeys[recipient.id] = toBase64(wrapped);
	}

	return {
		v: PAYLOAD_VERSION,
		epk: publicPart(await crypto.subtle.exportKey("jwk", oneTimeKey.publicKey)),
		iv: toBase64(iv),
		ct: toBase64(ciphertext),
		keys: wrappedKeys,
	};
}

/**
 * Decrypt a recommendation with this device's key. Returns null when it was
 * not encrypted for this device or has been tampered with.
 */
export async function decryptRecommendation(
	payload: EncryptedPayload,
	userId: string,
	parties: RecommendationParties,
): Promise<RecommendationContent | null> {
	try {
		if (payload?.v !== PAYLOAD_VERSION || !isPublicJwk(payload.epk)) {
			return null;
		}

		const device = await getLocalDeviceKey(userId);
		const wrapped = payload.keys?.[device.id];
		if (typeof wrapped !== "string") return null;

		const wrappingKey = await deriveWrappingKey(
			await importPrivateKey(device),
			await importPublicKey(payload.epk),
			"unwrapKey",
		);
		const contentKey = await crypto.subtle.unwrapKey(
			"raw",
			fromBase64(wrapped),
			wrappingKey,
			"AES-KW",
			"AES-GCM",
			false,
			["decrypt"],
		);
		const plaintext = await crypto.subtle.decrypt(
			{
				name: "AES-GCM",
				iv: fromBase64(payload.iv),
				additionalData: associatedData(parties),
			},
			contentKey,
			fromBase64(payload.ct),
		);

		const content = JSON.parse(decoder.decode(plaintext));
		if (typeof content?.url !== "string") return null;
		return {
			url: content.url,
			message: typeof content.message === "string" ? content.message : undefined,
		};
	} catch {
		return null;
	}
}
