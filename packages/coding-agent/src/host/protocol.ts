/**
 * Binary framing protocol between thin Rust PTY client (`omp-client`) and the
 * shared multi-session OMP host (`omp host-serve`).
 *
 * Frame layout: `[u8 tag][u32 big-endian payload_len][payload bytes]`
 */

export const HOST_PROTOCOL_VERSION = 1;
export const HOST_MAX_FRAME_LEN = 4 * 1024 * 1024;
export const HOST_OUTPUT_CHUNK_BYTES = 64 * 1024;

export const TAG_HELLO = 0x01;
export const TAG_ACCEPT = 0x02;
export const TAG_REJECT = 0x03;
export const TAG_INPUT = 0x04;
export const TAG_OUTPUT = 0x05;
export const TAG_RESIZE = 0x06;
export const TAG_RAW_MODE = 0x07;
export const TAG_ACK = 0x08;
export const TAG_SIGNAL = 0x09;
export const TAG_CLOSE = 0x0a;

export interface HostHelloPayload {
	readonly v: number;
	readonly cwd: string;
	readonly cols: number;
	readonly rows: number;
	readonly args: readonly string[];
	readonly env: Readonly<Record<string, string>>;
}

export interface DecodedHostFrame {
	readonly tag: number;
	readonly payload: Buffer;
}

/** Encode one length-prefixed binary frame. */
export function encodeHostFrame(tag: number, payload: Uint8Array | Buffer): Buffer {
	const frame = Buffer.allocUnsafe(5 + payload.byteLength);
	frame[0] = tag;
	frame.writeUInt32BE(payload.byteLength, 1);
	if (payload.byteLength > 0) {
		frame.set(payload, 5);
	}
	return frame;
}

export function encodeJsonFrame(tag: number, value: unknown): Buffer {
	return encodeHostFrame(tag, Buffer.from(JSON.stringify(value), "utf8"));
}

export function encodeCloseFrame(exitCode: number): Buffer {
	const payload = Buffer.allocUnsafe(4);
	payload.writeInt32BE(exitCode, 0);
	return encodeHostFrame(TAG_CLOSE, payload);
}

/** Incremental streaming frame decoder over a Unix domain socket. */
export class HostFrameDecoder {
	#buf: Buffer = Buffer.alloc(0);

	push(chunk: Buffer): DecodedHostFrame[] {
		this.#buf = this.#buf.length === 0 ? chunk : Buffer.concat([this.#buf, chunk]);
		const frames: DecodedHostFrame[] = [];
		let offset = 0;
		while (this.#buf.length - offset >= 5) {
			const tag = this.#buf[offset]!;
			const len = this.#buf.readUInt32BE(offset + 1);
			if (len > HOST_MAX_FRAME_LEN) {
				throw new Error(`Host protocol frame length ${len} exceeds maximum ${HOST_MAX_FRAME_LEN}`);
			}
			if (this.#buf.length - offset < 5 + len) break;
			const payload = Buffer.from(this.#buf.subarray(offset + 5, offset + 5 + len));
			frames.push({ tag, payload });
			offset += 5 + len;
		}
		if (offset > 0) {
			this.#buf = offset === this.#buf.length ? Buffer.alloc(0) : this.#buf.subarray(offset);
		}
		return frames;
	}
}
