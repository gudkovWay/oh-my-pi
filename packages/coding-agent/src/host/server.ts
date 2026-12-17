import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { logger, VERSION } from "@oh-my-pi/pi-utils";
import { type Args, parseArgs } from "../cli/args";
import { serviceTierSettingToTier } from "../config/service-tier";
import { Settings } from "../config/settings";
import { resolvePromptInput } from "../system-prompt";
import {
	cfgAutocompleteMaxVisible,
	cfgComposerShape,
	cfgShowHardwareCursor,
	cfgStartupQuiet,
	cfgTuiImeSafeCursor,
	cfgTuiVimMode,
} from "../modes/settings";
import { AppFrame } from "../modes/interactive/frame";
import { InteractiveMode } from "../modes/interactive-mode";
import { AgentRegistry, createAgentSession } from "../sdk";
import { SessionManager } from "../session/session-manager";
import { initTheme } from "../ui/theme/service";
import { EventBus } from "../utils/event-bus";
import {
	encodeJsonFrame,
	HOST_PROTOCOL_VERSION,
	HostFrameDecoder,
	type HostHelloPayload,
	TAG_ACCEPT,
	TAG_ACK,
	TAG_HELLO,
	TAG_INPUT,
	TAG_REJECT,
	TAG_RESIZE,
	TAG_SIGNAL,
} from "./protocol";
import { SocketTerminalBridge } from "./terminal-bridge";

/**
 * Strict fail-closed whitelist of CLI keys that the shared host faithfully executes.
 * Any other flag (e.g. --profile, --no-tools, --tools, --goal, --print, --mode,
 * --extension, positional prompts, unknown flags) is rejected BEFORE TAG_ACCEPT so
 * `omp-client` falls back cleanly to an isolated standalone `omp` process.
 */
const ALLOWED_HOSTED_ARG_KEYS = new Set<string>([
	"noSession",
	"model",
	"thinking",
	"serviceTier",
	"appendSystemPrompt",
	"noPrewalk",
	"continue",
	"resume",
	"restore",
	"messages",
	"fileArgs",
	"unknownFlags",
	"unrecognizedFlags",
	"invalidFlagValues",
]);

function canonicalizeSessionPath(filePath: string): string {
	const resolved = path.resolve(filePath);
	try {
		return fs.realpathSync(resolved);
	} catch {
		return resolved;
	}
}

interface ValidatedHostedLaunch {
	readonly parsed: Args;
	readonly cwd: string;
	readonly resumeFilePath?: string;
}

/** Validate HELLO payload & CLI args strictly BEFORE sending TAG_ACCEPT. */
export function validateHostedLaunch(
	hello: HostHelloPayload,
): { ok: true; launch: ValidatedHostedLaunch } | { ok: false; reason: string } {
	if (hello.v !== HOST_PROTOCOL_VERSION) {
		return { ok: false, reason: `protocol version mismatch (${hello.v} != ${HOST_PROTOCOL_VERSION})` };
	}
	let parsed: Args;
	try {
		parsed = parseArgs(Array.from(hello.args));
	} catch (error) {
		return { ok: false, reason: `parseArgs error: ${error instanceof Error ? error.message : String(error)}` };
	}
	if (parsed.messages.length > 0 || parsed.fileArgs.length > 0) {
		return { ok: false, reason: "initial prompt or file args require isolated CLI" };
	}
	if (parsed.unknownFlags.size > 0 || parsed.unrecognizedFlags.length > 0 || parsed.invalidFlagValues.length > 0) {
		return { ok: false, reason: "extension or unrecognized flags require isolated CLI" };
	}
	for (const [key, value] of Object.entries(parsed)) {
		if (ALLOWED_HOSTED_ARG_KEYS.has(key)) continue;
		if (value !== undefined && value !== false) {
			return { ok: false, reason: `unsupported hosted flag: ${key}` };
		}
	}
	const cwd = path.resolve(hello.cwd || process.cwd());
	let resumeFilePath: string | undefined;
	if (parsed.resume !== undefined) {
		if (typeof parsed.resume !== "string" || parsed.resume.length === 0) {
			return { ok: false, reason: "interactive session picker (--resume without path) requires isolated CLI" };
		}
		const candidate = path.resolve(cwd, parsed.resume);
		try {
			if (!fs.statSync(candidate).isFile()) {
				return { ok: false, reason: "resume target is not a file" };
			}
		} catch {
			return { ok: false, reason: "resume target is not a local file path (may be a session ID prefix)" };
		}
		resumeFilePath = canonicalizeSessionPath(candidate);
	} else if (parsed.restore) {
		return { ok: false, reason: "--restore without explicit session file requires isolated CLI" };
	}
	return { ok: true, launch: { parsed, cwd, resumeFilePath } };
}

