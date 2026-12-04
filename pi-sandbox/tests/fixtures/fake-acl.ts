// pi-sandbox/tests/fixtures/fake-acl.ts
// 后续 win32 用例共用的原生 ACL/SID 夹具：把 Win32 的字节布局（ACL 头、ACE 头 +
// 掩码 + 内联 SID、SID 记录）打包进 koffi 分配的原生内存。ACL 布局刻意不 import
// src/；只有路径派生 SID 的夹具复用纯函数，保证测试与释放入口使用同一身份。
import { linkSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import koffi from "koffi";
import { canonicalSidInput, workspaceWriteSid } from "../../src/win32/sid.js";

const PVOID = koffi.pointer("void");

/** 标签 ACE 的类型值（镜像 abi.SYSTEM_MANDATORY_LABEL_ACE_TYPE）。 */
const SYSTEM_MANDATORY_LABEL_ACE_TYPE = 0x11;
/** 强制标签的 no-write-up 策略位（镜像 abi.SYSTEM_MANDATORY_LABEL_NO_WRITE_UP）。 */
const NO_WRITE_UP = 0x00000001;

/** 分配一块原生内存并写入给定字节。 */
export function allocBytes(bytes: Buffer): bigint {
	const pointer = koffi.alloc("uint8", bytes.length) as unknown as bigint;
	koffi.encode(pointer as never, "uint8", bytes, bytes.length);
	return pointer;
}

/** 把指针写进 Win32 出参槽（stub api 的「返回指针」动作）。 */
export function writeSlot(slot: unknown, value: bigint): void {
	koffi.encode(slot as never, PVOID, value);
}

/** 打包一条 SID 记录：revision 1、子权威数、6 字节大端 authority、小端 uint32 子权威。 */
export function sidBytes(authority: number, subAuthorities: readonly number[]): Buffer {
	const bytes = Buffer.alloc(8 + subAuthorities.length * 4);
	bytes.writeUInt8(1, 0); // Revision
	bytes.writeUInt8(subAuthorities.length, 1); // SubAuthorityCount
	for (let index = 0; index < 6; index += 1) {
		bytes.writeUInt8(Math.floor(authority / 256 ** (5 - index)) & 0xff, 2 + index); // IdentifierAuthority（大端）
	}
	for (let index = 0; index < subAuthorities.length; index += 1) {
		bytes.writeUInt32LE(subAuthorities[index], 8 + index * 4); // SubAuthority（小端）
	}
	return bytes;
}

/** 把 SDDL SID 转成独立的原生 SID 分配。 */
function nativeSidFromSddl(sddl: string): bigint {
	const fields = sddl.split("-");
	return allocBytes(sidBytes(Number(fields[2]), fields.slice(3).map(Number)));
}

/** 返回 release 会为这个精确路径识别的 workspace 能力 SID。 */
export function ownedWorkspaceSid(path: string): bigint {
	return nativeSidFromSddl(workspaceWriteSid(canonicalSidInput(path)));
}

/** 读出原生 SID 的完整字节（8 字节头 + 每条子权威 4 字节）。 */
function sidBytesAt(sidPtr: bigint): Buffer {
	const count = koffi.decode(sidPtr as never, 1, "uint8") as number;
	return Buffer.from(koffi.decode(sidPtr as never, 0, "uint8", 8 + count * 4) as number[]);
}

/** 统一 SID 入参：Buffer 原样返回，原生指针读成字节。 */
function sidBuffer(sid: Buffer | bigint): Buffer {
	return typeof sid === "bigint" ? sidBytesAt(sid) : sid;
}

/**
 * 造一个 ACL：8 字节头（revision 2、size、ace count）+ 按入参顺序排列的 ACE。
 * 每条 ACE = 头 4（type、flags、uint16 size）+ 掩码 4 + 内联 SID，`AceSize = 8 + sid.length`。
 */
export function fakeAcl(
	aces: ReadonlyArray<{ type: number; flags: number; mask: number; sid: Buffer | bigint }>,
): bigint {
	// ACE 的 SID 是内联的：既接受现成的字节，也接受原生 SID 指针（本文件导出的常量）。
	const records = aces.map((ace) => ({ ...ace, sid: sidBuffer(ace.sid) }));
	const size = records.reduce((total, ace) => total + 8 + ace.sid.length, 8);
	const acl = Buffer.alloc(size);
	acl.writeUInt16LE(2, 0); // AclRevision
	acl.writeUInt16LE(size, 2); // AclSize
	acl.writeUInt16LE(records.length, 4); // AceCount
	let offset = 8;
	for (const ace of records) {
		const aceSize = 8 + ace.sid.length;
		acl.writeUInt8(ace.type, offset);
		acl.writeUInt8(ace.flags, offset + 1);
		acl.writeUInt16LE(aceSize, offset + 2);
		acl.writeUInt32LE(ace.mask, offset + 4);
		ace.sid.copy(acl, offset + 8);
		offset += aceSize;
	}
	return allocBytes(acl);
}

/** 造一个只含一条标签 ACE（no-write-up 掩码）的 ACL，继承位由调用方指定。 */
export function labelAcl(levelSid: bigint, flags: number): bigint {
	return fakeAcl([{ type: SYSTEM_MANDATORY_LABEL_ACE_TYPE, flags, mask: NO_WRITE_UP, sid: levelSid }]);
}

/**
 * 造一个多硬链接镜像：在 `root` 下新建一个 store 目录写入 `<name>`，再硬链接到
 * `dir/<name>`；返回 `dir/<name>`。`root` 只用来隔离 store 目录。
 */
export function plantImage(root: string, dir: string, name: string): string {
	const store = mkdtempSync(join(root, "store-"));
	const source = join(store, name);
	writeFileSync(source, "MZ");
	linkSync(source, join(dir, name));
	return join(dir, name);
}

/** 完整性标签 Medium（S-1-16-8192）。 */
export const MEDIUM_SID = allocBytes(sidBytes(16, [0x2000]));
/** 完整性标签 High（S-1-16-12288）。 */
export const HIGH_SID = allocBytes(sidBytes(16, [0x3000]));
/** 完整性标签 Low（S-1-16-4096）。 */
export const LOW_SID = allocBytes(sidBytes(16, [0x1000]));
/** Everyone（S-1-1-0）。 */
export const WORLD_SID = allocBytes(sidBytes(1, [0]));
/** 普通用户（S-1-5-21-1-2-3-1001）。 */
export const USER_SID = allocBytes(sidBytes(5, [21, 1, 2, 3, 1001]));
/** 能力 SID：workspace 形状（authority 4，两条子权威）。 */
export const WORKSPACE_SID = allocBytes(sidBytes(4, [105015370, 174601073]));
/** 能力 SID：session temp 形状（authority 4，末位子权威 1）。 */
export const TEMP_SID = allocBytes(sidBytes(4, [465295939, 439959006, 1]));
/** 能力 SID：额外可写根形状（authority 4，末位子权威 2）。 */
export const EXTRA_SID = allocBytes(sidBytes(4, [1034392863, 581739003, 2]));

/** 一条标签动作要读的当前安全状态：DACL 与 SACL（标签）指针。 */
export interface LabelSecurity {
	dacl: bigint | null;
	sacl: bigint | null;
}

/** `makeLabelApi` 的选项：哪条 Win32 调用失败、读到的当前安全状态、命名读取的内容。 */
export interface LabelApiOptions {
	/** GetTempPathW 报告的临时目录（`withPathLock` 的锁文件根）。 */
	tempRoot: string;
	/** 句柄版读取返回的当前安全状态；缺省为无 DACL、无标签。 */
	securityOf?: (path: string) => LabelSecurity;
	/** 句柄版读取要报告失败（ERROR_ACCESS_DENIED）的路径。 */
	getSecurityFailure?: RegExp;
	/** `createFileW` 要报告 `INVALID_HANDLE_VALUE` 的路径。 */
	openFailure?: RegExp;
	/** `setSecurityInfo` 要报告失败（ERROR_ACCESS_DENIED）的路径。 */
	setFailure?: RegExp;
	/**
	 * `localFree` 要报告失败（返回非 NULL）的分配：`"descriptor"` 只限安全描述符，
	 * `"all"` 包括标签 ACL。缺省永不失败。
	 */
	freeFailure?: "descriptor" | "all";
	/** `localFree` 直接抛错（模拟绑定层异常）的分配类型。 */
	freeThrow?: "descriptor" | "all";
	/** `closeHandle` 直接抛错（模拟绑定层异常）。 */
	closeThrow?: boolean;
	/** `closeHandle` 报告失败（返回 0）。 */
	closeFailure?: boolean;
	/** 命名读取返回的静态安全状态，或按路径计算；缺省为无 DACL、无标签。 */
	rootSecurity?: LabelSecurity | ((path: string) => LabelSecurity);
	/** `getSecurityDescriptorControl` 报告的控件位。 */
	control?: number;
	/** `setNamedSecurityInfoW` 的状态码；缺省 0。 */
	applyStatus?: number;
}

/**
 * 造一张只实现「句柄读写 + 标签 + 命名读写」的假绑定表：每次调用都记录，出参槽
 * 写真实原生内存，句柄与路径一一对应（`pathOf` 反查）。返回值与写入都按 Win32 契约：
 * 标签 ACL 走 `localAlloc` 的真内存，描述符也是一块真内存；`localFree` 按
 * `freeFailure` 模拟释放失败，缺省返回 NULL。
 */
export function makeLabelApi(options: LabelApiOptions) {
	const calls: Array<{ name: string; args: unknown[] }> = [];
	const handles = new Map<bigint, string>();
	const wellKnown = new Map<number, bigint>();
	const convertedSids = new Map<string, bigint>();
	/** 两种安全读取分配的描述符指针：`freeFailure` 据此区分描述符与标签 ACL。 */
	const descriptors = new Set<bigint>();
	let nextHandle = 0x100n;
	const record = (name: string, result: unknown) => (...args: unknown[]) => {
		calls.push({ name, args });
		return typeof result === "function" ? (result as (...a: unknown[]) => unknown)(...args) : result;
	};
	/** 把指针写进出参槽；调用方传 NULL 表示不关心该出参。 */
	const fillSlot = (slot: bigint | null, value: bigint) => {
		if (slot !== null) writeSlot(slot, value);
	};
	const api = {
		getLastError: () => 5,
		formatMessage: () => "Access is denied.",
		getTempPathW: (length: number, buffer: Buffer) => {
			const path = `${options.tempRoot}${process.platform === "win32" ? "\\" : "/"}`;
			buffer.write(path, 0, "utf16le");
			return Math.min(path.length, length);
		},
		localAlloc: record("localAlloc", (_flags: unknown, size: number) => allocBytes(Buffer.alloc(size))),
		localFree: (pointer: bigint) => {
			calls.push({ name: "localFree", args: [pointer] });
			const selected = (kind: "descriptor" | "all" | undefined) => kind === "all" || (kind === "descriptor" && descriptors.has(pointer));
			if (selected(options.freeThrow)) throw new Error("LocalFree binding failed");
			return selected(options.freeFailure) ? pointer : null;
		},
		getLengthSid: record("getLengthSid", 12),
		isValidSid: record("isValidSid", 1),
		convertStringSidToSidW: (sddl: string, slot: bigint) => {
			calls.push({ name: "convertStringSidToSidW", args: [sddl, slot] });
			let sid = convertedSids.get(sddl);
			if (sid === undefined) {
				sid = nativeSidFromSddl(sddl);
				convertedSids.set(sddl, sid);
			}
			writeSlot(slot, sid);
			return 1;
		},
		createWellKnownSid: (type: number, _reserved: unknown, sid: bigint) => {
			calls.push({ name: "createWellKnownSid", args: [type, _reserved, sid] });
			const bytes = type === 1 ? sidBytes(1, [0])
				: type === 66 ? sidBytes(16, [0x1000])
					: type === 67 ? sidBytes(16, [0x2000]) : undefined;
			if (bytes !== undefined) koffi.encode(sid as never, "uint8", bytes, bytes.length);
			wellKnown.set(type, sid);
			return 1;
		},
		initializeAcl: record("initializeAcl", 1),
		addMandatoryAce: record("addMandatoryAce", 1),
		createFileW: (path: string, access: number, share: number, sa: unknown, disposition: number, flags: number, template: unknown) => {
			calls.push({ name: "createFileW", args: [path, access, share, sa, disposition, flags, template] });
			if (options.openFailure?.test(path) === true) return -1n;
			const handle = nextHandle++;
			handles.set(handle, path);
			return handle;
		},
		getSecurityInfo: (handle: bigint, type: unknown, info: unknown, owner: unknown, group: unknown, daclSlot: bigint, saclSlot: bigint, descriptorSlot: bigint) => {
			calls.push({ name: "getSecurityInfo", args: [handle, type, info, owner, group, daclSlot, saclSlot, descriptorSlot] });
			if (options.getSecurityFailure?.test(handles.get(handle) ?? "") === true) return 5;
			const security = options.securityOf?.(handles.get(handle) ?? "") ?? { dacl: null, sacl: null };
			fillSlot(daclSlot, security.dacl ?? 0n);
			fillSlot(saclSlot, security.sacl ?? 0n);
			const descriptor = allocBytes(Buffer.alloc(8));
			descriptors.add(descriptor);
			fillSlot(descriptorSlot, descriptor);
			return 0;
		},
		setSecurityInfo: (handle: bigint, type: unknown, info: unknown, owner: unknown, group: unknown, dacl: unknown, sacl: unknown) => {
			calls.push({ name: "setSecurityInfo", args: [handle, type, info, owner, group, dacl, sacl] });
			return options.setFailure?.test(handles.get(handle) ?? "") === true ? 5 : 0;
		},
		getNamedSecurityInfoW: (path: string, type: unknown, info: unknown, owner: bigint, group: bigint, daclSlot: bigint, saclSlot: bigint, descriptorSlot: bigint) => {
			calls.push({ name: "getNamedSecurityInfoW", args: [path, type, info, owner, group, daclSlot, saclSlot, descriptorSlot] });
			const configured = options.rootSecurity;
			const security = typeof configured === "function" ? configured(path) : configured ?? { dacl: null, sacl: null };
			fillSlot(owner, 0n);
			fillSlot(group, 0n);
			fillSlot(daclSlot, security.dacl ?? 0n);
			fillSlot(saclSlot, security.sacl ?? 0n);
			const descriptor = allocBytes(Buffer.alloc(64));
			descriptors.add(descriptor);
			fillSlot(descriptorSlot, descriptor); // 描述符拥有 ACL 块
			return 0;
		},
		setNamedSecurityInfoW: record("setNamedSecurityInfoW", () => options.applyStatus ?? 0),
		getSecurityDescriptorControl: (descriptor: bigint, controlSlot: bigint, revisionSlot: bigint) => {
			calls.push({ name: "getSecurityDescriptorControl", args: [descriptor, controlSlot, revisionSlot] });
			koffi.encode(controlSlot as never, "uint16", options.control ?? 0);
			koffi.encode(revisionSlot as never, "uint32", 1);
			return 1;
		},
		closeHandle: (handle: bigint) => {
			calls.push({ name: "closeHandle", args: [handle] });
			if (options.closeThrow === true) throw new Error("CloseHandle binding failed");
			return options.closeFailure === true ? 0 : 1;
		},
		lockFileEx: record("lockFileEx", 1),
		unlockFileEx: record("unlockFileEx", 1),
	};
	return { api, calls, pathOf: (handle: bigint) => handles.get(handle), wellKnown };
}
