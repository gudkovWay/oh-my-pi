import { describe, expect, it } from "bun:test";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	attachLazyImageBlob,
	clonePreservingLazyImageBlobs,
	getLazyImageBlob,
	hasNonEmptyImageData,
	imageDataLength,
} from "@oh-my-pi/pi-ai/utils/blob-ref";
import { getBlob, registerBlob, releaseBlob } from "@oh-my-pi/pi-tui/native/blobs";
import {
	encodeCloseFrame,
	encodeHostFrame,
	encodeJsonFrame,
	HostFrameDecoder,
	TAG_ACCEPT,
	TAG_CLOSE,
	TAG_INPUT,
	TAG_OUTPUT,
} from "../src/host/protocol";
import { SocketTerminalBridge } from "../src/host/terminal-bridge";
import { BlobStore, createLazyImageBlobHandle } from "../src/session/blob-store";
import { resolveBlobRefsInEntries } from "../src/session/session-loader";
import { prepareEntryForPersistence } from "../src/session/session-persistence";
import type { FileEntry } from "../src/session/session-entries";

describe("host framing protocol", () => {
	it("decodes chunked and coalesced frames cleanly", () => {
		const f1 = encodeJsonFrame(TAG_ACCEPT, { epoch: 7 });
		const f2 = encodeHostFrame(TAG_INPUT, Buffer.from("hello world", "utf8"));
		const f3 = encodeCloseFrame(42);
		const combined = Buffer.concat([f1, f2, f3]);

		const decoder = new HostFrameDecoder();
		const out = [];
		// Feed 3 bytes at a time to exercise arbitrary TCP/Unix-socket split boundaries.
		for (let i = 0; i < combined.length; i += 3) {
			out.push(...decoder.push(combined.subarray(i, Math.min(combined.length, i + 3))));
		}

		expect(out).toHaveLength(3);
		expect(out[0]!.tag).toBe(TAG_ACCEPT);
		expect(JSON.parse(out[0]!.payload.toString("utf8"))).toEqual({ epoch: 7 });
		expect(out[1]!.tag).toBe(TAG_INPUT);
		expect(out[1]!.payload.toString("utf8")).toBe("hello world");
		expect(out[2]!.tag).toBe(TAG_CLOSE);
		expect(out[2]!.payload.readInt32BE(0)).toBe(42);
	});

	it("rejects frames exceeding the protocol size cap", () => {
		const bad = Buffer.alloc(5);
		bad[0] = TAG_OUTPUT;
		bad.writeUInt32BE(10 * 1024 * 1024, 1);
		const decoder = new HostFrameDecoder();
		expect(() => decoder.push(bad)).toThrow(/exceeds maximum/);
	});
});

