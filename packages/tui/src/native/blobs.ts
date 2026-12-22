/**
 * Content-addressed blobs (image bytes) shared by both backends.
 *
 * A program registers bytes once and puts the returned id (the sha256 hex of
 * the bytes, as Tern names blobs) in an `image` node's `blob` prop or an
 * editor decoration. The native backend uploads each blob a terminal does not
 * hold before or alongside the frame that first references it; the terminal
 * backend reads the bytes back by id. Bytes stay until {@link releaseBlob}.
 *
 * A host that keeps blobs on disk installs {@link BlobFiles} ({@link setBlobFiles}):
 * a terminal that reads images from files (kitty `t=f`) is then sent paths
 * instead of the bytes.
 *
 * Reloadable blobs registered via {@link registerBlobLoader} hold zero bytes in
 * RAM until read and materialize through a bounded LRU byte cache, while direct
 * {@link registerBlob} entries remain pinned until explicit {@link releaseBlob}.
 */

import { LRUCache } from "@oh-my-pi/pi-utils/lru";

/** A registered blob. */
export interface BlobEntry {
	readonly bytes: Uint8Array;
	readonly mime: string;
}

/** Lazy reloadable source for a content-addressed blob. */
export interface BlobLoaderEntry {
	readonly mime: string;
	readonly load: () => Uint8Array | null;
}

/** Files holding blob bytes, for terminals that read images from disk. */
export interface BlobFiles {
	/**
	 * The canonical path (no symlinks) of a regular file holding exactly `bytes`, whose content
	 * address ({@link blobId}) is `id`: an existing one, or one written now. Null when none can be had.
	 */
	file(id: string, bytes: Uint8Array, mime: string): Promise<string | null>;
}

const BLOB_CACHE_MAX_BYTES = 16 * 1024 * 1024;
const BLOB_CACHE_MAX_ENTRY_BYTES = 8 * 1024 * 1024;
const BLOB_CACHE_MAX_ENTRIES = 512;

const byteCache = new LRUCache<string, BlobEntry>({
	max: BLOB_CACHE_MAX_ENTRIES,
	maxSize: BLOB_CACHE_MAX_BYTES,
	maxEntrySize: BLOB_CACHE_MAX_ENTRY_BYTES,
	sizeCalculation: entry => Math.max(1, entry.bytes.byteLength),
});

/** Non-reloadable blobs registered directly via registerBlob stay pinned until explicit releaseBlob. */
const pinnedBlobs = new Map<string, BlobEntry>();
/** Reloadable content-addressed stubs (zero retained bytes until read; materialized into byteCache LRU). */
const loaders = new Map<string, BlobLoaderEntry>();
let files: BlobFiles | null = null;

/** The content address of `bytes`: their sha256, hex. */
export function blobId(bytes: Uint8Array): string {
	return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

/** Register `bytes` and return their content address. Registering the same bytes again is a no-op. */
export function registerBlob(bytes: Uint8Array, mime: string): string {
	const id = blobId(bytes);
	if (!pinnedBlobs.has(id)) pinnedBlobs.set(id, { bytes, mime });
	return id;
}

/**
 * Register a reloadable blob loader under its content-addressed SHA-256 `id`.
 * Keeps zero bytes in RAM until {@link getBlob} is actually read.
 */
export function registerBlobLoader(id: string, mime: string, load: () => Uint8Array | null): string {
	if (!loaders.has(id)) {
		loaders.set(id, { mime, load });
	}
	return id;
}

/** Whether `id` can currently be served (from RAM or via a registered loader) without triggering a read. */
export function hasBlob(id: string): boolean {
	return pinnedBlobs.has(id) || byteCache.has(id) || loaders.has(id);
}

/** MIME type of registered blob `id` without triggering a lazy loader read. */
export function getBlobMime(id: string): string | undefined {
	return pinnedBlobs.get(id)?.mime ?? byteCache.peek(id)?.mime ?? loaders.get(id)?.mime;
}

/** Install (or with null remove) where blob bytes live as files. */
export function setBlobFiles(next: BlobFiles | null): void {
	files = next;
}

/** The installed {@link BlobFiles}, if any. */
export function blobFiles(): BlobFiles | null {
	return files;
}

/** The bytes registered under `id`, if any (reloading transparently from a registered loader if evicted). */
export function getBlob(id: string): BlobEntry | undefined {
	const pinned = pinnedBlobs.get(id);
	if (pinned) return pinned;
	const cached = byteCache.get(id);
	if (cached) return cached;
	const stub = loaders.get(id);
	if (!stub) return undefined;
	const bytes = stub.load();
	if (!bytes) return undefined;
	const entry: BlobEntry = { bytes, mime: stub.mime };
	if (bytes.byteLength <= BLOB_CACHE_MAX_ENTRY_BYTES) {
		byteCache.set(id, entry);
	}
	return entry;
}

/** Forget the bytes and loader of `id` (a terminal that loses the blob can no longer get it back). */
export function releaseBlob(id: string): void {
	pinnedBlobs.delete(id);
	byteCache.delete(id);
	loaders.delete(id);
}
