// pi-sandbox/tests/unit/win32/label.test.ts
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as abi from "../../../src/win32/abi.js";
import { fromNtPath } from "../../../src/win32/ffi.js";
import { clearExemptionMarker, exemptMultiLinkImages, exemptionMarkerPath, formatExemptionLine, readExemptionMarker, writeExemptionMarker } from "../../../src/win32/label.js";
import { HIGH_SID, labelAcl, LOW_SID, MEDIUM_SID, makeLabelApi, plantImage } from "../../fixtures/fake-acl";
import { symlinkOrJunction } from "../../fixtures/links";

let root: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "pi-sandbox-win32-label-"));
});
afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

describe("win32 image exemption", () => {
	it("labels multi-hard-link images with an explicit non-inheritable Medium label and nothing else", () => {
		const ws = join(root, "ws"); const bin = join(ws, "node_modules", ".bin");
		mkdirSync(bin, { recursive: true });
		plantImage(root, bin, "tool.exe");   // 多硬链接镜像
		plantImage(root, bin, "lib.dll");    // 多硬链接，非镜像
		plantImage(root, bin, "UPPER.COM");  // 扩展名大小写无关
		plantImage(root, bin, "data.bin");   // 多硬链接，非镜像
		writeFileSync(join(bin, "single.exe"), "MZ");   // 镜像，单链接
		const { api, calls, pathOf } = makeLabelApi({ tempRoot: root });
		const report = exemptMultiLinkImages(api as never, ws, MEDIUM_SID);
		expect(report).toEqual({ exempted: 2, failures: [] });
		const set = calls.filter((c) => c.name === "setSecurityInfo");
		expect(set.map((c) => fromNtPath(pathOf(c.args[0] as bigint) ?? "").toLowerCase()).sort())
			.toEqual([join(bin, "tool.exe"), join(bin, "UPPER.COM")].map((p) => p.toLowerCase()).sort());
		for (const call of set) expect(call.args.slice(1, 6)).toEqual([abi.SE_FILE_OBJECT, abi.LABEL_SECURITY_INFORMATION, null, null, null]);
		const add = calls.find((c) => c.name === "addMandatoryAce");
		expect(add?.args.slice(1)).toEqual([abi.ACL_REVISION, 0, abi.SYSTEM_MANDATORY_LABEL_NO_WRITE_UP, MEDIUM_SID]);
		const opened = calls.filter((c) => c.name === "createFileW");
		expect(opened).toHaveLength(2);
		for (const open of opened) {
			expect(open.args[1]).toBe(abi.READ_CONTROL | abi.WRITE_OWNER);
			expect(open.args[2]).toBe(abi.FILE_SHARE_READ | abi.FILE_SHARE_WRITE | abi.FILE_SHARE_DELETE);
			expect(open.args[4]).toBe(abi.OPEN_EXISTING);
			expect(open.args[5]).toBe(abi.FILE_FLAG_BACKUP_SEMANTICS | abi.FILE_FLAG_OPEN_REPARSE_POINT);
		}
		// 每个镜像释放一次描述符与一次标签 ACL，并关闭句柄
		expect(calls.filter((c) => c.name === "localFree")).toHaveLength(4);
		expect(calls.filter((c) => c.name === "closeHandle")).toHaveLength(2);
	});
	it.each([["Medium", MEDIUM_SID], ["High", HIGH_SID]])("skips an image that already carries an explicit %s label", (_level, sid) => {
		const ws = join(root, "ws"); mkdirSync(ws); plantImage(root, ws, "tool.exe");
		const { api, calls } = makeLabelApi({ tempRoot: root, securityOf: () => ({ dacl: null, sacl: labelAcl(sid, 0) }) });
		expect(exemptMultiLinkImages(api as never, ws, MEDIUM_SID)).toEqual({ exempted: 1, failures: [] });
		expect(calls.some((c) => c.name === "setSecurityInfo")).toBe(false);
	});
	it.each([
		["an inherited Low", abi.INHERITED_ACE | abi.SUB_CONTAINERS_AND_OBJECTS_INHERIT, LOW_SID],
		["an explicit Low", 0, LOW_SID],
		["an inherited Medium", abi.INHERITED_ACE, MEDIUM_SID],
	])("rewrites %s label", (_level, flags, sid) => {
		const ws = join(root, "ws"); mkdirSync(ws); plantImage(root, ws, "tool.exe");
		const { api, calls } = makeLabelApi({ tempRoot: root, securityOf: () => ({ dacl: null, sacl: labelAcl(sid, flags) }) });
		exemptMultiLinkImages(api as never, ws, MEDIUM_SID);
		expect(calls.filter((c) => c.name === "setSecurityInfo")).toHaveLength(1);
	});
	it("rewrites an unlabeled image and never follows a reparse point that looks like an image", () => {
		const ws = join(root, "ws"); mkdirSync(ws); plantImage(root, ws, "tool.exe");
		mkdirSync(join(ws, "target-dir"));
		symlinkOrJunction(join(ws, "target-dir"), join(ws, "link.exe"));
		const { api, calls } = makeLabelApi({ tempRoot: root });
		exemptMultiLinkImages(api as never, ws, MEDIUM_SID);
		expect(calls.filter((c) => c.name === "setSecurityInfo")).toHaveLength(1);
		expect(calls.some((c) => c.name === "createFileW" && String(c.args[0]).includes("link.exe"))).toBe(false);
	});
	it("collects a failure and keeps going", () => {
		const ws = join(root, "ws"); mkdirSync(ws); plantImage(root, ws, "locked.exe"); plantImage(root, ws, "tool.exe");
		const { api, calls } = makeLabelApi({ tempRoot: root, openFailure: /locked\.exe$/u });
		const report = exemptMultiLinkImages(api as never, ws, MEDIUM_SID);
		expect(report.exempted).toBe(1);
		expect(report.failures).toHaveLength(1);
		expect(fromNtPath(report.failures[0]?.path ?? "")).toBe(join(ws, "locked.exe"));
		expect(report.failures[0]?.error).toMatchObject({ name: "Win32Error", api: "CreateFileW", code: 5 });
		expect(calls.filter((c) => c.name === "setSecurityInfo")).toHaveLength(1);
	});
	it("reports the body error and not a cleanup failure, and still closes the handle", () => {
		const ws = join(root, "ws"); mkdirSync(ws); plantImage(root, ws, "tool.exe");
		const { api, calls } = makeLabelApi({ tempRoot: root, setFailure: /tool\.exe$/u, freeFailure: "all", closeFailure: true });
		const report = exemptMultiLinkImages(api as never, ws, MEDIUM_SID);
		expect(report.exempted).toBe(0);
		expect(report.failures).toHaveLength(1);
		// 原始的 SetSecurityInfo 失败不得被描述符释放/关闭句柄的失败顶掉
		expect(report.failures[0]?.error).toMatchObject({ name: "Win32Error", api: "SetSecurityInfo", code: 5 });
		expect(calls.filter((c) => c.name === "closeHandle")).toHaveLength(1);
	});
	it("preserves the body error when cleanup bindings throw and still closes the handle", () => {
		const ws = join(root, "ws"); mkdirSync(ws); plantImage(root, ws, "tool.exe");
		const { api, calls } = makeLabelApi({ tempRoot: root, setFailure: /tool\.exe$/u, freeThrow: "all", closeThrow: true });
		const report = exemptMultiLinkImages(api as never, ws, MEDIUM_SID);
		expect(report.failures[0]?.error).toMatchObject({ name: "Win32Error", api: "SetSecurityInfo", code: 5 });
		expect(calls.filter((c) => c.name === "closeHandle")).toHaveLength(1);
	});
	it("reports a descriptor release failure once the label was applied", () => {
		const ws = join(root, "ws"); mkdirSync(ws); plantImage(root, ws, "tool.exe");
		const { api, calls } = makeLabelApi({ tempRoot: root, freeFailure: "descriptor" });
		const report = exemptMultiLinkImages(api as never, ws, MEDIUM_SID);
		expect(report.exempted).toBe(1);
		expect(report.failures[0]?.error).toMatchObject({ name: "Win32Error", api: "LocalFree", code: 5 });
		expect(calls.filter((c) => c.name === "closeHandle")).toHaveLength(1);
	});
	it("reports the first cleanup failure when the release and the close both fail", () => {
		const ws = join(root, "ws"); mkdirSync(ws); plantImage(root, ws, "tool.exe");
		const { api, calls } = makeLabelApi({ tempRoot: root, freeFailure: "descriptor", closeFailure: true });
		const report = exemptMultiLinkImages(api as never, ws, MEDIUM_SID);
		expect(report.failures[0]?.error).toMatchObject({ name: "Win32Error", api: "LocalFree", code: 5 });
		// 释放失败也不能让句柄关不上
		expect(calls.filter((c) => c.name === "closeHandle")).toHaveLength(1);
	});
	it("writes, reads and clears the pending exemption marker, tolerating a missing file", () => {
		const ws = join(root, "ws"); mkdirSync(ws);
		const { api } = makeLabelApi({ tempRoot: root });
		const marker = exemptionMarkerPath(api as never, ws);
		expect(marker).toMatch(/dsh-acl-locks[\\/][0-9a-f]{16}\.exempt$/u);
		expect(readExemptionMarker(api as never, ws)).toBeNull();
		const first = join(ws, "first.exe"); const second = join(ws, "second.exe");
		writeExemptionMarker(api as never, ws, { exempted: 0, failures: [{ path: first, error: new Error("x") }, { path: second, error: new Error("y") }] });
		expect(readExemptionMarker(api as never, ws)).toBe(`${first}\n${second}\n`);
		clearExemptionMarker(api as never, ws);
		expect(readExemptionMarker(api as never, ws)).toBeNull();
		expect(() => clearExemptionMarker(api as never, ws)).not.toThrow();
	});
	it("formats the non-fatal stderr line with the first failed path", () => {
		expect(formatExemptionLine({ exempted: 3, failures: [{ path: String.raw`\\?\C:\ws\a.exe`, error: new Error("x") }] }))
			.toBe("windows-acl-label: exempted 3 multi-link image(s); 1 not exempted, first: C:\\ws\\a.exe");
	});
});