describe("lazy HOT image blob handles (A3.3)", () => {
	it("preserves lazy handles across restore, persistence, and fork without eager base64 reads", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-lazy-img-"));
		try {
			const store = new BlobStore(tmpDir);
			// Minimal valid 1x1 PNG
			const png = Buffer.from(
				"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
				"base64",
			);
			const put = store.putSync(png, { extension: "png" });

			let fullReads = 0;
			const origGetSync = store.getSync.bind(store);
			store.getSync = (hash: string) => {
				fullReads++;
				return origGetSync(hash);
			};

			const entries: FileEntry[] = [
				{
					type: "session",
					version: 3,
					id: "s1",
					timestamp: "2026-01-01T00:00:00.000Z",
					cwd: tmpDir,
				},
				{
					type: "message",
					id: "m1",
					parentId: null,
					timestamp: "2026-01-01T00:00:01.000Z",
					message: {
						role: "user",
						content: [{ type: "image", data: put.ref, mimeType: "image/png" }],
						timestamp: 1,
					},
				},
			];

			await resolveBlobRefsInEntries(entries, store, { lazyImages: true });
			const img = (entries[1] as any).message.content[0];

			expect(fullReads).toBe(0);
			expect(getLazyImageBlob(img)?.hash).toBe(put.hash);
			expect(hasNonEmptyImageData(img)).toBe(true);
			expect(imageDataLength(img)).toBe(Math.ceil(png.length / 3) * 4);

			// Persistence projection emits ref without reading blob bytes.
			const persisted = prepareEntryForPersistence(entries[1]!, store);
			expect((persisted as any).message.content[0].data).toBe(put.ref);
			expect(fullReads).toBe(0);

			// Fork clone preserves lazy handle without reading blob bytes.
			const cloned = clonePreservingLazyImageBlobs(entries);
			const clonedImg = (cloned[1] as any).message.content[0];
			expect(getLazyImageBlob(clonedImg)?.hash).toBe(put.hash);
			expect(fullReads).toBe(0);

			// Explicit access materializes the exact base64 string on demand.
			expect(img.data).toBe(png.toString("base64"));
			expect(fullReads).toBe(1);

			// Assigning a new value detaches the lazy handle without reading the old blob.
			const block: Record<string, unknown> = { type: "image", mimeType: "image/png", data: "" };
			const handle = createLazyImageBlobHandle(store, put.ref)!;
			expect(attachLazyImageBlob(block, handle)).toBe(true);
			block.data = "AAAA";
			expect(getLazyImageBlob(block)).toBeUndefined();
			expect(block.data).toBe("AAAA");
			expect(fullReads).toBe(1);
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("never corrupts a destination store with empty bytes if a lazy source blob disappears", async () => {
		const srcDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-lazy-src-"));
		const dstDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-lazy-dst-"));
		try {
			const srcStore = new BlobStore(srcDir);
			const dstStore = new BlobStore(dstDir);
			const png = Buffer.from(
				"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
				"base64",
			);
			const put = srcStore.putSync(png, { extension: "png" });
			// Destination store already has an intact copy of the same content-addressed blob.
			dstStore.putSync(png, { extension: "png" });

			const entries: FileEntry[] = [
				{
					type: "message",
					id: "m1",
					parentId: null,
					timestamp: "2026-01-01T00:00:01.000Z",
					message: {
						role: "user",
						content: [{ type: "image", data: put.ref, mimeType: "image/png" }],
						timestamp: 1,
					},
				},
			];
			await resolveBlobRefsInEntries(entries, srcStore, { lazyImages: true });
			// Delete the source blob file from disk after handle creation.
			for (const name of fs.readdirSync(srcDir)) {
				fs.rmSync(path.join(srcDir, name), { recursive: true, force: true });
			}

			prepareEntryForPersistence(entries[0]!, dstStore);
			// Destination copy MUST stay intact, not overwritten by a 0-byte Buffer.
			expect(dstStore.getSync(put.hash)).toEqual(png);
		} finally {
			fs.rmSync(srcDir, { recursive: true, force: true });
			fs.rmSync(dstDir, { recursive: true, force: true });
		}
	});
});

describe("SocketTerminalBridge & native blob durability", () => {
	it("invokes onDrain callbacks once and buffers pre-subscribe stdin", () => {
		const fakeSocket = Object.assign(new EventEmitter(), {
			destroyed: false,
			writable: true,
			writableNeedDrain: false,
			writableLength: 0,
			write: () => true,
			end: () => {},
		});
		const bridge = new SocketTerminalBridge(fakeSocket as any, 80, 24, { TERM: "xterm-256color" });
		const sink = bridge.driverOptions.sink!;
		// Create backlog > LOW_WATERMARK_BYTES (32 KiB)
		sink.write("x".repeat(40 * 1024));
		let calls = 0;
		sink.onDrain(() => {
			calls++;
		});
		expect(calls).toBe(0);
		bridge.pushAck(20 * 1024);
		expect(calls).toBe(1);
		// Subsequent ACKs must NOT re-invoke the already-drained one-shot listener.
		bridge.pushAck(20 * 1024);
		expect(calls).toBe(1);

		// Early input before stdin listener attaches is buffered and delivered in order.
		bridge.pushInput(Buffer.from("abc", "utf8"));
		const chunks: string[] = [];
		bridge.driverOptions.stdin!.on("data", (buf: Buffer) => chunks.push(buf.toString("utf8")));
		expect(chunks).toEqual(["abc"]);
	});

	it("does not evict non-loader registerBlob entries under LRU pressure", () => {
		const ids: string[] = [];
		try {
			// Register 3 distinct 6 MiB non-loader blobs (> 16 MiB LRU cap)
			for (let i = 0; i < 3; i++) {
				const buf = new Uint8Array(6 * 1024 * 1024);
				buf[0] = i + 1;
				ids.push(registerBlob(buf, "image/png"));
			}
			for (const id of ids) {
				expect(getBlob(id)?.bytes.byteLength).toBe(6 * 1024 * 1024);
			}
		} finally {
			for (const id of ids) releaseBlob(id);
		}
	});

	it("reloads updated global config.yml on disk before cloneForCwd", async () => {
		const { Settings } = await import("../src/config/settings");
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-host-settings-"));
		const agentDir = path.join(tmpDir, "agent");
		const cwdDir = path.join(tmpDir, "work");
		fs.mkdirSync(agentDir, { recursive: true });
		fs.mkdirSync(cwdDir, { recursive: true });
		const cfgPath = path.join(agentDir, "config.yml");
		try {
			fs.writeFileSync(cfgPath, "modelRoles:\n  default: openai-codex/gpt-6.3-astra:high\n", "utf8");
			const base = await Settings.loadIsolated({ agentDir, cwd: tmpDir });
			expect(base.getModelRole("default")).toBe("openai-codex/gpt-6.3-astra:high");

			fs.writeFileSync(cfgPath, "modelRoles:\n  default: openai-codex/gpt-6.3-astra:medium\n", "utf8");
			await base.reloadFromDisk();
			const cloned = await base.cloneForCwd(cwdDir);
			expect(cloned.getModelRole("default")).toBe("openai-codex/gpt-6.3-astra:medium");
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("accepts Tern hosted flags and wires appendSystemPrompt, serviceTier, and noPrewalk", async () => {
		const { validateHostedLaunch, resolveHostedSessionArgs } = await import("../src/host/server");
		const { HOST_PROTOCOL_VERSION } = await import("../src/host/protocol");
		const ternPrompt = "You are running inside Tern, a terminal multiplexer.";
		const res = validateHostedLaunch({
			v: HOST_PROTOCOL_VERSION,
			cwd: os.tmpdir(),
			cols: 120,
			rows: 40,
			args: [
				"--append-system-prompt",
				ternPrompt,
				"--model=openai-codex/gpt-6.3-astra",
				"--thinking=high",
				"--service-tier=none",
				"--no-prewalk",
			],
			env: {},
		});
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		const sessionArgs = await resolveHostedSessionArgs(res.launch.parsed, res.launch.cwd);
		expect(sessionArgs.modelPattern).toBe("openai-codex/gpt-6.3-astra");
		expect(sessionArgs.thinkingLevel).toBe("high");
		expect(sessionArgs.openAIServiceTier).toBeNull();
		expect(sessionArgs.appendSystemPrompt).toBe(ternPrompt);
		expect(sessionArgs.suppressAutoPrewalk).toBe(true);

		const rejected = validateHostedLaunch({
			v: HOST_PROTOCOL_VERSION,
			cwd: os.tmpdir(),
			cols: 120,
			rows: 40,
			args: ["--no-tools"],
			env: {},
		});
		expect(rejected.ok).toBe(false);
	});
});
