// pi-sandbox/tests/win32-release.test.ts
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as abi from "../src/win32/abi.js";
import { hasCapabilityAce, readAces } from "../src/win32/acl.js";
import { decodeBytes, decodeSidAt, decodeUint16At, fromNtPath } from "../src/win32/ffi.js";
import { inspectEntry, main, release } from "../src/win32/release.js";
import { fakeAcl, labelAcl, LOW_SID, makeLabelApi, MEDIUM_SID, ownedWorkspaceSid, TEMP_SID, USER_SID, WORKSPACE_SID, WORLD_SID } from "./win32/fake-acl";
import { describePosix, describeRealWin32 } from "./win32/platform";

const RELEASE = fileURLToPath(new URL("../src/win32/release.js", import.meta.url));

let root = "";
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "pi-sandbox-win32-release-"));
});
afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

const EXACT_DENY = { type: abi.ACCESS_DENIED_ACE_TYPE, flags: abi.CONTAINER_INHERIT_ACE, mask: abi.FILE_DELETE_CHILD, sid: WORLD_SID };
const FOREIGN_CAPABILITY_ALLOW = { type: abi.ACCESS_ALLOWED_ACE_TYPE, flags: abi.SUB_CONTAINERS_AND_OBJECTS_INHERIT, mask: abi.GRANT_MASK, sid: WORKSPACE_SID };
const USER_ALLOW = { type: abi.ACCESS_ALLOWED_ACE_TYPE, flags: abi.SUB_CONTAINERS_AND_OBJECTS_INHERIT, mask: abi.FILE_ALL_ACCESS, sid: USER_SID };
const TEMP_CAPABILITY = { type: abi.ACCESS_ALLOWED_ACE_TYPE, flags: abi.SUB_CONTAINERS_AND_OBJECTS_INHERIT, mask: abi.GRANT_MASK, sid: TEMP_SID };
const OICIID = abi.SUB_CONTAINERS_AND_OBJECTS_INHERIT | abi.INHERITED_ACE;

function ownedCapabilityAllow(path: string) {
	return { ...FOREIGN_CAPABILITY_ALLOW, sid: ownedWorkspaceSid(realpathSync.native(path)) };
}

function grantedDacl(path: string, extra: Parameters<typeof fakeAcl>[0] = []) {
	return fakeAcl([EXACT_DENY, ownedCapabilityAllow(path), ...extra]);
}

function sidsOf(bytes: Buffer) {
	return readAces(bytes).map((ace) => decodeSidAt(bytes, ace.sidOffset));
}

