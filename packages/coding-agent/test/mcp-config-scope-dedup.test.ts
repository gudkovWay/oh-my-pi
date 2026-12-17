import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { loadAllMCPConfigs } from "@oh-my-pi/pi-coding-agent/mcp/config";
import { clearCache as clearFsCache } from "@oh-my-pi/pi-coding-agent/capability/fs";
import "@oh-my-pi/pi-coding-agent/discovery";
import { useMcpConfigFixture } from "./helpers/Ucodingagen29";
import { TempDir } from "@oh-my-pi/pi-utils";

const CONNECTION = { type: "http", url: "https://mcp.example/mcp" } as const;

async function writeMcpJson(dir: string, servers: Record<string, unknown>): Promise<void> {
	await fs.mkdir(dir, { recursive: true });
	await fs.writeFile(path.join(dir, "mcp.json"), JSON.stringify({ mcpServers: servers }, null, 2));
}

describe("MCP scope filtering precedes connection-equivalence deduplication", () => {
	const dirs = useMcpConfigFixture();

	const enabled = CONNECTION;
	const disabled = { ...CONNECTION, enabled: false };
	test.each([
		["project out of scope", false, { project: enabled }, { user: enabled }, "user", "user"],
		["project wins equivalence deduplication", true, { project: enabled }, { user: enabled }, "project", "project"],
		[
			"disabled project name does not shadow a different name",
			true,
			{ project: disabled },
			{ user: enabled },
			"user",
			"user",
		],
		[
			"disabled project name shadows the same name",
			true,
			{ shared: disabled },
			{ shared: enabled, user: enabled },
			"user",
			"user",
		],
		[
			"out of scope project name does not claim its key",
			false,
			{ shared: disabled },
			{ shared: enabled },
			"shared",
			"user",
		],
	] as const)("%s", async (_name, enableProjectConfig, project, user, winner, level) => {
		await writeMcpJson(path.join(dirs.project, ".omp"), project);
		await writeMcpJson(dirs.agent, user);
		const result = await loadAllMCPConfigs(dirs.project, { enableProjectConfig, filterExa: false });
		expect(Object.keys(result.configs)).toEqual([winner]);
		expect(result.sources[winner]?.level).toBe(level);
	});

	test.each(["{ not valid json", "null", "42", '"mcp"', "[]"])(
		"ignores a malformed user config: %s",
		async content => {
			await writeMcpJson(path.join(dirs.project, ".omp"), { project: enabled });
			await fs.mkdir(dirs.agent, { recursive: true });
			await Bun.write(path.join(dirs.agent, "mcp.json"), content);
			const result = await loadAllMCPConfigs(dirs.project, { enableProjectConfig: true, filterExa: false });
			expect(Object.keys(result.configs)).toEqual(["project"]);
			expect(result.sources.project?.level).toBe("project");
		},
	);

	test("effective extension roots survive scopeless MCP rediscovery", async () => {
		await using extension = await TempDir.create("omp-mcp-extension-");
		const extensionDir = extension.path();
		await fs.writeFile(
			path.join(extensionDir, ".mcp.json"),
			JSON.stringify({ mcpServers: { extensionserver: { command: "extension-mcp" } } }),
		);

		const withEffectiveRoots = await loadAllMCPConfigs(dirs.project, {
			filterExa: false,
			extensionRoots: { explicit: [extensionDir], mode: "merge", configured: [], configuredLevel: "user" },
		});
		expect(withEffectiveRoots.configs.extensionserver).toMatchObject({ command: "extension-mcp" });

		const diskOnly = await loadAllMCPConfigs(dirs.project, { filterExa: false });
		expect(diskOnly.configs.extensionserver).toBeUndefined();
	});

	test("repository root restrictions cover linked worktrees but exclude other and non-repositories", async () => {
		const git = async (cwd: string, ...args: string[]) => {
			const child = Bun.spawn(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" });
			const error = await new Response(child.stderr).text();
			expect(await child.exited, error).toBe(0);
		};
		const tempRoot = path.dirname(dirs.project);
		await fs.mkdir(dirs.project, { recursive: true });
		await git(dirs.project, "init", "-q");
		await git(
			dirs.project,
			"-c",
			"user.name=Test",
			"-c",
			"user.email=test@example.invalid",
			"-c",
			"core.hooksPath=/dev/null",
			"commit",
			"--allow-empty",
			"-qm",
			"fixture",
		);
		const linked = path.join(tempRoot, "linked");
		await git(dirs.project, "worktree", "add", "-qb", "DEV-capitalism-slave-mcp-fixture", linked);
		await fs.mkdir(path.join(linked, "subdir"));
		await writeMcpJson(dirs.agent, {
			linear: { type: "http", url: "https://linear.example/mcp", repositoryRoots: [dirs.project] },
		});
		for (const cwd of [dirs.project, linked, path.join(linked, "subdir")]) {
			clearFsCache();
			const loaded = await loadAllMCPConfigs(cwd, { filterExa: false });
			expect(loaded.configs.linear).toMatchObject({ url: "https://linear.example/mcp" });
		}
		const unrelated = path.join(tempRoot, "other", path.basename(dirs.project));
		await fs.mkdir(unrelated, { recursive: true });
		await git(unrelated, "init", "-q");
		for (const cwd of [unrelated, tempRoot]) {
			clearFsCache();
			const loaded = await loadAllMCPConfigs(cwd, { filterExa: false });
			expect(loaded.configs.linear).toBeUndefined();
		}
	});

	test("invalid repository root restrictions fail closed even with force-enable", async () => {
		await fs.mkdir(dirs.project, { recursive: true });
		await fs.mkdir(dirs.agent, { recursive: true });
		for (const roots of [[], ["."], ["*"], "anywhere", [dirs.project, 42]]) {
			clearFsCache();
			await fs.writeFile(
				path.join(dirs.agent, "mcp.json"),
				JSON.stringify({
					enabledServers: ["linear"],
					mcpServers: { linear: { type: "http", url: "https://linear.example/mcp", repositoryRoots: roots } },
				}),
			);
			const loaded = await loadAllMCPConfigs(dirs.project, { filterExa: false });
			expect(loaded.configs.linear).toBeUndefined();
		}
	});
});
