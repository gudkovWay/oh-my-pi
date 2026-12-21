import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	type CapsuleCommandDeps,
	handleCapsuleCommand,
} from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-capsule";
import type { SlashCommandRuntime } from "@oh-my-pi/pi-coding-agent/slash-commands/types";

function createFakeRuntime(options?: { cwd?: string; sessionName?: string; messages?: unknown[] }) {
	const outputs: string[] = [];
	const cwd = options?.cwd ?? "/tmp/project-capsule";
	const runtime: SlashCommandRuntime = {
		session: {
			sessionName: options?.sessionName ?? "",
			messages: options?.messages ?? [],
		} as never,
		sessionManager: {
			getCwd: () => cwd,
			getSessionId: () => "sess-cap-1",
		} as never,
		settings: Settings.isolated(),
		cwd,
		output: text => {
			outputs.push(text);
		},
		refreshCommands: () => {},
		reloadPlugins: async () => {},
	};
	return { runtime, outputs };
}

describe("/capsule builtin slash command", () => {
	test("creates capsule with --actor owner, git sourceRevision, decisions, questions, and evidence", async () => {
		const calls: Array<{ cmd: string; args: string[]; input?: string }> = [];
		const deps: CapsuleCommandDeps = {
			runCommand: (cmd, args, opts) => {
				calls.push({ cmd, args, input: opts?.input });
				if (cmd === "git" && args[1] === "--short") {
					return { status: 0, stdout: "abc1234\n", stderr: "" };
				}
				if (cmd === "git" && args[1] === "--abbrev-ref") {
					return { status: 0, stdout: "feat/demo\n", stderr: "" };
				}
				if (cmd === "tern-obj") {
					const payload = JSON.parse(opts?.input ?? "{}") as Record<string, unknown>;
					return {
						status: 0,
						stdout: JSON.stringify({
							ok: true,
							capsule: {
								schema: "context-capsule@1",
								id: "cap_112233445566",
								title: payload.title,
								goal: payload.goal,
								decisions: payload.decisions,
								openQuestions: payload.openQuestions,
								evidence: payload.evidence,
								artifacts: [],
								threads: [],
								sourceRevision: payload.sourceRevision,
								createdBy: "owner",
								createdAt: "2026-12-21T22:00:00.000000Z",
								updatedAt: "2026-12-21T22:00:00.000000Z",
							},
						}),
						stderr: "",
					};
				}
				return { status: 1, stdout: "", stderr: "unexpected" };
			},
		};

		const { runtime, outputs } = createFakeRuntime();
		const res = await handleCapsuleCommand(
			'create "Wave 2 Architecture" --goal "Ship /inspect and /capsule" --decision "Use tern-obj SQLite store" --status owner-accepted --question "Should /capsule peer default to dry-run?" --evidence "test|inspect.test.ts|All assertions pass"',
			runtime,
			deps,
		);

		expect(res).toEqual({ consumed: true });
		const ternCall = calls.find(c => c.cmd === "tern-obj");
		expect(ternCall?.args).toEqual(["--actor", "owner", "capsule", "create", "--json", "-"]);
		const sentPayload = JSON.parse(ternCall?.input ?? "{}") as Record<string, unknown>;
		expect(sentPayload.title).toBe("Wave 2 Architecture");
		expect(sentPayload.goal).toBe("Ship /inspect and /capsule");
		expect(sentPayload.sourceRevision).toBe("feat/demo@abc1234");
		expect(sentPayload.decisions).toEqual([{ text: "Use tern-obj SQLite store", status: "owner-accepted" }]);
		expect(sentPayload.openQuestions).toEqual(["Should /capsule peer default to dry-run?"]);
		expect(sentPayload.evidence).toEqual([{ kind: "test", ref: "inspect.test.ts", summary: "All assertions pass" }]);
		expect(outputs[0]).toContain("Created capsule cap_112233445566: Wave 2 Architecture");
		expect(outputs[0]).toContain("Source revision: feat/demo@abc1234");
	});

	test("derives sanitized goal from session user message without leaking secrets or thinking blocks", async () => {
		let capturedPayload: Record<string, unknown> = {};
		const deps: CapsuleCommandDeps = {
			runCommand: (cmd, _args, opts) => {
				if (cmd === "git") return { status: 1, stdout: "", stderr: "not a repo" };
				capturedPayload = JSON.parse(opts?.input ?? "{}") as Record<string, unknown>;
				return {
					status: 0,
					stdout: JSON.stringify({
						ok: true,
						capsule: {
							schema: "context-capsule@1",
							id: "cap_aabbccddeeff",
							title: capturedPayload.title,
							goal: capturedPayload.goal,
							decisions: [],
							openQuestions: [],
							evidence: [],
							artifacts: [],
							threads: [],
							sourceRevision: null,
							createdBy: "owner",
							createdAt: "2026-12-21T22:00:00.000000Z",
							updatedAt: "2026-12-21T22:00:00.000000Z",
						},
					}),
					stderr: "",
				};
			},
		};

		const { runtime } = createFakeRuntime({
			messages: [
				{
					role: "assistant",
					content: [{ type: "thinking", thinking: "PRIVATE_THOUGHT_DO_NOT_CAPTURE" }],
				},
				{
					role: "user",
					content: "Fix auth header Bearer secret_token_12345678 in proxy",
				},
			],
		});

		await handleCapsuleCommand('create "Proxy Auth"', runtime, deps);
		expect(String(capturedPayload.goal)).toContain("[redacted]");
		expect(String(capturedPayload.goal)).not.toContain("secret_token_12345678");
		expect(String(capturedPayload.goal)).not.toContain("PRIVATE_THOUGHT_DO_NOT_CAPTURE");
	});

	test("lists and shows capsules", async () => {
		const sampleCapsule = {
			schema: "context-capsule@1",
			id: "cap_001122334455",
			title: "DB Migration",
			goal: "Migrate WAL tables",
			decisions: [{ text: "Use BEGIN IMMEDIATE", status: "verified", rationale: "CAS safety" }],
			openQuestions: ["Any migration lock timeout?"],
			evidence: [{ kind: "test", ref: "wal.test.ts", summary: "passed" }],
			artifacts: ["art_1"],
			threads: ["thr_1"],
			sourceRevision: "main@deadbeef",
			createdBy: "owner",
			createdAt: "2026-12-21T22:00:00.000000Z",
			updatedAt: "2026-12-21T22:00:00.000000Z",
		};

		const deps: CapsuleCommandDeps = {
			runCommand: (_cmd, args) => {
				if (args[1] === "list") {
					return { status: 0, stdout: JSON.stringify({ ok: true, capsules: [sampleCapsule] }), stderr: "" };
				}
				if (args[1] === "read") {
					return { status: 0, stdout: JSON.stringify({ ok: true, capsule: sampleCapsule }), stderr: "" };
				}
				return { status: 1, stdout: "", stderr: "unexpected" };
			},
		};

		const { runtime, outputs } = createFakeRuntime();
		await handleCapsuleCommand("list --limit 5", runtime, deps);
		expect(outputs[0]).toContain("cap_001122334455");
		expect(outputs[0]).toContain("DB Migration [main@deadbeef]");

		await handleCapsuleCommand("show cap_001122334455", runtime, deps);
		expect(outputs[1]).toContain("Capsule: cap_001122334455");
		expect(outputs[1]).toContain("[verified] Use BEGIN IMMEDIATE — CAS safety");
		expect(outputs[1]).toContain("Artifacts: art_1");
		expect(outputs[1]).toContain("Threads: thr_1");
	});

	test("/capsule peer projects, warns explicitly when truncated, and publishes via peer context", async () => {
		let publishedInput = "";
		let peerArgs: string[] = [];
		const deps: CapsuleCommandDeps = {
			runCommand: (cmd, args, opts) => {
				if (cmd === "tern-obj") {
					return {
						status: 0,
						stdout: JSON.stringify({
							ok: true,
							decisions: ["[owner-accepted] Use SQLite WAL"],
							arguments: ["Goal: Freeze schemas", "[truncated] capsule:cap_1 omitted 2 decisions"],
							evidence: ["[test] passed"],
							projection: {
								capsuleId: "cap_1",
								sourceRevision: "main@abc1234",
								maxBytes: 11500,
								byteLength: 11420,
								truncated: true,
								omitted: { decisions: 2, arguments: 0, evidence: 1 },
								truncatedItems: { decisions: 0, arguments: 1, evidence: 0 },
								synthesized: [],
								redactedCount: 0,
							},
						}),
						stderr: "",
					};
				}
				if (cmd === "peer") {
					peerArgs = args;
					publishedInput = opts?.input ?? "";
					return { status: 0, stdout: JSON.stringify({ ok: true }), stderr: "" };
				}
				return { status: 1, stdout: "", stderr: "unexpected" };
			},
		};

		const { runtime, outputs } = createFakeRuntime();
		const res = await handleCapsuleCommand("peer cap_1 peer_ref_9", runtime, deps);
		expect(res).toEqual({ consumed: true });
		expect(peerArgs).toEqual(["context", "peer_ref_9", "--publish"]);
		const published = JSON.parse(publishedInput) as Record<string, unknown>;
		expect(Object.keys(published).sort()).toEqual(["arguments", "decisions", "evidence"]);
		expect(outputs[0]).toContain("WARNING: Capsule projection was truncated to fit 11420/11500 bytes");
		expect(outputs[0]).toContain("omitted: 2 decision(s), 1 evidence item(s)");
		expect(outputs[0]).toContain("clipped: 1 argument(s)");
		expect(outputs[0]).toContain("Published capsule cap_1 to peer peer_ref_9");
	});

	test("round-trips create/list/show/project-peer against real tern-obj temp DB", async () => {
		const probe = spawnSync("tern-obj", ["--help"], { encoding: "utf8" });
		if (probe.error) {
			// Skip only if tern-obj is not installed in environment
			return;
		}
		const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-capsule-live-"));
		const dbPath = path.join(tmpDir, "objects.db");
		try {
			const deps: CapsuleCommandDeps = {
				runCommand: (cmd, args, opts) => {
					const finalArgs = cmd === "tern-obj" ? ["--db", dbPath, ...args] : args;
					const r = spawnSync(cmd, finalArgs, {
						cwd: opts?.cwd,
						input: opts?.input,
						encoding: "utf8",
						timeout: 5_000,
					});
					return {
						status: r.status,
						stdout: r.stdout ?? "",
						stderr: r.stderr ?? "",
						error: r.error as NodeJS.ErrnoException | undefined,
					};
				},
			};
			const { runtime, outputs } = createFakeRuntime({ cwd: tmpDir });
			const createRes = await handleCapsuleCommand(
				'create "Live Roundtrip" --goal "Verify v1 schema" --decision "Freeze WAL" --status owner-accepted',
				runtime,
				deps,
			);
			expect(createRes).toEqual({ consumed: true });
			const idMatch = outputs[0]?.match(/cap_[a-f0-9]+/);
			expect(idMatch).toBeTruthy();
			const capId = idMatch![0];

			await handleCapsuleCommand("list", runtime, deps);
			expect(outputs[1]).toContain(capId);

			await handleCapsuleCommand(`show ${capId}`, runtime, deps);
			expect(outputs[2]).toContain("[owner-accepted] Freeze WAL");

			await handleCapsuleCommand(`peer ${capId}`, runtime, deps);
			expect(outputs[3]).toContain(`Peer projection for ${capId}`);
			expect(outputs[3]).toContain("[owner-accepted] Freeze WAL");
		} finally {
			await fs.rm(tmpDir, { recursive: true, force: true });
		}
	});
});