interface HostedConnection {
	readonly id: number;
	dispose: () => Promise<void>;
}

export async function resolveHostedSessionArgs(
	parsed: Args,
	sessionCwd: string,
): Promise<{
	modelPattern?: string;
	thinkingLevel?: Args["thinking"];
	openAIServiceTier?: ReturnType<typeof serviceTierSettingToTier> | null;
	appendSystemPrompt?: string;
	suppressAutoPrewalk?: boolean;
}> {
	let appendSystemPrompt: string | undefined;
	if (parsed.appendSystemPrompt) {
		let source = parsed.appendSystemPrompt;
		if (!source.includes("\n") && !path.isAbsolute(source)) {
			const candidate = path.resolve(sessionCwd, source);
			try {
				if (fs.statSync(candidate).isFile()) source = candidate;
			} catch {}
		}
		appendSystemPrompt = await resolvePromptInput(source, "append system prompt", { expandAtImports: true });
	}
	return {
		...(parsed.model ? { modelPattern: parsed.model } : {}),
		...(parsed.thinking ? { thinkingLevel: parsed.thinking } : {}),
		...(parsed.serviceTier !== undefined
			? { openAIServiceTier: serviceTierSettingToTier(parsed.serviceTier) ?? null }
			: {}),
		...(appendSystemPrompt ? { appendSystemPrompt } : {}),
		...(parsed.noPrewalk ? { suppressAutoPrewalk: true } : {}),
	};
}

/**
 * Shared multi-session OMP host server.
 * Hosts multiple interactive `InteractiveMode` + `AgentSession` actors inside
 * one Bun VM over per-client Unix sockets, sharing immutable runtime/bytecode,
 * model catalog, rules, and theme while isolating each client's terminal I/O,
 * session manager, event bus, agent registry, cwd, and lifecycle.
 */
