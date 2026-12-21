import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getAgentDir } from "@oh-my-pi/pi-utils";
import type { EffectiveExtensionRoots } from "../../capability/types";
import type { MCPManager } from "../../mcp/manager";
import type { AgentSession } from "../../session/agent-session";

/** Approximate timestamp when this OMP process started. */
export const PROCESS_START_MS = Date.now() - Math.floor(process.uptime() * 1000);

const EXTENSION_FILE_EXTS = new Set([".ts", ".tsx", ".js", ".mjs", ".cjs", ".json"]);
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", ".cache"]);
const MAX_EXTENSION_SCAN_DEPTH = 3;

export interface ReloadSurfaceDelta {
	count: number;
	added: string[];
	removed: string[];
}

export interface ReloadMcpSummary {
	configured: number;
	connected: number;
	connecting: number;
	disconnected: number;
	tools: number;
	errors: Array<{ server: string; error: string }>;
}

export interface ReloadPluginsReport {
	skills?: ReloadSurfaceDelta;
	slashCommands?: ReloadSurfaceDelta;
	taskAgents?: { count: number };
	mcp?: ReloadMcpSummary;
	modifiedExtensionFiles: string[];
}

export interface ExtensionModificationScanOptions {
	cwd: string;
	agentDir?: string;
	extensionPaths?: readonly string[];
	extensionRoots?: EffectiveExtensionRoots;
	sinceMs?: number;
}

export function snapshotSurfaceNames(items: ReadonlyArray<{ name: string }> | undefined): Set<string> | undefined {
	if (!Array.isArray(items)) return undefined;
	return new Set(items.map(item => item.name));
}

export function computeSurfaceDelta(
	before: ReadonlySet<string> | undefined,
	after: ReadonlyArray<{ name: string }> | undefined,
): ReloadSurfaceDelta | undefined {
	if (!Array.isArray(after)) return undefined;
	const afterSet = new Set(after.map(item => item.name));
	const added: string[] = [];
	const removed: string[] = [];
	if (before) {
		for (const name of afterSet) {
			if (!before.has(name)) added.push(name);
		}
		for (const name of before) {
			if (!afterSet.has(name)) removed.push(name);
		}
		added.sort((a, b) => a.localeCompare(b));
		removed.sort((a, b) => a.localeCompare(b));
	}
	return { count: afterSet.size, added, removed };
}

export function collectMcpReloadSummary(
	mcpManager: Pick<MCPManager, "getTools"> &
		Partial<Pick<MCPManager, "getAllServerNames" | "getConnectionStatus" | "getConnectedServers">>,
	errors?: ReadonlyMap<string, string>,
): ReloadMcpSummary {
	const serverNames =
		typeof mcpManager.getAllServerNames === "function"
			? mcpManager.getAllServerNames()
			: typeof mcpManager.getConnectedServers === "function"
				? mcpManager.getConnectedServers()
				: [];
	let connected = 0;
	let connecting = 0;
	let disconnected = 0;
	for (const name of serverNames) {
		const status =
			typeof mcpManager.getConnectionStatus === "function" ? mcpManager.getConnectionStatus(name) : "connected";
		if (status === "connected") connected += 1;
		else if (status === "connecting") connecting += 1;
		else disconnected += 1;
	}
	const errorEntries = errors
		? [...errors.entries()]
				.map(([server, error]) => ({ server, error }))
				.sort((a, b) => a.server.localeCompare(b.server))
		: [];
	return {
		configured: serverNames.length,
		connected,
		connecting,
		disconnected,
		tools: mcpManager.getTools().length,
		errors: errorEntries,
	};
}

function formatExtensionDisplayPath(filePath: string, cwd: string): string {
	const resolvedCwd = path.resolve(cwd);
	const resolvedFile = path.resolve(filePath);
	const rel = path.relative(resolvedCwd, resolvedFile);
	if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
		return rel;
	}
	const home = os.homedir();
	if (home && resolvedFile.startsWith(home + path.sep)) {
		return `~/${path.relative(home, resolvedFile)}`;
	}
	return resolvedFile;
}

async function walkModifiedExtensions(
	targetPath: string,
	sinceMs: number,
	depth: number,
	visited: Set<string>,
	modified: Set<string>,
): Promise<void> {
	if (depth > MAX_EXTENSION_SCAN_DEPTH) return;
	const resolved = path.resolve(targetPath);
	if (visited.has(resolved)) return;
	visited.add(resolved);

	const stat = await fs.stat(resolved).catch(() => null);
	if (!stat) return;

	if (stat.isFile()) {
		if (EXTENSION_FILE_EXTS.has(path.extname(resolved).toLowerCase()) && stat.mtimeMs > sinceMs) {
			modified.add(resolved);
		}
		return;
	}

	if (!stat.isDirectory()) return;
	const entries = await fs.readdir(resolved, { withFileTypes: true }).catch(() => []);
	for (const entry of entries) {
		if (SKIP_DIRS.has(entry.name)) continue;
		const childPath = path.join(resolved, entry.name);
		if (entry.isDirectory()) {
			await walkModifiedExtensions(childPath, sinceMs, depth + 1, visited, modified);
		} else if (entry.isFile() || entry.isSymbolicLink()) {
			await walkModifiedExtensions(childPath, sinceMs, depth + 1, visited, modified);
		}
	}
}

