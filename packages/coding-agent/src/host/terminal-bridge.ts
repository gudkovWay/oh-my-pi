import { EventEmitter } from "node:events";
import type * as net from "node:net";
import type { TerminalDriverOptions } from "@oh-my-pi/pi-tui/driver/index";
import type { StreamSink } from "@oh-my-pi/pi-tui/driver/output/sink";
import type { ProcessEvents, TtyInput, TtyOutput } from "@oh-my-pi/pi-tui/driver/process/terminal-input";
import {
	encodeCloseFrame,
	encodeHostFrame,
	HOST_OUTPUT_CHUNK_BYTES,
	TAG_OUTPUT,
	TAG_RAW_MODE,
} from "./protocol";

const LOW_WATERMARK_BYTES = 32 * 1024;
const MAX_PRESUBSCRIBE_INPUT_BYTES = 64 * 1024;
const FLUSH_TIMEOUT_MS = 2000;

/**
 * Per-attachment terminal bridge over a Unix domain socket.
 * Implements `StreamSink`, `TtyInput`, `TtyOutput`, and `ProcessEvents` so
 * `ProcessTerminalDriver`, `TermBackend`, and `NativeBackend` (TSP) run
 * unchanged per client inside a shared multi-session host process.
 */
export class SocketTerminalBridge {
	readonly #socket: net.Socket;
	readonly #stdin = new EventEmitter();
	readonly #stdout = new EventEmitter();
	readonly #events = new EventEmitter();
	readonly #drainListeners: Array<() => void> = [];
	readonly #flushListeners: Array<() => void> = [];
	readonly #signalListeners = new Set<(sig: number) => void>();
	readonly #bufferedInput: Buffer[] = [];
	#bufferedInputBytes = 0;
	#columns: number;
	#rows: number;
	#isRaw = false;
	#pendingBytes = 0;
	#closed = false;

	readonly driverOptions: TerminalDriverOptions;

