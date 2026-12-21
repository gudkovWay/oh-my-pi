/**
 * Regressions for `/reload-plugins` runtime surfaces that must update without a
 * process restart: MCP reconnect/rebinding (#7189) and task-agent descriptions
 * published to existing tools (#7940).
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { EffectiveExtensionRoots } from "@oh-my-pi/pi-coding-agent/capability/types";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { executeBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import type { TuiSlashCommandRuntime } from "@oh-my-pi/pi-coding-agent/slash-commands/types";
import { TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { getProjectDir, removeWithRetries, setProjectDir } from "@oh-my-pi/pi-utils";

const originalProjectDir = getProjectDir();
const TEST_EXTENSION_ROOTS: EffectiveExtensionRoots = {
	explicit: [],
	mode: "merge",
	configured: [],
	configuredLevel: "user",
};

function agentDefinition(description: string): string {
	return `---\nname: reload-agent\ndescription: ${description}\n---\nReload agent.\n`;
}

function createTaskSession(cwd: string): ToolSession {
	return {
		cwd,
		hasUI: false,
		settings: Settings.isolated({}),
		effectiveExtensionRoots: () => TEST_EXTENSION_ROOTS,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
	} as unknown as ToolSession;
}

function createFakeCtx(
	cwd: string,
	settingsValues: Record<string, unknown> = {},
	options?: {
		agentDir?: string;
		skills?: Array<{ name: string }>;
		nextSkills?: Array<{ name: string }>;
		slashCommands?: Array<{ name: string }>;
		nextSlashCommands?: Array<{ name: string }>;
		mcpServerNames?: string[];
		mcpStatuses?: Record<string, "connected" | "connecting" | "disconnected">;
		mcpErrors?: Map<string, string>;
	},
) {
	const mcpTools = [{ name: "mcp__srv_do" }];
	const mcpStatuses = options?.mcpStatuses ?? { srv: "connected" };
	const mcpServerNames = options?.mcpServerNames ?? Object.keys(mcpStatuses);
	const mcpManager = {
		disconnectAll: vi.fn(async () => {}),
		discoverAndConnect: vi.fn(async (_options?: unknown) => ({
			errors: options?.mcpErrors ?? new Map<string, string>(),
		})),
		getTools: vi.fn(() => mcpTools),
		getAllServerNames: vi.fn(() => mcpServerNames),
		getConnectionStatus: vi.fn((name: string) => mcpStatuses[name] ?? "disconnected"),
	};
	const session = {
		effectiveExtensionRoots: TEST_EXTENSION_ROOTS,
		skills: options?.skills ?? [{ name: "existing-skill" }],
		slashCommands: options?.slashCommands ?? [{ name: "custom-cmd" }],
		getEvalPreludes: () => [],
		refreshMCPTools: vi.fn(async (_tools: unknown) => {}),
		setMCPPromptCommands: vi.fn((_commands: unknown) => {}),
	};
	const showStatus = vi.fn((_text: string) => {});
	const settings = Settings.isolated(settingsValues);
	if (options?.agentDir) {
		vi.spyOn(settings, "getAgentDir").mockReturnValue(options.agentDir);
	}
	const ctx = {
		mcpManager,
		session,
		sessionManager: { getCwd: () => cwd },
		settings,
		refreshSkillState: vi.fn(async () => {
			if (options?.nextSkills) session.skills = options.nextSkills;
		}),
		refreshSlashCommandState: vi.fn(async () => {
			if (options?.nextSlashCommands) session.slashCommands = options.nextSlashCommands;
		}),
		showStatus,
		editor: { setText: vi.fn(() => {}) },
	} as never as InteractiveModeContext;
	return { ctx, mcpManager, session, mcpTools, showStatus };
}

describe("/reload-plugins runtime refresh", () => {
	let projectDir = "";

	beforeEach(async () => {
		projectDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-reload-plugins-mcp-"));
		setProjectDir(projectDir);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		setProjectDir(originalProjectDir);
		await removeWithRetries(projectDir);
	});

	test("reconnects MCP servers, rebinds tools, and clears stale prompt commands", async () => {
		const { ctx, mcpManager, session, mcpTools } = createFakeCtx(projectDir);
		const runtime: TuiSlashCommandRuntime = { ctx };

		const result = await executeBuiltinSlashCommand("/reload-plugins", runtime);
		expect(result).toBe(true);
		expect(mcpManager.disconnectAll).toHaveBeenCalledTimes(1);
		expect(mcpManager.discoverAndConnect).toHaveBeenCalledTimes(1);
		expect(session.refreshMCPTools).toHaveBeenCalledTimes(1);
		expect(session.refreshMCPTools).toHaveBeenCalledWith(mcpTools);
		expect(session.setMCPPromptCommands).toHaveBeenCalledTimes(1);
		expect(session.setMCPPromptCommands).toHaveBeenCalledWith([]);
	});

	test("honors mcp.enableProjectConfig=false so opted-out project servers are not started on reload", async () => {
		const { ctx, mcpManager } = createFakeCtx(projectDir, { "mcp.enableProjectConfig": false });
		const runtime: TuiSlashCommandRuntime = { ctx };

		await executeBuiltinSlashCommand("/reload-plugins", runtime);

		expect(mcpManager.discoverAndConnect).toHaveBeenCalledTimes(1);
		expect(mcpManager.discoverAndConnect).toHaveBeenCalledWith(
			expect.objectContaining({ enableProjectConfig: false }),
		);
	});

	test("republishes edited agents to an existing task tool", async () => {
		const agentDir = path.join(projectDir, ".omp", "agents");
		const agentFile = path.join(agentDir, "reload-agent.md");
		await fs.mkdir(agentDir, { recursive: true });
		await Bun.write(agentFile, agentDefinition("VERSION_ONE"));
		const taskTool = await TaskTool.create(createTaskSession(projectDir));
		expect(taskTool.description).toContain("VERSION_ONE");

		await Bun.write(agentFile, agentDefinition("VERSION_TWO"));
		const { ctx } = createFakeCtx(projectDir);
		const runtime: TuiSlashCommandRuntime = { ctx };
		await executeBuiltinSlashCommand("/reload-plugins", runtime);

		expect(taskTool.description).toContain("VERSION_TWO");
		expect(taskTool.description).not.toContain("VERSION_ONE");
	});

	test("reports reloaded surface counts, deltas, MCP statuses, and warns about non-hot-reloaded extensions", async () => {
		const fakeAgentDir = path.join(projectDir, ".fake-agent-dir");
		await fs.mkdir(fakeAgentDir, { recursive: true });
		const { ctx, showStatus } = createFakeCtx(
			projectDir,
			{},
			{
				agentDir: fakeAgentDir,
				skills: [{ name: "alpha" }, { name: "beta" }],
				nextSkills: [{ name: "alpha" }, { name: "gamma" }],
				slashCommands: [{ name: "cmd1" }],
				nextSlashCommands: [{ name: "cmd1" }, { name: "cmd2" }],
				mcpStatuses: { linear: "connected", broken: "disconnected" },
				mcpErrors: new Map([["broken", "connection refused"]]),
			},
		);

		const result = await executeBuiltinSlashCommand("/reload-plugins", { ctx });
		expect(result).toBe(true);
		expect(showStatus).toHaveBeenCalledTimes(1);
		const report = showStatus.mock.calls[0]?.[0] ?? "";
		expect(report).toContain("Plugins reloaded.");
		expect(report).toContain("Skills: 2 (+1 added, -1 removed)");
		expect(report).toContain("Slash commands: 2 (+1 added)");
		expect(report).toContain("Task agents:");
		expect(report).toContain("MCP servers: 1/2 connected, 1 disconnected (1 tool)");
		expect(report).toContain("Error [broken]: connection refused");
		expect(report).toContain("Extension hooks & tools do NOT hot-reload");
	});

	test("lists extension files modified on disk since start as requiring OMP restart", async () => {
		const fakeAgentDir = path.join(projectDir, ".fake-agent-dir");
		const projectExtDir = path.join(projectDir, ".omp", "extensions");
		await fs.mkdir(fakeAgentDir, { recursive: true });
		await fs.mkdir(projectExtDir, { recursive: true });
		const extFile = path.join(projectExtDir, "custom-hook.ts");
		await Bun.write(extFile, "export default function () {}\n");
		const future = new Date(Date.now() + 5_000);
		await fs.utimes(extFile, future, future);

		const { ctx, showStatus } = createFakeCtx(projectDir, {}, { agentDir: fakeAgentDir });
		await executeBuiltinSlashCommand("/reload-plugins", { ctx });

		const report = showStatus.mock.calls[0]?.[0] ?? "";
		expect(report).toContain("Requires OMP restart (extension hooks/tools do NOT hot-reload):");
		expect(report).toContain(".omp/extensions/custom-hook.ts");
	});
});