export async function runHostServer(argv: string[]): Promise<void> {
	let socketPath = "";
	let idleExitMs = 0;
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === "--socket" && argv[i + 1]) {
			socketPath = argv[++i]!;
		} else if (argv[i] === "--idle-exit-ms" && argv[i + 1]) {
			idleExitMs = Number(argv[++i]) || 0;
		}
	}
	if (!socketPath) {
		const runtimeDir = process.env.XDG_RUNTIME_DIR || `/tmp/omp-runtime-${process.getuid?.() ?? 0}`;
		socketPath = path.join(runtimeDir, "omp-host.sock");
	}

	fs.mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
	try {
		fs.unlinkSync(socketPath);
	} catch {}

	// Initialize shared base settings & theme once per host VM.
	const baseSettings = await Settings.init();
	initTheme();

	let gcTimer: ReturnType<typeof setTimeout> | undefined;
	const scheduleHostGc = (): void => {
		if (gcTimer) clearTimeout(gcTimer);
		gcTimer = setTimeout(() => {
			gcTimer = undefined;
			Bun.gc(true);
		}, 400);
		gcTimer.unref?.();
	};

	// Limit concurrent heavy session boots to 2 so simultaneous multi-tab launches
	// avoid compounding mimalloc arena spikes while keeping startup latency fast.
	const MAX_CONCURRENT_BOOTS = 2;
	let booting = 0;
	const bootWaiters: Array<() => void> = [];
	const acquireBootSlot = async (): Promise<void> => {
		if (booting < MAX_CONCURRENT_BOOTS) {
			booting++;
			return;
		}
		await new Promise<void>(resolve => bootWaiters.push(resolve));
		booting++;
	};
	const releaseBootSlot = (): void => {
		booting = Math.max(0, booting - 1);
		bootWaiters.shift()?.();
	};

	// Prevent two hosted actors inside the same PID from opening the same journal file concurrently.
	const claimedSessionPaths = new Set<string>();

	const active = new Map<number, HostedConnection>();
	let nextConnId = 1;
	let shuttingDown = false;
	let idleTimer: ReturnType<typeof setTimeout> | undefined;

	const clearIdleTimer = (): void => {
		if (idleTimer) {
			clearTimeout(idleTimer);
			idleTimer = undefined;
		}
	};

	const scheduleIdleCheck = (): void => {
		clearIdleTimer();
		if (idleExitMs > 0 && active.size === 0 && !shuttingDown) {
			idleTimer = setTimeout(() => {
				if (active.size === 0) void shutdownHost();
			}, idleExitMs);
			idleTimer.unref?.();
		}
	};

	const server = net.createServer(socket => {
		const connId = nextConnId++;
		clearIdleTimer();
		const decoder = new HostFrameDecoder();
		let bridge: SocketTerminalBridge | undefined;
		let started = false;
		let disposed = false;
		let claimedPath: string | undefined;
		let modeRef: InteractiveMode | undefined;
		let sessionDispose: (() => Promise<void>) | undefined;

		const cleanup = async (exitCode = 0): Promise<void> => {
			if (disposed) return;
			disposed = true;
			active.delete(connId);
			try {
				try {
					await modeRef?.stop();
				} catch {}
				try {
					await sessionDispose?.();
				} catch {}
			} finally {
				if (claimedPath) {
					claimedSessionPaths.delete(claimedPath);
					claimedPath = undefined;
				}
			}
			bridge?.close(exitCode);
			// Allow TAG_CLOSE to flush to the peer before forcing socket teardown.
			if (!socket.destroyed) {
				const timer = setTimeout(() => {
					if (!socket.destroyed) socket.destroy();
				}, 150);
				timer.unref?.();
			}
			// Encourage JSC to reclaim per-session allocations when a tab closes.
			setTimeout(() => Bun.gc(false), 50).unref?.();
			scheduleIdleCheck();
		};

		active.set(connId, { id: connId, dispose: () => cleanup(0) });

		const handleHello = async (hello: HostHelloPayload): Promise<void> => {
			const validation = validateHostedLaunch(hello);
			if (!validation.ok) {
				socket.end(encodeJsonFrame(TAG_REJECT, { reason: validation.reason }));
				active.delete(connId);
				return;
			}
			const { parsed, cwd, resumeFilePath } = validation.launch;

			// Reserve the session file path BEFORE TAG_ACCEPT so two concurrent clients cannot
			// become dual writers of the same journal inside one host PID.
			if (resumeFilePath) {
				if (claimedSessionPaths.has(resumeFilePath)) {
					socket.end(encodeJsonFrame(TAG_REJECT, { reason: "session file already open in host" }));
					active.delete(connId);
					return;
				}
				claimedSessionPaths.add(resumeFilePath);
				claimedPath = resumeFilePath;
			}

			// Accept before creating heavy resources so the client enters proxy mode cleanly.
			socket.write(encodeJsonFrame(TAG_ACCEPT, { epoch: connId }));
			bridge = new SocketTerminalBridge(socket, hello.cols, hello.rows, hello.env);
			bridge.onSignal(() => {
				void cleanup(0);
			});

			if (disposed) {
				await cleanup(0);
				return;
			}
			await acquireBootSlot();
			try {
				if (disposed) return;
				const eventBus = new EventBus();
				const subagentEventBus = new EventBus();
				const agentRegistry = new AgentRegistry();

				let sessionManager: SessionManager;
				let resuming = false;
				if (parsed.noSession) {
					sessionManager = SessionManager.inMemory(cwd);
				} else if (parsed.restore && resumeFilePath) {
					sessionManager = await SessionManager.open(resumeFilePath, undefined, undefined, {
						initialCwd: cwd,
						throwIfMissing: true,
					});
					resuming = true;
				} else if (resumeFilePath) {
					sessionManager = await SessionManager.open(resumeFilePath, undefined, undefined, {
						initialCwd: cwd,
					});
					resuming = true;
				} else if (parsed.continue) {
					sessionManager = await SessionManager.continueRecent(cwd);
					resuming = true;
				} else {
					sessionManager = SessionManager.create(cwd);
				}

				const actualFile = sessionManager.getSessionFile();
				if (actualFile) {
					const actualCanon = canonicalizeSessionPath(actualFile);
					if (actualCanon !== claimedPath) {
						if (claimedSessionPaths.has(actualCanon)) {
							throw new Error(`Session file "${actualCanon}" is already open in another hosted tab.`);
						}
						if (claimedPath) claimedSessionPaths.delete(claimedPath);
						claimedSessionPaths.add(actualCanon);
						claimedPath = actualCanon;
					}
				}

				const sessionCwd = sessionManager.getCwd();
				try {
					await baseSettings.reloadFromDisk();
				} catch (err) {
					logger.warn("host-serve: failed to reload global settings from disk; keeping previous layer", {
						err: err instanceof Error ? err.message : String(err),
					});
				}
				const sessionSettings = await baseSettings.cloneForCwd(sessionCwd);
				const hostedArgs = await resolveHostedSessionArgs(parsed, sessionCwd);
				const result = await createAgentSession({
					cwd: sessionCwd,
					settings: sessionSettings,
					sessionManager,
					eventBus,
					subagentEventBus,
					agentRegistry,
					bindProcessState: false,
					hasUI: true,
					tuiTranscript: true,
					...hostedArgs,
				});

				if (disposed) {
					await result.session.dispose();
					return;
				}
				sessionDispose = () => result.session.dispose();

				const frame = new AppFrame({
					version: VERSION,
					shape: cfgComposerShape.get(sessionSettings),
					quiet: cfgStartupQuiet.get(sessionSettings),
					intro: !resuming,
					vim: cfgTuiVimMode.get(sessionSettings),
					autocompleteMaxVisible: cfgAutocompleteMaxVisible.get(sessionSettings),
					hardwareCursor: cfgShowHardwareCursor.get(sessionSettings),
					imeSafeCursor: cfgTuiImeSafeCursor.get(sessionSettings),
					terminal: {
						driver: bridge.driverOptions,
					},
				});

				const mode = new InteractiveMode(
					result.session,
					VERSION,
					result.setToolUIContext,
					result.lspServers,
					result.mcpManager,
					eventBus,
					frame,
					subagentEventBus,
				);
				modeRef = mode;
				mode.setAgentRegistry(agentRegistry);
				mode.setHostExitHandler(async code => {
					await cleanup(code);
				});

				await mode.init({
					suppressWelcomeIntro: resuming,
					clearInitialTerminalHistory: true,
					autoStartCollab: false,
				});
				if (disposed) {
					await cleanup(0);
					return;
				}
				await mode.renderInitialMessages({ preserveExistingChat: true });
				if (parsed.restore) {
					try {
						const { restoreSession } = await import("../task/restore");
						const { turn, subagents } = await restoreSession(result.session, { eventBus, subagentEventBus });
						const agents = subagents.length === 1 ? "1 subagent" : `${subagents.length} subagents`;
						mode.showStatus(
							turn && subagents.length > 0
								? `Restored: going on with the interrupted turn and ${agents}.`
								: turn
									? "Restored: going on with the interrupted turn."
									: subagents.length > 0
										? `Restored: ${agents} going on with their interrupted turns.`
										: "Restored: nothing was left unfinished.",
						);
					} catch (restoreErr) {
						mode.showError(restoreErr instanceof Error ? restoreErr.message : String(restoreErr));
					}
				}
				mode.settleStartupRun();
				scheduleHostGc();
			} catch (error) {
				logger.warn("Hosted OMP session failed", {
					connId,
					error: error instanceof Error ? error.message : String(error),
				});
				await cleanup(1);
			} finally {
				releaseBootSlot();
			}
		};

		socket.on("data", chunk => {
			let frames;
			try {
				frames = decoder.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
			} catch {
				void cleanup(1);
				return;
			}
			for (const frame of frames) {
				if (!started) {
					if (frame.tag !== TAG_HELLO) {
						socket.end(encodeJsonFrame(TAG_REJECT, { reason: "expected HELLO frame" }));
						void cleanup(1);
						return;
					}
					started = true;
					try {
						const hello = JSON.parse(frame.payload.toString("utf8")) as HostHelloPayload;
						void handleHello(hello).catch(error => {
							logger.warn("Hosted OMP handshake error", {
								connId,
								error: error instanceof Error ? error.message : String(error),
							});
							void cleanup(1);
						});
					} catch {
						socket.end(encodeJsonFrame(TAG_REJECT, { reason: "invalid HELLO JSON" }));
						void cleanup(1);
						return;
					}
					continue;
				}
				if (!bridge) continue;
				switch (frame.tag) {
					case TAG_INPUT:
						bridge.pushInput(frame.payload);
						break;
					case TAG_RESIZE:
						if (frame.payload.byteLength >= 4) {
							bridge.pushResize(frame.payload.readUInt16BE(0), frame.payload.readUInt16BE(2));
						}
						break;
					case TAG_ACK:
						if (frame.payload.byteLength >= 4) {
							bridge.pushAck(frame.payload.readUInt32BE(0));
						}
						break;
					case TAG_SIGNAL:
						if (frame.payload.byteLength >= 1) {
							bridge.pushSignal(frame.payload[0]!);
						}
						break;
				}
			}
		});

		socket.on("close", () => {
			bridge?.pushDisconnect();
			void cleanup(0);
		});
		socket.on("error", () => {
			bridge?.pushDisconnect();
			void cleanup(1);
		});
	});

	const shutdownHost = async (): Promise<void> => {
		if (shuttingDown) return;
		shuttingDown = true;
		clearIdleTimer();
		server.close();
		await Promise.allSettled(Array.from(active.values()).map(conn => conn.dispose()));
		try {
			fs.unlinkSync(socketPath);
		} catch {}
		process.exit(0);
	};

	process.on("SIGTERM", () => void shutdownHost());
	process.on("SIGINT", () => void shutdownHost());

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen({ path: socketPath, backlog: 128 }, () => {
			try {
				fs.chmodSync(socketPath, 0o600);
			} catch {}
			resolve();
		});
	});

	void baseSettings;
	scheduleIdleCheck();
	// Keep host alive until shutdown signal or idle exit.
	await new Promise<void>(() => {});
}