	constructor(socket: net.Socket, cols: number, rows: number, env: Readonly<Record<string, string>>) {
		this.#socket = socket;
		this.#columns = Math.max(1, cols || 80);
		this.#rows = Math.max(1, rows || 24);

		const self = this;
		const stdin: TtyInput = {
			isTTY: true,
			get isRaw() {
				return self.#isRaw;
			},
			setRawMode(mode: boolean) {
				if (self.#isRaw === mode || self.#closed) return;
				self.#isRaw = mode;
				self.#writeSocket(encodeHostFrame(TAG_RAW_MODE, Uint8Array.of(mode ? 1 : 0)));
			},
			on(event: "data" | "end" | "close" | "error", listener: (...args: any[]) => void) {
				self.#stdin.on(event, listener);
				if (event === "data" && self.#bufferedInput.length > 0) {
					const queued = self.#bufferedInput.splice(0, self.#bufferedInput.length);
					self.#bufferedInputBytes = 0;
					for (const chunk of queued) self.#stdin.emit("data", chunk);
				}
				return stdin;
			},
			off(event: "data" | "end" | "close" | "error", listener: (...args: any[]) => void) {
				self.#stdin.off(event, listener);
				return stdin;
			},
			resume() {
				return stdin;
			},
			pause() {
				return stdin;
			},
		};

		const stdout: TtyOutput = {
			get columns() {
				return self.#columns;
			},
			get rows() {
				return self.#rows;
			},
			on(event: "resize", listener: () => void) {
				self.#stdout.on(event, listener);
				return stdout;
			},
			off(event: "resize", listener: () => void) {
				self.#stdout.off(event, listener);
				return stdout;
			},
		};

		const events: ProcessEvents = {
			on(event: "SIGWINCH" | "exit", listener: () => void) {
				self.#events.on(event, listener);
				return events;
			},
			off(event: "SIGWINCH" | "exit", listener: () => void) {
				self.#events.off(event, listener);
				return events;
			},
		};

		const sink: StreamSink = {
			write(data: string) {
				if (self.#closed || data.length === 0) return;
				const bytes = Buffer.from(data, "utf8");
				for (let off = 0; off < bytes.length; off += HOST_OUTPUT_CHUNK_BYTES) {
					const slice = bytes.subarray(off, Math.min(bytes.length, off + HOST_OUTPUT_CHUNK_BYTES));
					self.#pendingBytes += slice.byteLength;
					self.#writeSocket(encodeHostFrame(TAG_OUTPUT, slice));
				}
			},
			flush(): Promise<void> {
				if (self.#closed || self.#socket.destroyed) return Promise.resolve();
				if (!self.#socket.writableNeedDrain && self.#pendingBytes === 0) return Promise.resolve();
				return new Promise<void>(resolve => {
					let settled = false;
					const finish = (): void => {
						if (settled) return;
						settled = true;
						clearTimeout(timer);
						self.#socket.off("drain", check);
						self.#socket.off("close", finish);
						self.#socket.off("error", finish);
						resolve();
					};
					const check = (): void => {
						if (self.#closed || self.#socket.destroyed || (!self.#socket.writableNeedDrain && self.#pendingBytes === 0)) {
							finish();
						}
					};
					const timer = setTimeout(finish, FLUSH_TIMEOUT_MS);
					timer.unref?.();
					self.#flushListeners.push(check);
					self.#socket.on("drain", check);
					self.#socket.once("close", finish);
					self.#socket.once("error", finish);
				});
			},
			pending(): number {
				return self.#pendingBytes + self.#socket.writableLength;
			},
			onDrain(listener: () => void): void {
				// StreamSink.onDrain contract: one-shot callback, invoked immediately when backlog is clear.
				if (self.#closed || (!self.#socket.writableNeedDrain && self.#pendingBytes <= LOW_WATERMARK_BYTES)) {
					listener();
					return;
				}
				self.#drainListeners.push(listener);
			},
		};

		this.#socket.on("drain", () => {
			if (this.#pendingBytes <= LOW_WATERMARK_BYTES) {
				this.#notifyDrain();
			}
			if (this.#pendingBytes === 0) {
				this.#notifyFlush();
			}
		});

		this.driverOptions = {
			sink,
			stdin,
			stdout,
			events,
			env: { ...env },
			hosted: true,
		};
	}

	onSignal(listener: (sig: number) => void): () => void {
		this.#signalListeners.add(listener);
		return () => {
			this.#signalListeners.delete(listener);
		};
	}

	pushInput(bytes: Buffer): void {
		if (this.#closed || bytes.byteLength === 0) return;
		if (this.#stdin.listenerCount("data") === 0) {
			if (this.#bufferedInputBytes + bytes.byteLength <= MAX_PRESUBSCRIBE_INPUT_BYTES) {
				this.#bufferedInput.push(Buffer.from(bytes));
				this.#bufferedInputBytes += bytes.byteLength;
			}
			return;
		}
		this.#stdin.emit("data", bytes);
	}

	pushResize(cols: number, rows: number): void {
		if (this.#closed) return;
		const nextCols = Math.max(1, cols);
		const nextRows = Math.max(1, rows);
		if (nextCols === this.#columns && nextRows === this.#rows) return;
		this.#columns = nextCols;
		this.#rows = nextRows;
		this.#stdout.emit("resize");
		this.#events.emit("SIGWINCH");
	}

	pushAck(bytesWritten: number): void {
		if (bytesWritten <= 0) return;
		const prev = this.#pendingBytes;
		this.#pendingBytes = Math.max(0, this.#pendingBytes - bytesWritten);
		if (prev > 0 && !this.#socket.writableNeedDrain && this.#pendingBytes <= LOW_WATERMARK_BYTES) {
			this.#notifyDrain();
		}
		if (this.#pendingBytes === 0 && !this.#socket.writableNeedDrain) {
			this.#notifyFlush();
		}
	}

	pushSignal(sig: number): void {
		for (const listener of Array.from(this.#signalListeners)) {
			listener(sig);
		}
	}

	pushDisconnect(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#bufferedInput.length = 0;
		this.#bufferedInputBytes = 0;
		this.#notifyDrain();
		this.#notifyFlush();
		this.#stdin.emit("end");
		this.#stdin.emit("close");
	}

	close(exitCode = 0): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#bufferedInput.length = 0;
		this.#bufferedInputBytes = 0;
		this.#notifyDrain();
		this.#notifyFlush();
		try {
			if (!this.#socket.destroyed && this.#socket.writable) {
				this.#socket.end(encodeCloseFrame(exitCode));
			}
		} catch {
			// Ignore write errors on already-closed peer sockets.
		}
		this.#stdin.emit("close");
	}

	#writeSocket(frame: Buffer): void {
		if (this.#closed || this.#socket.destroyed || !this.#socket.writable) return;
		try {
			this.#socket.write(frame);
		} catch {
			this.pushDisconnect();
		}
	}

	#notifyDrain(): void {
		if (this.#drainListeners.length === 0) return;
		const listeners = this.#drainListeners.splice(0, this.#drainListeners.length);
		for (const listener of listeners) {
			listener();
		}
	}

	#notifyFlush(): void {
		if (this.#flushListeners.length === 0) return;
		const listeners = this.#flushListeners.splice(0, this.#flushListeners.length);
		for (const listener of listeners) {
			listener();
		}
	}
}
