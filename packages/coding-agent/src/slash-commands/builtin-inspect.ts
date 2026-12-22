import { spawnSync } from "node:child_process";
import type { ToolInfo } from "../extensibility/extensions/types";
import type { MCPManager } from "../mcp/manager";
import { isMCPToolName } from "../tools/builtin-names";
import { parseCommandArgs } from "../utils/command-args";
import { commandConsumed, parseSubcommand, usage } from "./helpers/parse";
import type { SlashCommandRuntime, SlashCommandSpec } from "./types";

function stripXdUrlPrefix(name: string): string {
	return name.toLowerCase().startsWith("xd://") ? name.slice(5) : name;
}

export type ToolSourceCategory = "runtime" | "extension" | "MCP";

export interface OutboxPendingProbeResult {
	available: boolean;
	pendingCount?: number;
	reason?: string;
}

export interface InspectCommandDeps {
	probeOutboxPending?: (harness: "omp" | "agy" | "tern") => OutboxPendingProbeResult;
}

const INSPECT_USAGE = [
	"Runtime transparency commands:",
	"  /inspect                  Show model, effort, context, tools, skills, MCP, and outbox summary",
	"  /inspect explain <tool>   Explain whether a tool is configured, visible, and allowed to execute",
	"  /inspect help             Show this usage guide",
].join("\n");

const MAX_INLINE_ITEMS = 24;

function defaultProbeOutboxPending(harness: "omp" | "agy" | "tern"): OutboxPendingProbeResult {
	const result = spawnSync("tern-obj", ["outbox", "pending", "--target-harness", harness], {
		encoding: "utf8",
		timeout: 2_500,
	});
	if (result.error) {
		const code = (result.error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") {
			return { available: false, reason: "tern-obj not found" };
		}
		return { available: false, reason: result.error.message };
	}
	if (result.status !== 0) {
		return { available: false, reason: `tern-obj exited ${result.status}` };
	}
	try {
		const parsed = JSON.parse(result.stdout.trim()) as { ok?: boolean; events?: unknown[] };
		if (parsed?.ok === true && Array.isArray(parsed.events)) {
			return { available: true, pendingCount: parsed.events.length };
		}
		return { available: false, reason: "unexpected tern-obj output" };
	} catch {
		return { available: false, reason: "invalid JSON from tern-obj" };
	}
}

function classifyToolSource(info: ToolInfo): ToolSourceCategory {
	if (info.sourceInfo.source === "mcp" || isMCPToolName(info.name)) return "MCP";
	if (info.sourceInfo.source === "extension") return "extension";
	return "runtime";
}

function sanitizeMcpServerToken(name: string): string {
	return name.replace(/[^a-zA-Z0-9]/g, "_").toLowerCase();
}

function matchMcpServerForTool(toolName: string, mcpManager: MCPManager | undefined): string | undefined {
	if (!mcpManager || !isMCPToolName(toolName)) return undefined;
	const lower = toolName.toLowerCase();
	const names =
		typeof mcpManager.getAllServerNames === "function"
			? mcpManager.getAllServerNames()
			: typeof mcpManager.getConnectedServers === "function"
				? mcpManager.getConnectedServers()
				: [];
	// Longest sanitized server name wins to avoid prefix ambiguity (e.g. foo vs foo_bar).
	const sorted = [...names].sort((a, b) => b.length - a.length);
	for (const serverName of sorted) {
		const prefix = `mcp__${sanitizeMcpServerToken(serverName)}_`;
		if (lower.startsWith(prefix)) {
			return serverName;
		}
	}
	return undefined;
}

function formatNameList(names: string[], limit = MAX_INLINE_ITEMS): string {
	if (names.length === 0) return "none";
	const sorted = [...names].sort((a, b) => a.localeCompare(b));
	if (sorted.length <= limit) return sorted.join(", ");
	return `${sorted.slice(0, limit).join(", ")} (+${sorted.length - limit} more)`;
}

function getRegisteredToolInfos(runtime: SlashCommandRuntime): ToolInfo[] {
	const session = runtime.session as Partial<SlashCommandRuntime["session"]>;
	if (typeof session.getAllToolInfos === "function") {
		return session.getAllToolInfos();
	}
	if (typeof session.getAllToolNames === "function") {
		return session.getAllToolNames().map(name => ({
			name,
			description: "",
			parameters: {} as ToolInfo["parameters"],
			sourceInfo: {
				path: `<runtime:${name}>`,
				source: isMCPToolName(name) ? "mcp" : "builtin",
				scope: "temporary",
				origin: "top-level",
			},
		}));
	}
	return [];
}

