import { describe, expect, test, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolInfo } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import {
	buildInspectSummaryReport,
	explainToolAccess,
	formatToolExplainReport,
	handleInspectCommand,
} from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-inspect";
import { executeBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import type { SlashCommandRuntime } from "@oh-my-pi/pi-coding-agent/slash-commands/types";

function makeToolInfo(
	name: string,
	source: "builtin" | "extension" | "mcp" | "sdk",
	extra?: Partial<ToolInfo>,
): ToolInfo {
	return {
		name,
		description: `${name} description`,
		parameters: {} as ToolInfo["parameters"],
		sourceInfo: {
			path: `<${source}:${name}>`,
			source,
			scope: "temporary",
			origin: "top-level",
		},
		...extra,
	};
}

function createFakeRuntime(options?: {
	activeTools?: string[];
	enabledTools?: string[];
	mountedTools?: string[];
	allToolInfos?: ToolInfo[];
	settingsValues?: Record<string, unknown>;
	mcpServers?: Record<
		string,
		{
			status: "connected" | "connecting" | "disconnected";
			enabled?: boolean;
			tools?: string[];
			secretHeader?: string;
		}
	>;
}) {
	const outputs: string[] = [];
	const mcpServers = options?.mcpServers ?? {
		linear: { status: "connected", tools: ["list_issues"], secretHeader: "Bearer SUPER_SECRET_TOKEN_999" },
		jira: { status: "disconnected", tools: [] },
		disabled_srv: { status: "disconnected", enabled: false, tools: [] },
	};
	const allToolInfos = options?.allToolInfos ?? [
		makeToolInfo("read", "builtin"),
		makeToolInfo("bash", "builtin"),
		makeToolInfo("my_ext_tool", "extension"),
		makeToolInfo("mcp__linear_list_issues", "mcp", { mcpServerName: "linear", mcpToolName: "list_issues" }),
		makeToolInfo("mcp__jira_get_issue", "mcp", { mcpServerName: "jira", mcpToolName: "get_issue" }),
	];
	const activeTools = options?.activeTools ?? ["read", "my_ext_tool", "mcp__linear_list_issues"];
	const enabledTools = options?.enabledTools ?? activeTools;
	const mountedTools = options?.mountedTools ?? [];

	const mcpManager = {
		getAllServerNames: () => Object.keys(mcpServers),
		getConnectedServers: () =>
			Object.entries(mcpServers)
				.filter(([, s]) => s.status === "connected")
				.map(([k]) => k),
		getConnectionStatus: (name: string) => mcpServers[name]?.status ?? "disconnected",
		getConnection: (name: string) => {
			const s = mcpServers[name];
			if (!s || s.status !== "connected") return undefined;
			return { tools: (s.tools ?? []).map(t => ({ name: t })) };
		},
		getServerConfig: (name: string) => {
			const s = mcpServers[name];
			if (!s) return undefined;
			return {
				type: "http",
				url: "https://example.invalid/mcp",
				enabled: s.enabled,
				headers: s.secretHeader ? { Authorization: s.secretHeader } : undefined,
			};
		},
	};

	const session = {
		sessionId: "sess-inspect-1",
		model: { provider: "anthropic", id: "claude-sonnet-4-5", contextWindow: 200_000 },
		servingModel: {
			selector: "anthropic/claude-sonnet-4-5",
			modelIdentity: "anthropic/claude-sonnet-4-5",
			isFallback: false,
		},
		thinkingLevel: "high",
		configuredThinkingLevel: () => "auto",
		getContextUsage: () => ({ tokens: 40_000, contextWindow: 200_000 }),
		getAllToolInfos: () => allToolInfos,
		getAllToolNames: () => allToolInfos.map(t => t.name),
		getActiveToolNames: () => activeTools,
		getEnabledToolNames: () => enabledTools,
		getMountedXdevToolNames: () => mountedTools,
		skills: [{ name: "repository-testing" }, { name: "ui-craft" }],
		messages: [
			{
				role: "assistant",
				content: [{ type: "thinking", thinking: "TOP_SECRET_HIDDEN_THOUGHT_XYZ" }],
			},
		],
	};

	const sessionManager = {
		getCwd: () => "/tmp/project-inspect",
		getSessionId: () => "sess-inspect-1",
		getBranchView: () => [
			{ type: "message", id: "1" },
			{ type: "compaction", id: "2" },
			{ type: "compaction", id: "3" },
		],
	};

	const settings = Settings.isolated(options?.settingsValues ?? {});

	const runtime: SlashCommandRuntime = {
		session: session as never,
		sessionManager: sessionManager as never,
		settings,
		cwd: "/tmp/project-inspect",
		mcpManager: mcpManager as never,
		output: text => {
			outputs.push(text);
		},
		refreshCommands: () => {},
		reloadPlugins: async () => {},
	};

	return { runtime, outputs, session, sessionManager, mcpManager, settings };
}

describe("/inspect builtin slash command", () => {
	test("displays runtime state, grouped tools, skills, MCP states, and outbox count without leaking secrets or thoughts", () => {
		const { runtime } = createFakeRuntime();
		const text = buildInspectSummaryReport(runtime, {
			probeOutboxPending: harness => {
				expect(harness).toBe("omp");
				return { available: true, pendingCount: 3 };
			},
		});

		expect(text).toContain("Model: anthropic/claude-sonnet-4-5");
		expect(text).toContain("Thinking/effort: high (configured: auto)");
		expect(text).toContain("Project/cwd: /tmp/project-inspect");
		expect(text).toContain("Context: 40000/200000 tokens (20%), compactions: 2");
		expect(text).toContain("runtime (2):");
		expect(text).toContain("active (1): read");
		expect(text).toContain("inactive (1): bash");
		expect(text).toContain("extension (1):");
		expect(text).toContain("my_ext_tool");
		expect(text).toContain("MCP (2):");
		expect(text).toContain("mcp__linear_list_issues");
		expect(text).toContain("Skills (2): repository-testing, ui-craft");
		expect(text).toContain("linear: connected (1 tool)");
		expect(text).toContain("jira: disconnected");
		expect(text).toContain("Outbox (omp): 3 pending");
		expect(text).not.toContain("SUPER_SECRET_TOKEN_999");
		expect(text).not.toContain("TOP_SECRET_HIDDEN_THOUGHT_XYZ");
	});

	test("gracefully skips outbox count when tern-obj is absent", () => {
		const { runtime } = createFakeRuntime();
		const text = buildInspectSummaryReport(runtime, {
			probeOutboxPending: () => ({ available: false, reason: "tern-obj not found" }),
		});
		expect(text).toContain("Outbox (omp): skipped (tern-obj not found)");
	});

	test("/inspect explain diagnoses active, disabled, MCP disconnected, policy-filtered, and unknown tools", () => {
		const { runtime } = createFakeRuntime({
			settingsValues: { "browser.enabled": false },
		});

		const activeRes = explainToolAccess("read", runtime);
		expect(activeRes.configured).toBe(true);
		expect(activeRes.visible).toBe(true);
		expect(activeRes.allowed).toBe(true);
		expect(activeRes.reason).toBe("available");

		const disabledRes = explainToolAccess("bash", runtime);
		expect(disabledRes.configured).toBe(true);
		expect(disabledRes.visible).toBe(false);
		expect(disabledRes.allowed).toBe(false);
		expect(disabledRes.reason).toBe("disabled in active tools");

		const mcpDisconnectedRes = explainToolAccess("mcp__jira_get_issue", runtime);
		expect(mcpDisconnectedRes.configured).toBe(true);
		expect(mcpDisconnectedRes.allowed).toBe(false);
		expect(mcpDisconnectedRes.reason).toContain("MCP disconnected");

		const mcpPolicyRes = explainToolAccess("mcp__disabled_srv_ping", runtime);
		expect(mcpPolicyRes.configured).toBe(true);
		expect(mcpPolicyRes.allowed).toBe(false);
		expect(mcpPolicyRes.reason).toContain("filtered/policy");

		const unknownRes = explainToolAccess("nonexistent_tool", runtime);
		expect(unknownRes.configured).toBe(false);
		expect(unknownRes.visible).toBe(false);
		expect(unknownRes.allowed).toBe(false);
		expect(unknownRes.reason).toBe("unknown");

		const formatted = formatToolExplainReport(mcpDisconnectedRes);
		expect(formatted).toContain("Configured:");
		expect(formatted).toContain("Visible to model:");
		expect(formatted).toContain("Allowed to execute: no");
		expect(formatted).toContain("Reason: MCP disconnected");
		expect(formatted).not.toContain("SUPER_SECRET_TOKEN_999");
	});

	test("dispatches /inspect explain through builtin registry TUI adapter", async () => {
		const { session, sessionManager, mcpManager, settings } = createFakeRuntime();
		Object.assign(session as unknown as Record<string, unknown>, { sessionManager, settings });
		const showStatus = vi.fn((_text: string) => {});
		const ctx = {
			session,
			sessionManager,
			mcpManager,
			settings,
			showStatus,
			composer: { clearDraft: vi.fn(() => {}) },
			refreshSlashCommandState: vi.fn(async () => {}),
			applySessionPin: vi.fn(() => {}),
		} as never as InteractiveModeContext;

		const handled = await executeBuiltinSlashCommand("/inspect explain bash", { ctx });
		expect(handled).toBe(true);
		expect(showStatus).toHaveBeenCalledTimes(1);
		const output = showStatus.mock.calls[0]?.[0] ?? "";
		expect(output).toContain("Tool: bash");
		expect(output).toContain("Reason: disabled in active tools");
	});

	test("handles missing tool argument on /inspect explain gracefully", async () => {
		const { runtime, outputs } = createFakeRuntime();
		const res = await handleInspectCommand("explain", runtime);
		expect(res).toEqual({ consumed: true, failed: true });
		expect(outputs[0]).toContain("Usage: /inspect explain <tool>");
	});
});
