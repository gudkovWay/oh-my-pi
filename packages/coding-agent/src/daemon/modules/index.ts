/**
 * Every in-daemon module, in `caps` order, loaded lazily on first `open`, `call`,
 * or `restore` so an idle daemon avoids faulting unused module graphs (MCP host,
 * LSP mux, disassembler, blob broker, pi-ai stream, etc.) into memory.
 */
import type { LazyDaemonModule } from "../module";

export const DAEMON_MODULES: readonly LazyDaemonModule[] = [
	{ kind: "lsp", version: 1, load: async () => (await import("./lsp")).lspModule },
	{ kind: "disasm", version: 1, load: async () => (await import("./disasm")).disasmModule },
	{ kind: "blob", version: 1, load: async () => (await import("./blob")).blobModule },
	{ kind: "infer", version: 1, load: async () => (await import("./infer")).inferModule },
	{ kind: "speech", version: 1, load: async () => (await import("./speech")).speechModule },
	{ kind: "predict", version: 2, load: async () => (await import("./predict")).predictModule },
	{ kind: "agents", version: 3, load: async () => (await import("./agents")).agentsModule },
	{ kind: "mutex", version: 1, load: async () => (await import("./mutex")).mutexModule },
	{ kind: "provider-slots", version: 1, load: async () => (await import("./provider-slots")).providerSlotsModule },
	{ kind: "mcp", version: 1, load: async () => (await import("./mcp")).mcpModule },
	{ kind: "transcripts", version: 1, load: async () => (await import("./transcripts")).transcriptsModule },
	{ kind: "perf", version: 1, load: async () => (await import("./perf")).perfModule },
	{ kind: "judgment", version: 1, load: async () => (await import("./judgment")).judgmentModule },
	{ kind: "session-leases", version: 1, load: async () => (await import("./session-leases")).sessionLeasesModule },
];