function countCompactions(runtime: SlashCommandRuntime): number {
	const sm = runtime.sessionManager as Partial<SlashCommandRuntime["sessionManager"]>;
	if (typeof sm.getBranchView !== "function") return 0;
	try {
		const entries = sm.getBranchView();
		let count = 0;
		for (const entry of entries) {
			if (entry.type === "compaction") count += 1;
		}
		return count;
	} catch {
		return 0;
	}
}

function readToolSettingDisabled(runtime: SlashCommandRuntime, toolName: string): string | undefined {
	const settings = runtime.settings as { get?: (key: string) => unknown } | undefined;
	if (!settings || typeof settings.get !== "function") return undefined;
	for (const key of [`${toolName}.enabled`, `tools.${toolName}.enabled`]) {
		try {
			if (settings.get(key) === false) {
				return `${key}=false`;
			}
		} catch {
			// Setting key not registered in schema; ignore.
		}
	}
	return undefined;
}

export function buildInspectSummaryReport(runtime: SlashCommandRuntime, deps: InspectCommandDeps = {}): string {
	const session = runtime.session as Partial<SlashCommandRuntime["session"]>;
	const lines: string[] = ["OMP Runtime Inspection"];

	// Model & Thinking / Effort
	const model = session.model;
	const modelLabel = model ? `${model.provider}/${model.id}` : "none";
	const serving = session.servingModel;
	const servingLabel = serving?.modelIdentity ?? serving?.selector;
	const servingSuffix = servingLabel && servingLabel !== modelLabel ? ` (serving: ${servingLabel})` : "";
	lines.push(`Model: ${modelLabel}${servingSuffix}`);

	const thinking = session.thinkingLevel ?? "off";
	const configuredThinking =
		typeof session.configuredThinkingLevel === "function" ? session.configuredThinkingLevel() : undefined;
	const thinkingDetail =
		configuredThinking && String(configuredThinking) !== String(thinking)
			? `${thinking} (configured: ${configuredThinking})`
			: String(thinking);
	lines.push(`Thinking/effort: ${thinkingDetail}`);

	lines.push(`Project/cwd: ${runtime.cwd}`);
	const sessionId =
		typeof runtime.sessionManager?.getSessionId === "function"
			? runtime.sessionManager.getSessionId()
			: session.sessionId;
	if (sessionId) {
		lines.push(`Session: ${sessionId}`);
	}

	// Context usage & compactions
	const usageInfo = typeof session.getContextUsage === "function" ? session.getContextUsage() : undefined;
	const compactions = countCompactions(runtime);
	if (usageInfo && usageInfo.contextWindow > 0) {
		const used = usageInfo.tokens ?? 0;
		const pct = Math.round((used / usageInfo.contextWindow) * 100);
		lines.push(`Context: ${used}/${usageInfo.contextWindow} tokens (${pct}%), compactions: ${compactions}`);
	} else {
		lines.push(`Context: unavailable, compactions: ${compactions}`);
	}

	// Tools grouped by source (runtime, extension, MCP)
	const allToolInfos = getRegisteredToolInfos(runtime);
	const activeSet = new Set(typeof session.getActiveToolNames === "function" ? session.getActiveToolNames() : []);
	const enabledSet = new Set(
		typeof session.getEnabledToolNames === "function" ? session.getEnabledToolNames() : [...activeSet],
	);
	const mountedGetter = (session as { getMountedXdevToolNames?: () => string[] }).getMountedXdevToolNames;
	const mountedSet = new Set(typeof mountedGetter === "function" ? mountedGetter.call(session) : []);

	const grouped: Record<ToolSourceCategory, { active: string[]; discoverable: string[]; inactive: string[] }> = {
		runtime: { active: [], discoverable: [], inactive: [] },
		extension: { active: [], discoverable: [], inactive: [] },
		MCP: { active: [], discoverable: [], inactive: [] },
	};

	for (const info of allToolInfos) {
		const bucket = grouped[classifyToolSource(info)];
		if (activeSet.has(info.name)) {
			bucket.active.push(info.name);
		} else if (mountedSet.has(info.name) || enabledSet.has(info.name)) {
			bucket.discoverable.push(info.name);
		} else {
			bucket.inactive.push(info.name);
		}
	}

	const totalActive = grouped.runtime.active.length + grouped.extension.active.length + grouped.MCP.active.length;
	const totalDiscoverable =
		grouped.runtime.discoverable.length + grouped.extension.discoverable.length + grouped.MCP.discoverable.length;
	const totalInactive =
		grouped.runtime.inactive.length + grouped.extension.inactive.length + grouped.MCP.inactive.length;
	lines.push(
		`Tools (${allToolInfos.length} total: ${totalActive} active${totalDiscoverable > 0 ? `, ${totalDiscoverable} xd://` : ""}, ${totalInactive} inactive):`,
	);

	for (const category of ["runtime", "extension", "MCP"] as const) {
		const g = grouped[category];
		const total = g.active.length + g.discoverable.length + g.inactive.length;
		lines.push(`  ${category} (${total}):`);
		lines.push(`    active (${g.active.length}): ${formatNameList(g.active)}`);
		if (g.discoverable.length > 0) {
			lines.push(`    xd:// (${g.discoverable.length}): ${formatNameList(g.discoverable)}`);
		}
		if (g.inactive.length > 0) {
			lines.push(`    inactive (${g.inactive.length}): ${formatNameList(g.inactive)}`);
		}
	}

	// Loaded skills
	const skills = Array.isArray(session.skills) ? session.skills : [];
	lines.push(`Skills (${skills.length}): ${formatNameList(skills.map(s => s.name))}`);

	// MCP server connection states (names + status + tool counts only; never secrets)
	const mcpManager = runtime.mcpManager;
	if (mcpManager) {
		const serverNames =
			typeof mcpManager.getAllServerNames === "function"
				? [...mcpManager.getAllServerNames()].sort((a, b) => a.localeCompare(b))
				: typeof mcpManager.getConnectedServers === "function"
					? [...mcpManager.getConnectedServers()].sort((a, b) => a.localeCompare(b))
					: [];
		if (serverNames.length === 0) {
			lines.push("MCP servers: none configured");
		} else {
			lines.push(`MCP servers (${serverNames.length}):`);
			for (const name of serverNames) {
				const status =
					typeof mcpManager.getConnectionStatus === "function"
						? mcpManager.getConnectionStatus(name)
						: "connected";
				const conn = typeof mcpManager.getConnection === "function" ? mcpManager.getConnection(name) : undefined;
				const toolCount = Array.isArray(conn?.tools) ? conn.tools.length : undefined;
				const toolSuffix = toolCount !== undefined ? ` (${toolCount} tool${toolCount === 1 ? "" : "s"})` : "";
				lines.push(`  ${name}: ${status}${toolSuffix}`);
			}
		}
	} else {
		lines.push("MCP servers: unavailable");
	}

	// Pending tern-obj outbox count (gracefully skipped if tern-obj absent)
	const probe = deps.probeOutboxPending ?? defaultProbeOutboxPending;
	const outbox = probe("omp");
	if (outbox.available) {
		lines.push(`Outbox (omp): ${outbox.pendingCount ?? 0} pending`);
	} else if (outbox.reason) {
		lines.push(`Outbox (omp): skipped (${outbox.reason})`);
	}

	return lines.join("\n");
}

