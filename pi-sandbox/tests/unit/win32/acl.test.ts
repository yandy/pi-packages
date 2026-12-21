// pi-sandbox/tests/unit/win32/acl.test.ts
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import koffi from "koffi";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as abi from "../../../src/win32/abi.js";
import { buildExplicitAccess, buildLabelAcl, grantWrite, hasCapabilityAce, hasExactGrant, isExactDenyAce, lockFilePath, readAces, withPathLock } from "../../../src/win32/acl.js";
import { EXTRA_SID, fakeAcl, TEMP_SID, USER_SID } from "../../fixtures/fake-acl";

const PVOID = koffi.pointer("void");

// withPathLock 会真的 mkdir：锁文件根走隔离临时目录，不写进仓库 cwd。
let tempRoot = "";
beforeEach(() => {
	tempRoot = mkdtempSync(join(tmpdir(), "pi-sandbox-win32-acl-"));
});
afterEach(() => {
	rmSync(tempRoot, { recursive: true, force: true });
});

/** 分配一块原生内存并写入给定字节。 */
function allocBytes(bytes: Buffer): bigint {
	const pointer = koffi.alloc("uint8", bytes.length) as unknown as bigint;
	koffi.encode(pointer as never, "uint8", bytes, bytes.length);
	return pointer;
}

/** 造一个只够 sameSidAt/getLengthSid 读取的最小 SID，返回其指针。 */
function fakeSid(subAuthority: number): bigint {
	const sid = Buffer.alloc(12);
	sid.writeUInt8(1, 0); // revision
	sid.writeUInt8(1, 1); // 1 sub-authority
	sid.writeUInt32LE(subAuthority, 8);
	return allocBytes(sid);
}

const WORKSPACE_SID = fakeSid(0x1111);
const LOW_SID = fakeSid(0x2222);
const WORLD_SID = fakeSid(0x3333);
const MEDIUM_SID = fakeSid(0x4444);

/** 写一个 ACE（头 4 + 掩码 4 + 内联 SID 12），返回下一个偏移。 */
function writeAce(acl: Buffer, offset: number, type: number, flags: number, mask: number, sidPointer: bigint): number {
	acl.writeUInt8(type, offset);
	acl.writeUInt8(flags, offset + 1);
	acl.writeUInt16LE(24, offset + 2);
	acl.writeUInt32LE(mask, offset + 4);
	Buffer.from(koffi.decode(sidPointer as never, "uint8", 12) as number[]).copy(acl, offset + 8);
	return offset + 24;
}

/** 造一个 ACL（按需含精确允许/拒绝/标签 ACE），返回其原生指针。 */
function buildAcl(options: { grant?: boolean; deny?: boolean; label?: boolean; denyInheritance?: number; labelInheritance?: number; labelSid?: bigint }): bigint {
	const count = (options.grant ? 1 : 0) + (options.deny ? 1 : 0) + (options.label ? 1 : 0);
	const acl = Buffer.alloc(8 + count * 24);
	acl.writeUInt16LE(2, 0); // AclRevision
	acl.writeUInt16LE(acl.length, 2); // AclSize
	acl.writeUInt16LE(count, 4); // AceCount
	let offset = 8;
	if (options.deny) offset = writeAce(acl, offset, abi.ACCESS_DENIED_ACE_TYPE, options.denyInheritance ?? abi.CONTAINER_INHERIT_ACE, abi.FILE_DELETE_CHILD, WORLD_SID);
	if (options.grant) offset = writeAce(acl, offset, abi.ACCESS_ALLOWED_ACE_TYPE, abi.SUB_CONTAINERS_AND_OBJECTS_INHERIT, abi.GRANT_MASK, WORKSPACE_SID);
	if (options.label) writeAce(acl, offset, abi.SYSTEM_MANDATORY_LABEL_ACE_TYPE, options.labelInheritance ?? abi.SUB_CONTAINERS_AND_OBJECTS_INHERIT, abi.SYSTEM_MANDATORY_LABEL_NO_WRITE_UP, options.labelSid ?? LOW_SID);
	return allocBytes(acl);
}

/** 把指针写进 Win32 出参槽（stub api 的「返回指针」动作）。 */
function writeSlot(slot: unknown, value: bigint): void {
	koffi.encode(slot as never, PVOID, value);
}