it("releases a granted root in one call: capability ACEs and the exact deny leave, every other ACE stays in order, the label becomes Medium", () => {
	const ws = mkdtempSync(join(root, "ws-")); mkdirSync(join(ws, "child"));
	const dacl = fakeAcl([
		EXACT_DENY,
		ownedCapabilityAllow(ws),
		{ ...TEMP_CAPABILITY, flags: OICIID },                                             // 继承来的能力 ACE：保留
		FOREIGN_CAPABILITY_ALLOW,                                                         // 外来的同形 ACE：保留并计入形状复核
		USER_ALLOW,                                                                        // 用户的显式 Allow：保留
		{ ...EXACT_DENY, flags: abi.SUB_CONTAINERS_AND_OBJECTS_INHERIT, mask: abi.FILE_DELETE_CHILD | 0x100000 },   // 近失的 deny：保留
	]);
	const { api, calls, wellKnown } = makeLabelApi({ tempRoot: root, rootSecurity: { dacl, sacl: labelAcl(LOW_SID, abi.SUB_CONTAINERS_AND_OBJECTS_INHERIT) } });
	const report = release(api as never, ws);
	const canonical = realpathSync.native(ws);
	expect(report).toEqual({ path: canonical, capabilityAcesRemoved: 1, denyAceRemoved: true, residualLow: 0, residualAces: 0, unopenable: 0, unopenablePaths: [] });
	const apply = calls.find((c) => c.name === "setNamedSecurityInfoW");
	expect(apply?.args.slice(0, 3)).toEqual([canonical, abi.SE_FILE_OBJECT, abi.DACL_SECURITY_INFORMATION | abi.LABEL_SECURITY_INFORMATION]);
	const newDacl = apply?.args[5] as bigint;
	const bytes = decodeBytes(newDacl, 0, decodeUint16At(newDacl, 2));
	expect(sidsOf(bytes)).toEqual([
		{ revision: 1, authority: 4n, subAuthorities: [465295939, 439959006, 1] },
		{ revision: 1, authority: 4n, subAuthorities: [105015370, 174601073] },
		{ revision: 1, authority: 5n, subAuthorities: [21, 1, 2, 3, 1001] },
		{ revision: 1, authority: 1n, subAuthorities: [0] },
	]);
	expect(hasCapabilityAce(newDacl)).toBe(true);
	// 应用的 SACL 就是刚构建的那条显式 Medium 标签
	const add = calls.find((c) => c.name === "addMandatoryAce");
	expect(add?.args.slice(1)).toEqual([abi.ACL_REVISION, 0, abi.SYSTEM_MANDATORY_LABEL_NO_WRITE_UP, wellKnown.get(abi.WinMediumLabelSid)]);
	expect(add?.args[0]).toBe(apply?.args[6]);
});
it("refuses a directory that is not a sandbox root and changes nothing", () => {
	const plain = mkdtempSync(join(root, "plain-"));
	const { api, calls } = makeLabelApi({ tempRoot: root, rootSecurity: { dacl: fakeAcl([USER_ALLOW]), sacl: null } });
	expect(release(api as never, plain)).toEqual({ path: realpathSync.native(plain), error: "not a sandbox authorization root" });
	expect(calls.some((c) => c.name === "setNamedSecurityInfoW" || c.name === "setSecurityInfo")).toBe(false);
});
it("refuses a subdirectory that only carries inherited evidence", () => {
	const ws = mkdtempSync(join(root, "sub-"));
	const { api, calls } = makeLabelApi({ tempRoot: root, rootSecurity: { dacl: fakeAcl([{ ...ownedCapabilityAllow(ws), flags: OICIID }, USER_ALLOW]), sacl: labelAcl(LOW_SID, abi.INHERITED_ACE) } });
	expect(release(api as never, ws)).toEqual({ path: realpathSync.native(ws), error: "not a sandbox authorization root" });
	expect(calls.some((c) => c.name === "setNamedSecurityInfoW")).toBe(false);
});
it("refuses a directory that only carries an explicit Low label (e.g. a system Low directory) and writes nothing", () => {
	const ws = mkdtempSync(join(root, "low-"));
	const { api, calls } = makeLabelApi({ tempRoot: root, rootSecurity: { dacl: fakeAcl([USER_ALLOW]), sacl: labelAcl(LOW_SID, 0) } });
	expect(release(api as never, ws)).toEqual({ path: realpathSync.native(ws), error: "not a sandbox authorization root" });
	expect(calls.some((c) => c.name === "setNamedSecurityInfoW" || c.name === "setSecurityInfo")).toBe(false);
});
it("refuses a directory whose only capability ACE is derived from another path", () => {
	const ws = mkdtempSync(join(root, "other-path-"));
	const other = mkdtempSync(join(root, "other-"));
	const { api, calls } = makeLabelApi({ tempRoot: root, rootSecurity: { dacl: fakeAcl([ownedCapabilityAllow(other), USER_ALLOW]), sacl: null } });
	expect(release(api as never, ws)).toEqual({ path: realpathSync.native(ws), error: "not a sandbox authorization root" });
	expect(calls.some((c) => c.name === "setNamedSecurityInfoW" || c.name === "setSecurityInfo")).toBe(false);
});
it("refuses a directory with a foreign same-shaped capability ACE and writes nothing", () => {
	const ws = mkdtempSync(join(root, "foreign-"));
	const { api, calls } = makeLabelApi({ tempRoot: root, rootSecurity: { dacl: fakeAcl([FOREIGN_CAPABILITY_ALLOW, USER_ALLOW]), sacl: null } });
	expect(release(api as never, ws)).toEqual({ path: realpathSync.native(ws), error: "not a sandbox authorization root" });
	expect(calls.some((c) => c.name === "setNamedSecurityInfoW" || c.name === "setSecurityInfo")).toBe(false);
});
it("proceeds on an explicit owned capability ACE (an already released root)", () => {
	const ws = mkdtempSync(join(root, "again-"));
	const { api } = makeLabelApi({ tempRoot: root, rootSecurity: { dacl: fakeAcl([ownedCapabilityAllow(ws), USER_ALLOW]), sacl: labelAcl(MEDIUM_SID, 0) } });
	expect(release(api as never, ws)).toMatchObject({ capabilityAcesRemoved: 1, denyAceRemoved: false });
});
it("refuses when removal would leave an empty DACL", () => {
	const ws = mkdtempSync(join(root, "empty-"));
	const { api, calls } = makeLabelApi({ tempRoot: root, rootSecurity: { dacl: grantedDacl(ws), sacl: labelAcl(LOW_SID, abi.SUB_CONTAINERS_AND_OBJECTS_INHERIT) } });
	expect(release(api as never, ws)).toEqual({ path: realpathSync.native(ws), error: "releasing would leave an empty DACL" });
	expect(calls.some((c) => c.name === "setNamedSecurityInfoW")).toBe(false);
});
it("preserves a protected DACL", () => {
	const ws = mkdtempSync(join(root, "protected-"));
	const { api, calls } = makeLabelApi({ tempRoot: root, control: abi.SE_DACL_PROTECTED, rootSecurity: { dacl: grantedDacl(ws, [USER_ALLOW]), sacl: labelAcl(LOW_SID, abi.SUB_CONTAINERS_AND_OBJECTS_INHERIT) } });
	expect(release(api as never, ws)).not.toHaveProperty("error");
	expect(calls.find((c) => c.name === "setNamedSecurityInfoW")?.args[2]).toBe(abi.DACL_SECURITY_INFORMATION | abi.LABEL_SECURITY_INFORMATION | abi.PROTECTED_DACL_SECURITY_INFORMATION);
});
it("counts residual labels, residual ACEs and unopenable entries after release", () => {
	const ws = mkdtempSync(join(root, "res-"));
	for (const name of ["low.txt", "ace.txt", "locked.txt", "clean.txt"]) writeFileSync(join(ws, name), "x");
	const { api } = makeLabelApi({
		tempRoot: root,
		rootSecurity: { dacl: grantedDacl(ws, [USER_ALLOW]), sacl: labelAcl(LOW_SID, OICIID) },
		openFailure: /locked\.txt$/u,
		securityOf: (path) => path.endsWith("low.txt") ? { dacl: null, sacl: labelAcl(LOW_SID, abi.INHERITED_ACE) }
			: path.endsWith("ace.txt") ? { dacl: fakeAcl([{ ...TEMP_CAPABILITY, flags: OICIID }]), sacl: null } : { dacl: null, sacl: null },
	});
	const report = release(api as never, ws);
	expect(report).toMatchObject({ residualLow: 1, residualAces: 1, unopenable: 1, unopenablePaths: [join(ws, "locked.txt")] });
	expect(report?.notes).toEqual(["1 entries still carry a Low label", "1 entries still carry a sandbox capability ACE", "1 entries could not be inspected"]);
});
it("includes the released root itself in read-only residual inspection", () => {
	const ws = mkdtempSync(join(root, "root-residual-"));
	const canonical = realpathSync.native(ws);
	const { api, calls } = makeLabelApi({
		tempRoot: root,
		rootSecurity: { dacl: fakeAcl([ownedCapabilityAllow(ws), FOREIGN_CAPABILITY_ALLOW, USER_ALLOW]), sacl: null },
		securityOf: (path) => fromNtPath(path) === canonical ? { dacl: fakeAcl([FOREIGN_CAPABILITY_ALLOW]), sacl: null } : { dacl: null, sacl: null },
	});
	const report = release(api as never, ws);
	expect(report).toMatchObject({ residualAces: 1 });
	const rootOpen = calls.find((call) => call.name === "createFileW" && fromNtPath(String(call.args[0])) === canonical);
	expect(rootOpen?.args[1]).toBe(abi.READ_CONTROL);
	expect(calls.some((call) => call.name === "setSecurityInfo")).toBe(false);
});
it("takes the per-path lock around the read-modify-write", () => {
	const ws = mkdtempSync(join(root, "locked-"));
	const { api, calls } = makeLabelApi({ tempRoot: root, rootSecurity: { dacl: grantedDacl(ws, [USER_ALLOW]), sacl: labelAcl(LOW_SID, abi.SUB_CONTAINERS_AND_OBJECTS_INHERIT) } });
	release(api as never, ws);
	const names = calls.map((c) => c.name);
	const firstOpen = calls.find((call) => call.name === "createFileW");
	expect(firstOpen).toBeDefined();
	expect(String(firstOpen?.args[0])).toMatch(/dsh-acl-locks[\\/][0-9a-f]{16}\.lock$/u);
	expect(names.indexOf("lockFileEx")).toBeLessThan(names.indexOf("getNamedSecurityInfoW"));
	expect(names.indexOf("setNamedSecurityInfoW")).toBeLessThan(names.indexOf("unlockFileEx"));
});
it("fails on a missing directory and on a file without a Win32 call", () => {
	const file = join(root, "file-"); writeFileSync(file, "x");
	const missing = join(root, "missing-");
	const { api, calls } = makeLabelApi({ tempRoot: root });
	expect(release(api as never, missing)).toEqual({ path: missing, error: `not an existing directory: ${missing}` });
	expect(release(api as never, file)).toEqual({ path: file, error: `not an existing directory: ${file}` });
	expect(calls).toEqual([]);
});
it("refuses a reparse point", () => {
	const real = mkdtempSync(join(root, "real-")); const link = join(root, "link-");
	symlinkSync(real, link, process.platform === "win32" ? "junction" : "dir");
	const { api, calls } = makeLabelApi({ tempRoot: root });
	expect(release(api as never, link)).toEqual({ path: link, error: `is a reparse point: ${link}` });
	expect(calls).toEqual([]);
});
it("reports a Win32 failure with the API name, code and path", () => {
	const ws = mkdtempSync(join(root, "denied-"));
	const { api } = makeLabelApi({ tempRoot: root, applyStatus: 5, rootSecurity: { dacl: grantedDacl(ws, [USER_ALLOW]), sacl: labelAcl(LOW_SID, abi.SUB_CONTAINERS_AND_OBJECTS_INHERIT) } });
	const canonical = realpathSync.native(ws);
	expect(release(api as never, ws)).toEqual({ path: canonical, error: `Win32 SetNamedSecurityInfoW failed (5): Access is denied. [release(${canonical})]` });
});
it("preserves the apply failure when cleanup bindings throw and still closes the lock", () => {
	const ws = mkdtempSync(join(root, "apply-cleanup-"));
	const { api, calls } = makeLabelApi({ tempRoot: root, applyStatus: 5, freeThrow: "all", rootSecurity: { dacl: grantedDacl(ws, [USER_ALLOW]), sacl: labelAcl(LOW_SID, abi.SUB_CONTAINERS_AND_OBJECTS_INHERIT) } });
	const canonical = realpathSync.native(ws);
	expect(release(api as never, ws)).toEqual({ path: canonical, error: `Win32 SetNamedSecurityInfoW failed (5): Access is denied. [release(${canonical})]` });
	expect(calls.some((call) => call.name === "setNamedSecurityInfoW")).toBe(true);
	expect(calls.filter((call) => call.name === "closeHandle")).toHaveLength(1);
});
it("preserves an inspect body failure when closing the handle throws", () => {
	const ws = mkdtempSync(join(root, "inspect-body-"));
	const { api, calls } = makeLabelApi({ tempRoot: root, getSecurityFailure: /inspect-body-/u, closeThrow: true });
	expect(() => inspectEntry(api as never, ws)).toThrowError(/GetSecurityInfo/u);
	expect(calls.filter((call) => call.name === "closeHandle")).toHaveLength(1);
});
it("reports the first inspect cleanup failure and still closes the handle", () => {
	const ws = mkdtempSync(join(root, "inspect-cleanup-"));
	const { api, calls } = makeLabelApi({ tempRoot: root, freeThrow: "descriptor", closeThrow: true });
	expect(() => inspectEntry(api as never, ws)).toThrowError("LocalFree binding failed");
	expect(calls.filter((call) => call.name === "closeHandle")).toHaveLength(1);
});
it("reports a failure releasing the descriptor returned by the named security read", () => {
	const ws = mkdtempSync(join(root, "free-"));
	const { api } = makeLabelApi({ tempRoot: root, freeFailure: "descriptor", rootSecurity: { dacl: grantedDacl(ws, [USER_ALLOW]), sacl: labelAcl(LOW_SID, abi.SUB_CONTAINERS_AND_OBJECTS_INHERIT) } });
	expect(release(api as never, ws).error).toContain("LocalFree");
});
describe("release main", () => {
	it("prints one JSON line per directory and exits 0 only when every directory succeeded", async () => {
		const granted = mkdtempSync(join(root, "granted-")); const plain = mkdtempSync(join(root, "plain-"));
		const { api } = makeLabelApi({
			tempRoot: root,
			rootSecurity: (path) => path === realpathSync.native(granted)
				? { dacl: grantedDacl(granted, [USER_ALLOW]), sacl: labelAcl(LOW_SID, abi.SUB_CONTAINERS_AND_OBJECTS_INHERIT) }
				: { dacl: fakeAcl([USER_ALLOW]), sacl: null },
		});
		const lines: string[] = [];
		const stdout = { write: (line: string) => { lines.push(line); } };
		expect(await main([granted, plain], { api, stdout })).toBe(1);
		expect(lines).toHaveLength(2);
		expect(JSON.parse(lines[0])).not.toHaveProperty("error");
		expect(JSON.parse(lines[1])).toEqual({ path: realpathSync.native(plain), error: "not a sandbox authorization root" });
		const freshLines: string[] = [];
		const freshStdout = { write: (line: string) => { freshLines.push(line); } };
		expect(await main([granted], { api, stdout: freshStdout })).toBe(0);
		expect(freshLines).toHaveLength(1);
		expect(JSON.parse(freshLines[0])).not.toHaveProperty("error");
	});
	it("rejects relative paths and an empty argv without touching Win32", async () => {
		const lines: string[] = []; const err: string[] = [];
		const stdout = { write: (line: string) => { lines.push(line); } };
		const stderr = { write: (line: string) => { err.push(line); } };
		const { api, calls } = makeLabelApi({ tempRoot: root });
		expect(await main(["relative\\dir"], { api, stdout, stderr })).toBe(1);
		expect(JSON.parse(lines[0])).toEqual({ path: "relative\\dir", error: "absolute path required: relative\\dir" });
		expect(await main([], { api, stdout, stderr })).toBe(1);
		expect(lines).toHaveLength(1);
		expect(err[0]).toMatch(/^windows-acl-release: usage: /u);
		expect(calls).toEqual([]);
	});
});

// 入口是真实进程：它会先解析 Win32 绑定表，所以只能在 Windows 上验证输出契约。
describeRealWin32("release entry (needs the Win32 API)", () => {
	it("mirrors the exit code and prints one JSON line as the entry point", () => {
		const plain = join(root, "plain-"); mkdirSync(plain);
		const result = spawnSync(process.execPath, [RELEASE, plain], { encoding: "utf8" });
		expect(result.status).toBe(1);
		expect(JSON.parse(result.stdout.trim())).toEqual({ path: realpathSync.native(plain), error: "not a sandbox authorization root" });
	});
});

// 反向线索：非 Windows 上同一入口必须 fail-closed（签名行 + 非零退出，stdout 为空）。
describePosix("release entry off Windows", () => {
	it("fails closed with the signature line", () => {
		const result = spawnSync(process.execPath, [RELEASE, tmpdir()], { encoding: "utf8" });
		expect(result.status).toBe(1);
		expect(result.stdout).toBe("");
		expect(result.stderr.startsWith("windows-acl-release: ")).toBe(true);
	});
});