export interface ToolExplainResult {
	toolName: string;
	configured: boolean;
	configuredDetail: string;
	visible: boolean;
	visibleDetail: string;
	allowed: boolean;
	reason: string;
}

export function explainToolAccess(toolQuery: string, runtime: SlashCommandRuntime): ToolExplainResult {
	const rawName = toolQuery.trim();
	const bareName = stripXdUrlPrefix(rawName);
	const session = runtime.session as Partial<SlashCommandRuntime["session"]>;
	const allToolInfos = getRegisteredToolInfos(runtime);
	const info = allToolInfos.find(entry => entry.name === bareName);
	const activeSet = new Set(typeof session.getActiveToolNames === "function" ? session.getActiveToolNames() : []);
	const enabledSet = new Set(
		typeof session.getEnabledToolNames === "function" ? session.getEnabledToolNames() : [...activeSet],
	);
	const mountedGetter = (session as { getMountedXdevToolNames?: () => string[] }).getMountedXdevToolNames;
	const mountedSet = new Set(typeof mountedGetter === "function" ? mountedGetter.call(session) : []);

	const mcpManager = runtime.mcpManager;
	const mcpServerName = info?.mcpServerName ?? matchMcpServerForTool(bareName, mcpManager);
	const mcpStatus =
		mcpServerName && mcpManager && typeof mcpManager.getConnectionStatus === "function"
			? mcpManager.getConnectionStatus(mcpServerName)
			: undefined;
	const mcpConfig =
		mcpServerName && mcpManager && typeof mcpManager.getServerConfig === "function"
			? mcpManager.getServerConfig(mcpServerName)
			: undefined;

	const settingDisabled = readToolSettingDisabled(runtime, bareName);

	// Axis 1: Configured
	let configured = false;
	let configuredDetail = "no";
	if (info) {
		configured = true;
		const category = classifyToolSource(info);
		configuredDetail =
			category === "MCP" && mcpServerName ? `yes (MCP server "${mcpServerName}")` : `yes (${category})`;
	} else if (mcpServerName) {
		configured = true;
		configuredDetail = `yes (MCP server "${mcpServerName}")`;
	} else if (settingDisabled) {
		configured = true;
		configuredDetail = `yes (disabled via ${settingDisabled})`;
	}

	// Axis 2: Visible to model
	const isActive = activeSet.has(bareName);
	const isMounted = mountedSet.has(bareName) || (!isActive && enabledSet.has(bareName));
	const visible = isActive || isMounted;
	const visibleDetail = isActive ? "yes (top-level)" : isMounted ? "yes (xd:// discoverable)" : "no";

	// Axis 3: Allowed to execute + exact reason
	if (!configured) {
		return {
			toolName: bareName,
			configured: false,
			configuredDetail,
			visible: false,
			visibleDetail: "no",
			allowed: false,
			reason: "unknown",
		};
	}

	if (mcpServerName && mcpConfig?.enabled === false) {
		return {
			toolName: bareName,
			configured,
			configuredDetail,
			visible,
			visibleDetail,
			allowed: false,
			reason: `filtered/policy (MCP server "${mcpServerName}" disabled in config)`,
		};
	}

	if (mcpServerName && mcpStatus && mcpStatus !== "connected") {
		return {
			toolName: bareName,
			configured,
			configuredDetail,
			visible,
			visibleDetail,
			allowed: false,
			reason: `MCP disconnected (server "${mcpServerName}" is ${mcpStatus})`,
		};
	}

	if (settingDisabled) {
		return {
			toolName: bareName,
			configured,
			configuredDetail,
			visible,
			visibleDetail,
			allowed: false,
			reason: `filtered/policy (${settingDisabled})`,
		};
	}

	if (!visible) {
		return {
			toolName: bareName,
			configured,
			configuredDetail,
			visible: false,
			visibleDetail: "no",
			allowed: false,
			reason: "disabled in active tools",
		};
	}

	return {
		toolName: bareName,
		configured: true,
		configuredDetail,
		visible: true,
		visibleDetail,
		allowed: true,
		reason: "available",
	};
}