/** 记录调用的 fake 绑定表：只实现 acl.js 用到的调用。 */
function makeApi(overrides: Record<string, unknown> = {}) {
	const calls: Array<{ name: string; args: unknown[] }> = [];
	const record = (name: string, result: unknown) => (...args: unknown[]) => {
		calls.push({ name, args });
		return typeof result === "function" ? (result as (...a: unknown[]) => unknown)(...args) : result;
	};
	const api = {
		calls,
		getLastError: () => 0,
		formatMessage: () => "",
		getTempPathW: (length: number, buffer: Buffer) => {
			const path = `${tempRoot}${sep}`;
			buffer.write(path, 0, "utf16le");
			return path.length;
		},
		createFileW: record("createFileW", 7n),
		lockFileEx: record("lockFileEx", 1),
		unlockFileEx: record("unlockFileEx", 1),
		closeHandle: record("closeHandle", 1),
		localAlloc: record("localAlloc", (_flags: unknown, size: number) => allocBytes(Buffer.alloc(size))),
		localFree: record("localFree", null),
		getLengthSid: record("getLengthSid", 12), // 本测试的 fake SID 均为 12 字节
		initializeAcl: record("initializeAcl", 1),
		addMandatoryAce: record("addMandatoryAce", 1),
		setEntriesInAclW: (count: number, entries: Buffer, old: bigint | null, slot: unknown) => {
			calls.push({ name: "setEntriesInAclW", args: [count, entries, old, slot] });
			const existing = old === null || old === 0n ? [] : readAces(old).map((ace) => {
				const aceOffset = ace.sidOffset - 8;
				const aceSize = koffi.decode(old as never, aceOffset + 2, "uint16") as number;
				return { ...ace, sid: Buffer.from(koffi.decode(old as never, ace.sidOffset, "uint8", aceSize - 8) as number[]) };
			});
			const added = Array.from({ length: count }, (_, index) => {
				const entry = entries.subarray(index * abi.EXPLICIT_ACCESS_W_SIZE, (index + 1) * abi.EXPLICIT_ACCESS_W_SIZE);
				const mode = entry.readUInt32LE(4);
				return {
					type: mode === abi.DENY_ACCESS ? abi.ACCESS_DENIED_ACE_TYPE : abi.ACCESS_ALLOWED_ACE_TYPE,
					flags: entry.readUInt32LE(8),
					mask: entry.readUInt32LE(0),
					sid: entry.readBigUInt64LE(40),
				};
			});
			writeSlot(slot, fakeAcl([...existing, ...added]));
			return 0;
		},
		setNamedSecurityInfoW: record("setNamedSecurityInfoW", 0),
		createWellKnownSid: record("createWellKnownSid", (type: number, _reserved: unknown, sid: unknown) => {
			expect(type).toBe(abi.WinMediumLabelSid);
			koffi.encode(sid as never, "uint8", Buffer.from(koffi.decode(MEDIUM_SID as never, "uint8", 12) as number[]), 12);
			return 1;
		}),
		isValidSid: record("isValidSid", 1),
		getNamedSecurityInfoW: record("getNamedSecurityInfoW", 0),
		...overrides,
	};
	return api;
}

