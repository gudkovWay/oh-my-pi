import { spawnSync } from "node:child_process";
import { errorMessage } from "@oh-my-pi/pi-utils";
import { parseCommandArgs } from "../utils/command-args";
import { commandConsumed, parseSubcommand, usage } from "./helpers/parse";
import type { SlashCommandRuntime, SlashCommandSpec } from "./types";

export type CapsuleDecisionStatus = "proposed" | "owner-accepted" | "verified" | "superseded";

export interface CapsuleDecision {
	text: string;
	status: CapsuleDecisionStatus;
	rationale?: string;
}

export interface CapsuleEvidence {
	kind: string;
	ref: string;
	summary: string;
}

export interface ContextCapsule {
	schema: "context-capsule@1";
	id: string;
	title: string;
	goal: string;
	decisions: CapsuleDecision[];
	openQuestions: string[];
	evidence: CapsuleEvidence[];
	artifacts: string[];
	threads: string[];
	sourceRevision?: string | null;
	createdBy: string;
	createdAt: string;
	updatedAt: string;
}

export interface CapsulePeerProjection {
	ok: true;
	decisions: string[];
	arguments: string[];
	evidence: string[];
	projection: {
		capsuleId: string;
		sourceRevision?: string | null;
		maxBytes: number;
		byteLength: number;
		truncated: boolean;
		omitted: { decisions: number; arguments: number; evidence: number };
		truncatedItems: { decisions: number; arguments: number; evidence: number };
		synthesized: string[];
		redactedCount: number;
	};
}

export interface CommandRunResult {
	status: number | null;
	stdout: string;
	stderr: string;
	error?: NodeJS.ErrnoException;
}

export interface CapsuleCommandDeps {
	runCommand?: (
		cmd: string,
		args: string[],
		options?: { cwd?: string; input?: string; timeoutMs?: number },
	) => CommandRunResult;
}

const VALID_DECISION_STATUSES = new Set<CapsuleDecisionStatus>([
	"proposed",
	"owner-accepted",
	"verified",
	"superseded",
]);

const SECRET_PATTERNS: readonly RegExp[] = [
	/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/gi,
	/\botm_[A-Za-z0-9_-]{8,}\b/g,
	/\bsk-[A-Za-z0-9_-]{12,}\b/g,
	/\bgh[pousr]_[A-Za-z0-9_]{12,}\b/g,
	/\bglpat-[A-Za-z0-9_-]{12,}\b/g,
	/\b(?:token|secret|password|api[_-]?key)\s*[:=]\s*\S+/gi,
];

const CAPSULE_USAGE = [
	"Context Capsule commands (backed by tern-obj):",
	"  /capsule create <title> [--goal <text>] [--decision <text>] [--status proposed|owner-accepted|verified|superseded]",
	"                          [--question <text>] [--evidence <text>] [--artifact <id>] [--thread <id>]",
	"  /capsule list [--limit <n>]",
	"  /capsule show <id>",
	"  /capsule peer <id> [peer-ref] [--max-bytes <n>] [--dry-run]",
	"  /capsule help",
].join("\n");

function defaultRunCommand(
	cmd: string,
	args: string[],
	options?: { cwd?: string; input?: string; timeoutMs?: number },
): CommandRunResult {
	const result = spawnSync(cmd, args, {
		cwd: options?.cwd,
		input: options?.input,
		encoding: "utf8",
		timeout: options?.timeoutMs ?? 5_000,
	});
	return {
		status: result.status,
		stdout: result.stdout ?? "",
		stderr: result.stderr ?? "",
		error: result.error as NodeJS.ErrnoException | undefined,
	};
}

function sanitizeText(raw: string, maxChars = 400): string {
	let clean = raw.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ");
	for (const pattern of SECRET_PATTERNS) {
		clean = clean.replace(pattern, "[redacted]");
	}
	clean = clean.replace(/\s+/g, " ").trim();
	return clean.length > maxChars ? `${clean.slice(0, maxChars - 1)}…` : clean;
}