/**
 * Detect extension files under active extension directories or explicit
 * extension roots that were modified on disk after process startup.
 * Because extension modules (hooks & extension-registered tools) are loaded
 * once at process startup and not hot-reloaded by `/reload-plugins`, reporting
 * these files explicitly prevents misleading operators.
 */
export async function detectModifiedExtensionFiles(options: ExtensionModificationScanOptions): Promise<string[]> {
	const sinceMs = options.sinceMs ?? PROCESS_START_MS;
	const candidates = new Set<string>([
		path.join(options.cwd, ".omp", "extensions"),
		path.join(options.cwd, ".pi", "extensions"),
		path.join(options.cwd, ".claude", "extensions"),
		path.join(options.cwd, ".codex", "extensions"),
		path.join(options.agentDir ?? getAgentDir(), "extensions"),
	]);

	for (const extPath of options.extensionPaths ?? []) {
		if (extPath) candidates.add(path.resolve(options.cwd, extPath));
	}
	for (const root of [...(options.extensionRoots?.explicit ?? []), ...(options.extensionRoots?.configured ?? [])]) {
		if (!root) continue;
		const resolved = path.resolve(options.cwd, root);
		candidates.add(resolved);
		candidates.add(path.join(resolved, "extensions"));
	}

	const visited = new Set<string>();
	const modified = new Set<string>();
	for (const candidate of candidates) {
		await walkModifiedExtensions(candidate, sinceMs, 0, visited, modified);
	}

	return [...modified]
		.map(filePath => formatExtensionDisplayPath(filePath, options.cwd))
		.sort((a, b) => a.localeCompare(b));
}

function formatDeltaSummary(delta: ReloadSurfaceDelta): string {
	if (delta.added.length === 0 && delta.removed.length === 0) {
		return `${delta.count} (unchanged)`;
	}
	const parts: string[] = [];
	if (delta.added.length > 0) parts.push(`+${delta.added.length} added`);
	if (delta.removed.length > 0) parts.push(`-${delta.removed.length} removed`);
	return `${delta.count} (${parts.join(", ")})`;
}

export function formatReloadPluginsReport(report: ReloadPluginsReport): string {
	const lines: string[] = ["Plugins reloaded.", "Reloaded surfaces:"];

	if (report.skills) {
		lines.push(`  Skills: ${formatDeltaSummary(report.skills)}`);
	}
	if (report.slashCommands) {
		lines.push(`  Slash commands: ${formatDeltaSummary(report.slashCommands)}`);
	}
	if (report.taskAgents) {
		lines.push(`  Task agents: ${report.taskAgents.count}`);
	}
	if (report.mcp) {
		const { configured, connected, connecting, disconnected, tools, errors } = report.mcp;
		const statusParts: string[] = [];
		if (configured > 0) {
			statusParts.push(`${connected}/${configured} connected`);
			if (connecting > 0) statusParts.push(`${connecting} connecting`);
			if (disconnected > 0) statusParts.push(`${disconnected} disconnected`);
		} else {
			statusParts.push("0 configured");
		}
		lines.push(`  MCP servers: ${statusParts.join(", ")} (${tools} tool${tools === 1 ? "" : "s"})`);
		for (const err of errors) {
			lines.push(`    Error [${err.server}]: ${err.error}`);
		}
	}

	if (report.modifiedExtensionFiles.length > 0) {
		lines.push("Requires OMP restart (extension hooks/tools do NOT hot-reload):");
		for (const file of report.modifiedExtensionFiles) {
			lines.push(`  - ${file}`);
		}
	} else {
		lines.push("Requires OMP restart:");
		lines.push("  Extension hooks & tools do NOT hot-reload (no modified extension files detected since start).");
	}

	return lines.join("\n");
}

export async function buildSessionReloadReport(options: {
	session: Partial<Pick<AgentSession, "skills" | "slashCommands" | "extensionPaths" | "effectiveExtensionRoots">>;
	cwd: string;
	agentDir?: string;
	beforeSkills?: ReadonlySet<string>;
	beforeSlashCommands?: ReadonlySet<string>;
	taskAgentCount?: number;
	mcpManager?: MCPManager;
	mcpErrors?: ReadonlyMap<string, string>;
	sinceMs?: number;
}): Promise<ReloadPluginsReport> {
	const modifiedExtensionFiles = await detectModifiedExtensionFiles({
		cwd: options.cwd,
		agentDir: options.agentDir,
		extensionPaths: options.session.extensionPaths,
		extensionRoots: options.session.effectiveExtensionRoots,
		sinceMs: options.sinceMs,
	});
	return {
		skills: computeSurfaceDelta(options.beforeSkills, options.session.skills),
		slashCommands: computeSurfaceDelta(options.beforeSlashCommands, options.session.slashCommands),
		...(options.taskAgentCount !== undefined ? { taskAgents: { count: options.taskAgentCount } } : {}),
		...(options.mcpManager ? { mcp: collectMcpReloadSummary(options.mcpManager, options.mcpErrors) } : {}),
		modifiedExtensionFiles,
	};
}
