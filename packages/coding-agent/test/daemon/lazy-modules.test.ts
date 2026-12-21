import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { DaemonModule, LazyDaemonModule } from "../../src/daemon/module";
import { DAEMON_MODULES } from "../../src/daemon/modules";
import { DaemonStore } from "../../src/daemon/store";
import { type UnitConnection, UnitTable } from "../../src/daemon/units";

const CONNECTION: UnitConnection = {
	client: { connectionId: "lazy-test", pid: process.pid, build: "test" },
	closed: false,
	send() {},
};

describe("daemon lazy modules", () => {
	let dir: string;
	let store: DaemonStore;

	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-daemon-lazy-"));
		store = DaemonStore.open(path.join(dir, "daemon.db"));
	});

	afterEach(async () => {
		store.close();
		await fs.rm(dir, { recursive: true, force: true });
	});

	it("advertises matching kind and version for every registered lazy module", async () => {
		for (const descriptor of DAEMON_MODULES) {
			const loaded = await descriptor.load();
			expect(loaded.kind).toBe(descriptor.kind);
			expect(loaded.version).toBe(descriptor.version);
		}
	});

	it("defers loading until first call/open, deduplicates concurrent loads, and only disposes loaded modules", async () => {
		let unusedLoads = 0;
		let usedLoads = 0;
		let usedInits = 0;
		let usedDisposes = 0;

		const unused: LazyDaemonModule = {
			kind: "unused-mod",
			version: 7,
			async load() {
				unusedLoads++;
				throw new Error("unused module should never load");
			},
		};

		const usedImpl: DaemonModule = {
			kind: "used-mod",
			version: 3,
			policy: () => ({ hold: "leases", idleMs: 0, onIdle: "stop", restart: "no", survive: "none" }),
			init() {
				usedInits++;
			},
			open() {
				throw new Error("no units");
			},
			async call(_ctx, method) {
				return { echoed: method };
			},
			async dispose() {
				usedDisposes++;
			},
		};

		const used: LazyDaemonModule = {
			kind: "used-mod",
			version: 3,
			async load() {
				usedLoads++;
				await Bun.sleep(10);
				return usedImpl;
			},
		};

		const table = new UnitTable({
			store,
			modules: [unused, used],
			resumed: false,
			leaseGraceMs: 1_000,
			onLivenessChange() {},
		});

		await table.start();
		expect(table.caps()).toEqual({ "unused-mod": 7, "used-mod": 3 });
		expect(unusedLoads).toBe(0);
		expect(usedLoads).toBe(0);
		expect(usedInits).toBe(0);

		const [first, second] = await Promise.all([
			table.call(CONNECTION, { op: "call", module: "used-mod", method: "ping" }),
			table.call(CONNECTION, { op: "call", module: "used-mod", method: "pong" }),
		]);
		expect(first.result).toEqual({ echoed: "ping" });
		expect(second.result).toEqual({ echoed: "pong" });
		expect(usedLoads).toBe(1);
		expect(usedInits).toBe(1);
		expect(unusedLoads).toBe(0);

		await table.shutdown();
		expect(usedDisposes).toBe(1);
		expect(unusedLoads).toBe(0);
	});
});