function deriveSessionGoal(runtime: SlashCommandRuntime, fallbackTitle: string): string {
	const session = runtime.session as Partial<SlashCommandRuntime["session"]>;
	const sessionName = typeof session.sessionName === "string" ? session.sessionName.trim() : "";
	if (sessionName) {
		return sanitizeText(sessionName, 300);
	}
	const messages = Array.isArray(session.messages) ? session.messages : [];
	for (let i = messages.length - 1; i >= 0; i -= 1) {
		const msg = messages[i] as { role?: unknown; content?: unknown } | undefined;
		if (!msg || msg.role !== "user") continue;
		if (typeof msg.content === "string" && msg.content.trim()) {
			return sanitizeText(msg.content, 300);
		}
		if (Array.isArray(msg.content)) {
			const textParts = msg.content
				.filter((part): part is { type: "text"; text: string } => {
					return (
						Boolean(part) &&
						typeof part === "object" &&
						(part as { type?: unknown }).type === "text" &&
						typeof (part as { text?: unknown }).text === "string"
					);
				})
				.map(part => part.text)
				.join(" ")
				.trim();
			if (textParts) return sanitizeText(textParts, 300);
		}
	}
	return sanitizeText(fallbackTitle, 300);
}

function resolveGitSourceRevision(cwd: string, run: NonNullable<CapsuleCommandDeps["runCommand"]>): string | undefined {
	const shaRes = run("git", ["rev-parse", "--short", "HEAD"], { cwd, timeoutMs: 2_000 });
	if (shaRes.error || shaRes.status !== 0) return undefined;
	const sha = shaRes.stdout.trim();
	if (!sha) return undefined;
	const branchRes = run("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd, timeoutMs: 2_000 });
	const branch = !branchRes.error && branchRes.status === 0 ? branchRes.stdout.trim() : "";
	if (branch && branch !== "HEAD") {
		return `${branch}@${sha}`;
	}
	return sha;
}

function invokeTernObj<T>(
	args: string[],
	deps: CapsuleCommandDeps,
	options?: { cwd?: string; input?: string },
): { ok: true; data: T } | { ok: false; error: string } {
	const run = deps.runCommand ?? defaultRunCommand;
	const res = run("tern-obj", args, { cwd: options?.cwd, input: options?.input, timeoutMs: 5_000 });
	if (res.error) {
		if (res.error.code === "ENOENT") {
			return { ok: false, error: "tern-obj CLI is not installed or not in PATH." };
		}
		return { ok: false, error: `Failed to run tern-obj: ${res.error.message}` };
	}
	const raw = res.stdout.trim();
	let parsed: unknown;
	if (raw) {
		try {
			parsed = JSON.parse(raw);
		} catch {
			return {
				ok: false,
				error: `tern-obj returned invalid JSON (exit ${res.status ?? "?"}): ${raw.slice(0, 200)}`,
			};
		}
	}
	if (res.status !== 0) {
		const errObj = (parsed as { error?: { code?: string; message?: string } } | undefined)?.error;
		if (errObj?.message) {
			return { ok: false, error: `${errObj.code ?? "error"}: ${errObj.message}` };
		}
		return { ok: false, error: res.stderr.trim() || `tern-obj failed with exit code ${res.status ?? "?"}` };
	}
	if (!parsed || typeof parsed !== "object" || (parsed as { ok?: unknown }).ok !== true) {
		return { ok: false, error: "Unexpected response from tern-obj." };
	}
	return { ok: true, data: parsed as T };
}

interface ParsedCreateArgs {
	title: string;
	goal?: string;
	decisions: CapsuleDecision[];
	openQuestions: string[];
	evidence: CapsuleEvidence[];
	artifacts: string[];
	threads: string[];
	error?: string;
}

function parseEvidenceArg(raw: string): CapsuleEvidence {
	const parts = raw.split("|").map(part => part.trim());
	if (parts.length >= 3) {
		return {
			kind: parts[0] || "note",
			ref: parts[1] || "session",
			summary: parts.slice(2).join(" | "),
		};
	}
	if (parts.length === 2) {
		return { kind: "note", ref: parts[0] || "session", summary: parts[1] || parts[0] || raw };
	}
	return { kind: "note", ref: "session", summary: raw };
}

function parseCreateArgs(rest: string): ParsedCreateArgs {
	let tokens: string[];
	try {
		tokens = parseCommandArgs(rest, { strict: true });
	} catch (err) {
		return {
			title: "",
			decisions: [],
			openQuestions: [],
			evidence: [],
			artifacts: [],
			threads: [],
			error: errorMessage(err),
		};
	}

	const titleParts: string[] = [];
	let goal: string | undefined;
	const decisions: CapsuleDecision[] = [];
	const openQuestions: string[] = [];
	const evidence: CapsuleEvidence[] = [];
	const artifacts: string[] = [];
	const threads: string[] = [];
	let defaultStatus: CapsuleDecisionStatus = "proposed";

	for (let i = 0; i < tokens.length; i += 1) {
		const token = tokens[i]!;
		if (token === "--goal") {
			const val = tokens[++i];
			if (!val)
				return {
					title: "",
					decisions,
					openQuestions,
					evidence,
					artifacts,
					threads,
					error: "Missing value for --goal",
				};
			goal = val;
			continue;
		}
		if (token === "--decision") {
			const val = tokens[++i];
			if (!val)
				return {
					title: "",
					decisions,
					openQuestions,
					evidence,
					artifacts,
					threads,
					error: "Missing value for --decision",
				};
			decisions.push({ text: sanitizeText(val, 500), status: defaultStatus });
			continue;
		}
		if (token === "--status") {
			const val = tokens[++i] as CapsuleDecisionStatus | undefined;
			if (!val || !VALID_DECISION_STATUSES.has(val)) {
				return {
					title: "",
					decisions,
					openQuestions,
					evidence,
					artifacts,
					threads,
					error: "Invalid --status. Use proposed, owner-accepted, verified, or superseded.",
				};
			}
			if (decisions.length > 0) {
				decisions[decisions.length - 1]!.status = val;
			} else {
				defaultStatus = val;
			}
			continue;
		}
		if (token === "--rationale") {
			const val = tokens[++i];
			if (!val)
				return {
					title: "",
					decisions,
					openQuestions,
					evidence,
					artifacts,
					threads,
					error: "Missing value for --rationale",
				};
			if (decisions.length === 0) {
				return {
					title: "",
					decisions,
					openQuestions,
					evidence,
					artifacts,
					threads,
					error: "--rationale must follow --decision",
				};
			}
			decisions[decisions.length - 1]!.rationale = sanitizeText(val, 500);
			continue;
		}
		if (token === "--question") {
			const val = tokens[++i];
			if (!val)
				return {
					title: "",
					decisions,
					openQuestions,
					evidence,
					artifacts,
					threads,
					error: "Missing value for --question",
				};
			openQuestions.push(sanitizeText(val, 400));
			continue;
		}
		if (token === "--evidence") {
			const val = tokens[++i];
			if (!val)
				return {
					title: "",
					decisions,
					openQuestions,
					evidence,
					artifacts,
					threads,
					error: "Missing value for --evidence",
				};
			evidence.push(parseEvidenceArg(sanitizeText(val, 500)));
			continue;
		}
		if (token === "--artifact") {
			const val = tokens[++i];
			if (!val)
				return {
					title: "",
					decisions,
					openQuestions,
					evidence,
					artifacts,
					threads,
					error: "Missing value for --artifact",
				};
			artifacts.push(val.trim());
			continue;
		}
		if (token === "--thread") {
			const val = tokens[++i];
			if (!val)
				return {
					title: "",
					decisions,
					openQuestions,
					evidence,
					artifacts,
					threads,
					error: "Missing value for --thread",
				};
			threads.push(val.trim());
			continue;
		}
		if (token.startsWith("--")) {
			return {
				title: "",
				decisions,
				openQuestions,
				evidence,
				artifacts,
				threads,
				error: `Unknown option: ${token}`,
			};
		}
		titleParts.push(token);
	}

	const title = titleParts.join(" ").trim();
	if (!title) {
		return {
			title: "",
			decisions,
			openQuestions,
			evidence,
			artifacts,
			threads,
			error: "Usage: /capsule create <title> [--goal <text>] [--decision <text>] [--question <text>] [--evidence <text>]",
		};
	}

	return { title, goal, decisions, openQuestions, evidence, artifacts, threads };
}

function formatCapsuleDetail(capsule: ContextCapsule): string {
	const lines: string[] = [
		`Capsule: ${capsule.id}`,
		`Title: ${capsule.title}`,
		`Goal: ${capsule.goal}`,
		`Source revision: ${capsule.sourceRevision || "none"}`,
		`Created by: ${capsule.createdBy} (${capsule.createdAt})`,
	];

	if (capsule.decisions.length > 0) {
		lines.push(`Decisions (${capsule.decisions.length}):`);
		for (const d of capsule.decisions) {
			const rationale = d.rationale ? ` — ${d.rationale}` : "";
			lines.push(`  - [${d.status}] ${d.text}${rationale}`);
		}
	} else {
		lines.push("Decisions: none");
	}

	if (capsule.openQuestions.length > 0) {
		lines.push(`Open questions (${capsule.openQuestions.length}):`);
		for (const q of capsule.openQuestions) {
			lines.push(`  - ${q}`);
		}
	}

	if (capsule.evidence.length > 0) {
		lines.push(`Evidence (${capsule.evidence.length}):`);
		for (const ev of capsule.evidence) {
			lines.push(`  - [${ev.kind}] ${ev.ref}: ${ev.summary}`);
		}
	}

	if (capsule.artifacts.length > 0) {
		lines.push(`Artifacts: ${capsule.artifacts.join(", ")}`);
	}
	if (capsule.threads.length > 0) {
		lines.push(`Threads: ${capsule.threads.join(", ")}`);
	}

	return lines.join("\n");
}

function formatTruncationWarning(proj: CapsulePeerProjection["projection"]): string {
	const omittedParts: string[] = [];
	if (proj.omitted.decisions > 0) omittedParts.push(`${proj.omitted.decisions} decision(s)`);
	if (proj.omitted.arguments > 0) omittedParts.push(`${proj.omitted.arguments} argument(s)`);
	if (proj.omitted.evidence > 0) omittedParts.push(`${proj.omitted.evidence} evidence item(s)`);
	const clippedParts: string[] = [];
	if (proj.truncatedItems.decisions > 0) clippedParts.push(`${proj.truncatedItems.decisions} decision(s)`);
	if (proj.truncatedItems.arguments > 0) clippedParts.push(`${proj.truncatedItems.arguments} argument(s)`);
	if (proj.truncatedItems.evidence > 0) clippedParts.push(`${proj.truncatedItems.evidence} evidence item(s)`);

	const details: string[] = [];
	if (omittedParts.length > 0) details.push(`omitted: ${omittedParts.join(", ")}`);
	if (clippedParts.length > 0) details.push(`clipped: ${clippedParts.join(", ")}`);
	const detailText = details.length > 0 ? ` (${details.join("; ")})` : "";
	return `WARNING: Capsule projection was truncated to fit ${proj.byteLength}/${proj.maxBytes} bytes${detailText}.`;
}

export async function handleCapsuleCommand(args: string, runtime: SlashCommandRuntime, deps: CapsuleCommandDeps = {}) {
	const run = deps.runCommand ?? defaultRunCommand;
	const { verb, rest } = parseSubcommand(args);

	if (!verb || verb === "help") {
		await runtime.output(CAPSULE_USAGE);
		return commandConsumed();
	}

	if (verb === "create") {
		const parsed = parseCreateArgs(rest);
		if (parsed.error) return usage(parsed.error, runtime);
		const goal = parsed.goal ? sanitizeText(parsed.goal, 500) : deriveSessionGoal(runtime, parsed.title);
		const sourceRevision = resolveGitSourceRevision(runtime.cwd, run);

		const payload: Record<string, unknown> = {
			title: sanitizeText(parsed.title, 200),
			goal,
			decisions: parsed.decisions,
			openQuestions: parsed.openQuestions,
			evidence: parsed.evidence,
			artifacts: parsed.artifacts,
			threads: parsed.threads,
			...(sourceRevision ? { sourceRevision } : {}),
		};

		const res = invokeTernObj<{ ok: true; capsule: ContextCapsule }>(
			["--actor", "owner", "capsule", "create", "--json", "-"],
			deps,
			{ cwd: runtime.cwd, input: JSON.stringify(payload) },
		);
		if (!res.ok) return usage(`Capsule create failed: ${res.error}`, runtime);
		const cap = res.data.capsule;
		await runtime.output(
			[
				`Created capsule ${cap.id}: ${cap.title}`,
				`  Goal: ${cap.goal}`,
				`  Source revision: ${cap.sourceRevision || "none"}`,
				`  Decisions: ${cap.decisions.length}, Open questions: ${cap.openQuestions.length}, Evidence: ${cap.evidence.length}`,
			].join("\n"),
		);
		return commandConsumed();
	}

	if (verb === "list") {
		const tokens = parseCommandArgs(rest);
		const cliArgs = ["capsule", "list"];
		for (let i = 0; i < tokens.length; i += 1) {
			if (tokens[i] === "--limit") {
				const val = tokens[++i];
				if (!val || !/^\d+$/.test(val)) return usage("Usage: /capsule list [--limit <n>]", runtime);
				cliArgs.push("--limit", val);
			} else {
				return usage(`Unknown option for /capsule list: ${tokens[i]}`, runtime);
			}
		}
		const res = invokeTernObj<{ ok: true; capsules: ContextCapsule[] }>(cliArgs, deps, { cwd: runtime.cwd });
		if (!res.ok) return usage(`Capsule list failed: ${res.error}`, runtime);
		const capsules = res.data.capsules;
		if (capsules.length === 0) {
			await runtime.output("No context capsules stored.");
			return commandConsumed();
		}
		const lines = [`Context capsules (${capsules.length}):`];
		for (const cap of capsules) {
			const rev = cap.sourceRevision ? ` [${cap.sourceRevision}]` : "";
			lines.push(
				`  ${cap.id}  ${cap.title}${rev} (decisions: ${cap.decisions.length}, questions: ${cap.openQuestions.length})`,
			);
		}
		await runtime.output(lines.join("\n"));
		return commandConsumed();
	}

	if (verb === "show" || verb === "read") {
		const id = parseCommandArgs(rest)[0]?.trim();
		if (!id) return usage("Usage: /capsule show <id>", runtime);
		const res = invokeTernObj<{ ok: true; capsule: ContextCapsule }>(["capsule", "read", "--id", id], deps, {
			cwd: runtime.cwd,
		});
		if (!res.ok) return usage(`Capsule show failed: ${res.error}`, runtime);
		await runtime.output(formatCapsuleDetail(res.data.capsule));
		return commandConsumed();
	}

	if (verb === "peer") {
		const tokens = parseCommandArgs(rest);
		let id: string | undefined;
		let peerRef: string | undefined;
		let maxBytes: string | undefined;
		let dryRun = false;

		for (let i = 0; i < tokens.length; i += 1) {
			const token = tokens[i]!;
			if (token === "--max-bytes") {
				const val = tokens[++i];
				if (!val || !/^\d+$/.test(val))
					return usage("Usage: /capsule peer <id> [peer-ref] [--max-bytes <n>] [--dry-run]", runtime);
				maxBytes = val;
			} else if (token === "--dry-run") {
				dryRun = true;
			} else if (token.startsWith("--")) {
				return usage(`Unknown option for /capsule peer: ${token}`, runtime);
			} else if (!id) {
				id = token;
			} else if (!peerRef) {
				peerRef = token;
			} else {
				return usage("Usage: /capsule peer <id> [peer-ref] [--max-bytes <n>] [--dry-run]", runtime);
			}
		}

		if (!id) {
			return usage("Usage: /capsule peer <id> [peer-ref] [--max-bytes <n>] [--dry-run]", runtime);
		}

		const projectArgs = ["capsule", "project-peer", "--id", id];
		if (maxBytes) projectArgs.push("--max-bytes", maxBytes);

		const projRes = invokeTernObj<CapsulePeerProjection>(projectArgs, deps, { cwd: runtime.cwd });
		if (!projRes.ok) return usage(`Capsule peer projection failed: ${projRes.error}`, runtime);

		const data = projRes.data;
		const lines: string[] = [];
		if (data.projection.truncated) {
			lines.push(formatTruncationWarning(data.projection));
		}

		if (peerRef && !dryRun) {
			const peerPayload = JSON.stringify({
				decisions: data.decisions,
				arguments: data.arguments,
				evidence: data.evidence,
			});
			const publishRes = run("peer", ["context", peerRef, "--publish"], {
				cwd: runtime.cwd,
				input: peerPayload,
				timeoutMs: 5_000,
			});
			if (publishRes.error) {
				const msg =
					publishRes.error.code === "ENOENT"
						? "peer CLI is not installed or not in PATH."
						: publishRes.error.message;
				lines.push(`Failed to publish to peer ${peerRef}: ${msg}`);
				await runtime.output(lines.join("\n"));
				return commandConsumed({ failed: true });
			}
			if (publishRes.status !== 0) {
				const detail = publishRes.stderr.trim() || publishRes.stdout.trim() || `exit ${publishRes.status ?? "?"}`;
				lines.push(`Failed to publish to peer ${peerRef}: ${detail}`);
				await runtime.output(lines.join("\n"));
				return commandConsumed({ failed: true });
			}
			lines.push(
				`Published capsule ${id} to peer ${peerRef} (${data.projection.byteLength}/${data.projection.maxBytes} bytes, decisions: ${data.decisions.length}, arguments: ${data.arguments.length}, evidence: ${data.evidence.length}).`,
			);
			await runtime.output(lines.join("\n"));
			return commandConsumed();
		}

		lines.push(
			`Peer projection for ${id} (${data.projection.byteLength}/${data.projection.maxBytes} bytes):`,
			`  Decisions (${data.decisions.length}): ${data.decisions.join(" | ")}`,
			`  Arguments (${data.arguments.length}): ${data.arguments.join(" | ") || "none"}`,
			`  Evidence (${data.evidence.length}): ${data.evidence.join(" | ")}`,
		);
		if (!peerRef) {
			lines.push(`Pass a peer ref to publish: /capsule peer ${id} <peer-ref>`);
		}
		await runtime.output(lines.join("\n"));
		return commandConsumed();
	}

	return usage(`Unknown /capsule subcommand: ${verb}\n\n${CAPSULE_USAGE}`, runtime);
}

export const BUILTIN_CAPSULE_SLASH_COMMANDS: ReadonlyArray<SlashCommandSpec> = [
	{
		name: "capsule",
		icon: "memory",
		description: "Create, inspect, and project context capsules via tern-obj",
		acpDescription: "Manage shared context capsules (tern-obj)",
		acpInputHint: "<create|list|show|peer>",
		subcommands: [
			{
				name: "create",
				description: "Create a context capsule from the current session",
				usage: "<title> [--goal ...]",
			},
			{ name: "list", description: "List stored context capsules", usage: "[--limit <n>]" },
			{ name: "show", description: "Show details of a context capsule", usage: "<id>" },
			{ name: "peer", description: "Project a capsule and publish via peer context", usage: "<id> [peer-ref]" },
			{ name: "help", description: "Show /capsule usage" },
		],
		allowArgs: true,
		handle: async (command, runtime) => handleCapsuleCommand(command.args, runtime),
	},
];