export function formatToolExplainReport(result: ToolExplainResult): string {
	return [
		`Tool: ${result.toolName}`,
		`  Configured: ${result.configuredDetail}`,
		`  Visible to model: ${result.visibleDetail}`,
		`  Allowed to execute: ${result.allowed ? "yes" : "no"}`,
		`  Reason: ${result.reason}`,
	].join("\n");
}

export async function handleInspectCommand(args: string, runtime: SlashCommandRuntime, deps: InspectCommandDeps = {}) {
	const { verb, rest } = parseSubcommand(args);
	if (!verb || verb === "summary" || verb === "status") {
		await runtime.output(buildInspectSummaryReport(runtime, deps));
		return commandConsumed();
	}
	if (verb === "help") {
		await runtime.output(INSPECT_USAGE);
		return commandConsumed();
	}
	if (verb === "explain") {
		const tokens = parseCommandArgs(rest);
		const target = tokens[0]?.trim();
		if (!target) {
			return usage("Usage: /inspect explain <tool>", runtime);
		}
		const explained = explainToolAccess(target, runtime);
		await runtime.output(formatToolExplainReport(explained));
		return commandConsumed();
	}
	return usage(`Unknown /inspect subcommand: ${verb}\n\n${INSPECT_USAGE}`, runtime);
}

export const BUILTIN_INSPECT_SLASH_COMMANDS: ReadonlyArray<SlashCommandSpec> = [
	{
		name: "inspect",
		icon: "stethoscope",
		description: "Inspect runtime state (model, effort, context, tools, skills, MCP, outbox)",
		acpDescription: "Inspect runtime state and explain tool availability",
		acpInputHint: "[explain <tool>]",
		subcommands: [
			{
				name: "explain",
				description: "Explain whether a tool is configured, visible, and allowed",
				usage: "<tool>",
			},
			{ name: "help", description: "Show /inspect usage" },
		],
		subcommandOptional: true,
		allowArgs: true,
		handle: async (command, runtime) => handleInspectCommand(command.args, runtime),
	},
];