describe("win32 acl layer", () => {
	it("packs EXPLICIT_ACCESS_W at the verified offsets", () => {
		const entry = buildExplicitAccess(0x1234n as never, abi.DENY_ACCESS, abi.FILE_DELETE_CHILD, abi.CONTAINER_INHERIT_ACE);
		expect(entry.length).toBe(48);
		expect(entry.readUInt32LE(0)).toBe(abi.FILE_DELETE_CHILD);
		expect(entry.readUInt32LE(4)).toBe(abi.DENY_ACCESS);
		expect(entry.readUInt32LE(8)).toBe(abi.CONTAINER_INHERIT_ACE);
		expect(entry.readUInt32LE(24)).toBe(0);
		expect(entry.readUInt32LE(28)).toBe(abi.TRUSTEE_IS_SID);
		expect(entry.readBigUInt64LE(40)).toBe(0x1234n);
	});

	it("defaults the capability grant to OI|CI inheritance", () => {
		const entry = buildExplicitAccess(1n as never, abi.GRANT_ACCESS, abi.GRANT_MASK);
		expect(entry.readUInt32LE(8)).toBe(abi.SUB_CONTAINERS_AND_OBJECTS_INHERIT);
		expect(entry.readUInt32LE(0)).toBe(abi.GRANT_MASK);
	});

	it("locks the per-path lock file without sharing delete", () => {
		const api = makeApi({
			createFileW: (...args: unknown[]) => {
				(api.calls as Array<{ name: string; args: unknown[] }>).push({ name: "createFileW", args });
				return 7n;
			},
		});
		withPathLock(api as never, "C:\\work\\demo", () => "done");
		const open = (api.calls as Array<{ name: string; args: unknown[] }>).find((c) => c.name === "createFileW");
		expect(open).toBeDefined();
		const shareMode = open?.args[2];
		expect(shareMode).toBe(abi.FILE_SHARE_READ | abi.FILE_SHARE_WRITE);
		expect((shareMode as number) & 0x4).toBe(0); // FILE_SHARE_DELETE 必须不开
		const order = (api.calls as Array<{ name: string }>).map((c) => c.name);
		// 先钉存在性：lockFileEx 缺失时 indexOf 为 -1，下面的顺序比较会恒真。
		expect(order).toContain("lockFileEx");
		expect(order.indexOf("lockFileEx")).toBeLessThan(order.indexOf("unlockFileEx"));
		expect(order.lastIndexOf("closeHandle")).toBe(order.length - 1);
	});

	it("derives a deterministic lock path from the lowercased target", () => {
		const api = makeApi();
		expect(lockFilePath(api as never, "C:\\Work\\Demo")).toBe(lockFilePath(api as never, "c:\\work\\demo"));
		expect(lockFilePath(api as never, "C:\\work\\demo")).toMatch(/dsh-acl-locks[\\/][0-9a-f]{16}\.lock$/);
	});

	it("skips every DACL/SACL write on an already migrated root", () => {
		let descriptor = 0n;
		const api = makeApi({
			getNamedSecurityInfoW: (_path: unknown, _type: unknown, _info: unknown, _owner: unknown, _group: unknown, daclSlot: bigint, saclSlot: bigint, descriptorSlot: bigint) => {
				writeSlot(daclSlot, buildAcl({ grant: true }));
				writeSlot(saclSlot, buildAcl({ label: true, labelSid: MEDIUM_SID, labelInheritance: 0 }));
				descriptor = allocBytes(Buffer.alloc(64));
				writeSlot(descriptorSlot, descriptor);
				return 0;
			},
		});
		expect(grantWrite(api as never, "C:\\work\\demo", WORKSPACE_SID as never, { worldSidPtr: WORLD_SID as never, lowLabelSidPtr: LOW_SID as never })).toEqual({ applied: false });
		const calls = api.calls as Array<{ name: string; args: unknown[] }>;
		expect(calls.some((c) => c.name === "setNamedSecurityInfoW" || c.name === "setEntriesInAclW" || c.name === "addMandatoryAce")).toBe(false);
		const frees = calls.filter((c) => c.name === "localFree");
		expect(frees).toHaveLength(1);
		expect(frees[0]?.args[0]).toBe(descriptor);
	});

	it("applies only the capability allow and no label on a fresh root", () => {
		const api = makeApi({
			getNamedSecurityInfoW: (_path: unknown, _type: unknown, _info: unknown, _owner: unknown, _group: unknown, daclSlot: bigint, saclSlot: bigint, descriptorSlot: bigint) => {
				writeSlot(daclSlot, 0n); writeSlot(saclSlot, 0n); writeSlot(descriptorSlot, 0n); return 0;
			},
		});
		expect(grantWrite(api as never, "C:\\work\\demo", WORKSPACE_SID as never, { worldSidPtr: WORLD_SID as never, lowLabelSidPtr: LOW_SID as never })).toEqual({ applied: true });
		const calls = api.calls as Array<{ name: string; args: unknown[] }>;
		const apply = calls.find((c) => c.name === "setNamedSecurityInfoW");
		expect(apply?.args[2]).toBe(abi.DACL_SECURITY_INFORMATION);
		expect(apply?.args[6]).toBeNull();
		expect(calls.some((c) => c.name === "addMandatoryAce" || c.name === "createWellKnownSid")).toBe(false);
		const merge = calls.find((c) => c.name === "setEntriesInAclW");
		expect(merge?.args[0]).toBe(1);
		const entries = merge?.args[1] as Buffer;
		expect(entries.length).toBe(abi.EXPLICIT_ACCESS_W_SIZE);
		expect(entries.readUInt32LE(0)).toBe(abi.GRANT_MASK);
		expect(entries.readUInt32LE(4)).toBe(abi.GRANT_ACCESS);
		expect(entries.readUInt32LE(8)).toBe(abi.SUB_CONTAINERS_AND_OBJECTS_INHERIT);
		expect(entries.readBigUInt64LE(40)).toBe(WORKSPACE_SID);
	});

	it("migrates an exact legacy deny and Low label in one locked apply", () => {
		const api = makeApi({
			getNamedSecurityInfoW: (_path: unknown, _type: unknown, _info: unknown, _owner: unknown, _group: unknown, daclSlot: bigint, saclSlot: bigint, descriptorSlot: bigint) => {
				writeSlot(daclSlot, buildAcl({ grant: true, deny: true }));
				writeSlot(saclSlot, buildAcl({ label: true }));
				writeSlot(descriptorSlot, allocBytes(Buffer.alloc(64)));
				return 0;
			},
		});
		grantWrite(api as never, "C:\\work\\demo", WORKSPACE_SID as never, { worldSidPtr: WORLD_SID as never, lowLabelSidPtr: LOW_SID as never });
		const calls = api.calls as Array<{ name: string; args: unknown[] }>;
		const apply = calls.find((c) => c.name === "setNamedSecurityInfoW");
		expect(apply?.args[2]).toBe(abi.DACL_SECURITY_INFORMATION | abi.LABEL_SECURITY_INFORMATION);
		const newDacl = apply?.args[5] as bigint;
		expect(hasExactGrant(newDacl, WORKSPACE_SID)).toBe(true);
		expect(readAces(newDacl).some((ace) => isExactDenyAce(newDacl, ace, WORLD_SID))).toBe(false);
		const addLabel = calls.find((c) => c.name === "addMandatoryAce");
		expect(addLabel?.args.slice(1, 4)).toEqual([abi.ACL_REVISION, 0, abi.SYSTEM_MANDATORY_LABEL_NO_WRITE_UP]);
		expect(addLabel?.args[0]).toBe(apply?.args[6]);
		expect(calls.find((c) => c.name === "createWellKnownSid")?.args[0]).toBe(abi.WinMediumLabelSid);
	});

	it("does not let an exact allow hide a residual Low label", () => {
		const api = makeApi({
			getNamedSecurityInfoW: (_path: unknown, _type: unknown, _info: unknown, _owner: unknown, _group: unknown, daclSlot: bigint, saclSlot: bigint, descriptorSlot: bigint) => {
				writeSlot(daclSlot, buildAcl({ grant: true }));
				writeSlot(saclSlot, buildAcl({ label: true }));
				writeSlot(descriptorSlot, allocBytes(Buffer.alloc(64)));
				return 0;
			},
		});
		expect(grantWrite(api as never, "C:\\work\\demo", WORKSPACE_SID as never, { worldSidPtr: WORLD_SID as never, lowLabelSidPtr: LOW_SID as never })).toEqual({ applied: true });
		expect(api.calls.find((c) => c.name === "setNamedSecurityInfoW")?.args[2]).toBe(abi.DACL_SECURITY_INFORMATION | abi.LABEL_SECURITY_INFORMATION);
	});

	it("leaves a foreign Low label untouched when no capability ACE proves an old root", () => {
		const api = makeApi({
			getNamedSecurityInfoW: (_path: unknown, _type: unknown, _info: unknown, _owner: unknown, _group: unknown, daclSlot: bigint, saclSlot: bigint, descriptorSlot: bigint) => {
				writeSlot(daclSlot, fakeAcl([{ type: abi.ACCESS_ALLOWED_ACE_TYPE, flags: 0, mask: abi.FILE_ALL_ACCESS, sid: USER_SID }]));
				writeSlot(saclSlot, buildAcl({ label: true }));
				writeSlot(descriptorSlot, allocBytes(Buffer.alloc(64)));
				return 0;
			},
		});
		grantWrite(api as never, "C:\\work\\demo", WORKSPACE_SID as never, { worldSidPtr: WORLD_SID as never, lowLabelSidPtr: LOW_SID as never });
		const apply = api.calls.find((c) => c.name === "setNamedSecurityInfoW");
		expect(apply?.args[2]).toBe(abi.DACL_SECURITY_INFORMATION);
		expect(apply?.args[6]).toBeNull();
		expect(api.calls.some((c) => c.name === "addMandatoryAce" || c.name === "createWellKnownSid")).toBe(false);
	});

	it("does not treat another path's capability-shaped ACE as label ownership", () => {
		const api = makeApi({
			getNamedSecurityInfoW: (_path: unknown, _type: unknown, _info: unknown, _owner: unknown, _group: unknown, daclSlot: bigint, saclSlot: bigint, descriptorSlot: bigint) => {
				writeSlot(daclSlot, fakeAcl([{ type: abi.ACCESS_ALLOWED_ACE_TYPE, flags: abi.SUB_CONTAINERS_AND_OBJECTS_INHERIT, mask: abi.GRANT_MASK, sid: TEMP_SID }]));
				writeSlot(saclSlot, buildAcl({ label: true }));
				writeSlot(descriptorSlot, allocBytes(Buffer.alloc(64)));
				return 0;
			},
		});
		grantWrite(api as never, "C:\\work\\demo", WORKSPACE_SID as never, { worldSidPtr: WORLD_SID as never, lowLabelSidPtr: LOW_SID as never });
		expect(api.calls.find((c) => c.name === "setNamedSecurityInfoW")?.args[2]).toBe(abi.DACL_SECURITY_INFORMATION);
	});

	it("removes only the exact non-inherited legacy deny and preserves every near miss", () => {
		const exactDeny = { type: abi.ACCESS_DENIED_ACE_TYPE, flags: abi.CONTAINER_INHERIT_ACE, mask: abi.FILE_DELETE_CHILD, sid: WORLD_SID };
		const oldDacl = fakeAcl([
			exactDeny,
			{ type: abi.ACCESS_ALLOWED_ACE_TYPE, flags: abi.SUB_CONTAINERS_AND_OBJECTS_INHERIT, mask: abi.GRANT_MASK, sid: WORKSPACE_SID },
			{ ...exactDeny, flags: abi.CONTAINER_INHERIT_ACE | abi.INHERITED_ACE },
			{ ...exactDeny, mask: abi.FILE_DELETE_CHILD | abi.DELETE },
			{ ...exactDeny, flags: abi.SUB_CONTAINERS_AND_OBJECTS_INHERIT },
			{ ...exactDeny, sid: USER_SID },
		]);
		const api = makeApi({
			getNamedSecurityInfoW: (_path: unknown, _type: unknown, _info: unknown, _owner: unknown, _group: unknown, daclSlot: bigint, saclSlot: bigint, descriptorSlot: bigint) => {
				writeSlot(daclSlot, oldDacl); writeSlot(saclSlot, 0n); writeSlot(descriptorSlot, allocBytes(Buffer.alloc(64))); return 0;
			},
		});
		grantWrite(api as never, "C:\\work\\demo", WORKSPACE_SID as never, { worldSidPtr: WORLD_SID as never, lowLabelSidPtr: LOW_SID as never });
		const newDacl = api.calls.find((c) => c.name === "setNamedSecurityInfoW")?.args[5] as bigint;
		const denied = readAces(newDacl).filter((ace) => ace.type === abi.ACCESS_DENIED_ACE_TYPE);
		expect(denied).toHaveLength(4);
		expect(denied.some((ace) => ace.flags === (abi.CONTAINER_INHERIT_ACE | abi.INHERITED_ACE))).toBe(true);
		expect(denied.some((ace) => ace.mask === (abi.FILE_DELETE_CHILD | abi.DELETE))).toBe(true);
		expect(denied.some((ace) => ace.flags === abi.SUB_CONTAINERS_AND_OBJECTS_INHERIT)).toBe(true);
		expect(denied.some((ace) => isExactDenyAce(newDacl, ace, USER_SID))).toBe(true);
	});

	it("fails closed with the API name when the descriptor cannot be read", () => {
		const api = makeApi({ getNamedSecurityInfoW: () => 5 });
		expect(() => grantWrite(api as never, "C:\\work\\demo", WORKSPACE_SID as never))
			.toThrowError(/GetNamedSecurityInfoW/);
	});

	it("lists every ACE with its inline SID offset and reads a malformed ACL as empty", () => {
		const acl = fakeAcl([
			{ type: abi.ACCESS_DENIED_ACE_TYPE, flags: abi.CONTAINER_INHERIT_ACE, mask: abi.FILE_DELETE_CHILD, sid: EXTRA_SID },
			{ type: abi.ACCESS_ALLOWED_ACE_TYPE, flags: abi.SUB_CONTAINERS_AND_OBJECTS_INHERIT, mask: abi.GRANT_MASK, sid: TEMP_SID },
		]);
		// ACE = 头 4 + 掩码 4 + 内联 SID，相对 ACL 起点（头 8 字节）：第一条 ACE 起于 8、SID 在 8 + 8 = 16；
		// EXTRA_SID 20 字节 -> AceSize 28，第二条 ACE 起于 8 + 28 = 36、SID 在 36 + 8 = 44。
		expect(readAces(acl)).toEqual([
			{ type: abi.ACCESS_DENIED_ACE_TYPE, flags: abi.CONTAINER_INHERIT_ACE, mask: abi.FILE_DELETE_CHILD, sidOffset: 16 },
			{ type: abi.ACCESS_ALLOWED_ACE_TYPE, flags: abi.SUB_CONTAINERS_AND_OBJECTS_INHERIT, mask: abi.GRANT_MASK, sidOffset: 44 },
		]);
		const broken = Buffer.alloc(32);
		broken.writeUInt16LE(2, 0); broken.writeUInt16LE(broken.length, 2); broken.writeUInt16LE(1, 4); broken.writeUInt16LE(4, 10); // AceSize < 8
		expect(readAces(allocBytes(broken))).toEqual([]);
		expect(readAces(null)).toEqual([]);
		// 契约：ACL 参数可以是原生指针或 Buffer（release.js 的复核对 Buffer 直接调 readAces）
		expect(readAces(Buffer.from(koffi.decode(acl as never, "uint8", 64)))).toEqual(readAces(acl)); // 8 + 28 + 28
	});

	it("treats an ACE too small to hold the smallest inline SID as malformed", () => {
		const broken = Buffer.alloc(24);
		broken.writeUInt16LE(2, 0);
		broken.writeUInt16LE(broken.length, 2);
		broken.writeUInt16LE(1, 4);
		broken.writeUInt16LE(15, 10); // AceSize < header 4 + mask 4 + smallest SID 8
		expect(readAces(allocBytes(broken))).toEqual([]);
	});

	it("reads a corrupt inline SID as no capability ACE", () => {
		const sid = Buffer.alloc(8);
		sid.writeUInt8(1, 0);
		sid.writeUInt8(16, 1); // SubAuthorityCount > SID_MAX_SUB_AUTHORITIES
		const acl = fakeAcl([{ type: abi.ACCESS_ALLOWED_ACE_TYPE, flags: 0, mask: abi.GRANT_MASK, sid }]);
		expect(hasCapabilityAce(acl)).toBe(false);
	});

	it("builds a label ACL carrying one ACE with the requested inheritance", () => {
		const api = makeApi();
		buildLabelAcl(api as never, LOW_SID as never, 0);
		expect(api.calls.find((c) => c.name === "addMandatoryAce")?.args.slice(1)).toEqual([abi.ACL_REVISION, 0, abi.SYSTEM_MANDATORY_LABEL_NO_WRITE_UP, LOW_SID]);
		expect(api.calls.find((c) => c.name === "localAlloc")?.args[1]).toBe(abi.ACL_HEADER_SIZE + abi.MANDATORY_ACE_OVERHEAD + 12);
	});

	it("recognizes capability-shaped ACEs of this package only, allow or deny", () => {
		expect(hasCapabilityAce(fakeAcl([{ type: abi.ACCESS_ALLOWED_ACE_TYPE, flags: abi.SUB_CONTAINERS_AND_OBJECTS_INHERIT, mask: abi.GRANT_MASK, sid: TEMP_SID }]))).toBe(true);
		expect(hasCapabilityAce(fakeAcl([{ type: abi.ACCESS_DENIED_ACE_TYPE, flags: abi.CONTAINER_INHERIT_ACE, mask: abi.FILE_DELETE_CHILD, sid: EXTRA_SID }]))).toBe(true);
		expect(hasCapabilityAce(fakeAcl([{ type: abi.ACCESS_DENIED_ACE_TYPE, flags: abi.CONTAINER_INHERIT_ACE, mask: abi.FILE_DELETE_CHILD, sid: USER_SID }]))).toBe(false);
		expect(hasCapabilityAce(null)).toBe(false);
	});
});
