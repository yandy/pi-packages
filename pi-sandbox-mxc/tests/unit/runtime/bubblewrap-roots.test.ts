import { describe, expect, it } from "vitest";
import { discoverBubblewrapReadonlyRoots } from "../../../src/runtime/bubblewrap-roots.js";

interface FixtureOptions {
	unreadable?: readonly string[];
	realpaths?: Readonly<Record<string, string>>;
	readdirError?: Error;
}

function fixture(entries: readonly string[], options: FixtureOptions = {}) {
	const unreadable = new Set(options.unreadable ?? []);
	return {
		readdir: (root: string) => {
			expect(root).toBe("/");
			if (options.readdirError !== undefined) throw options.readdirError;
			return [...entries];
		},
		access: (target: string) => {
			if (unreadable.has(target)) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
		},
		stat: () => ({ isDirectory: () => true }),
		realpath: (target: string) => options.realpaths?.[target]
			?? (target.length > 1 ? target.replace(/\/+$/u, "") : "/"),
	};
}

describe("discoverBubblewrapReadonlyRoots", () => {
	it("excludes private /dev and /proc, unreadable entries and exact writable roots", () => {
		const deps = fixture(["usr", "tmp", "home", "proc", "dev", "root", "work", "opt"], {
			unreadable: ["/root"],
		});
		expect(discoverBubblewrapReadonlyRoots(["/work/"], deps)).toEqual([
			"/home",
			"/opt",
			"/tmp",
			"/usr",
		]);
	});

	it("drops every top-level spelling that shares a real path with a writable root", () => {
		const deps = fixture(["data", "link", "usr"], {
			realpaths: { "/link": "/data", "/data": "/data" },
		});
		expect(discoverBubblewrapReadonlyRoots(["/link"], deps)).toEqual(["/usr"]);
	});

	it("does not leave a more-specific read-only alias inside a writable root", () => {
		const deps = fixture(["usr", "bin", "sbin", "lib", "home"], {
			realpaths: { "/bin": "/usr/bin", "/sbin": "/usr/sbin", "/lib": "/usr/lib" },
		});
		expect(discoverBubblewrapReadonlyRoots(["/usr"], deps)).toEqual(["/home"]);
	});

	it.each([
		["/tmp/dev-alias", "/dev", /backend-managed/u],
		["/tmp/proc-alias", "/proc", /backend-managed/u],
		["/tmp/root-alias", "/", /filesystem root/u],
	])("rejects write root %s through its resolved alias", (root, realpath, pattern) => {
		const deps = fixture(["usr"], { realpaths: { [root]: realpath } });
		expect(() => discoverBubblewrapReadonlyRoots([root], deps)).toThrow(pattern);
	});

	it("fails closed when the root directory cannot be enumerated", () => {
		const error = new Error("root read failed");
		const deps = fixture([], { readdirError: error });
		expect(() => discoverBubblewrapReadonlyRoots([], deps)).toThrow(error);
	});
});
