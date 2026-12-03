// pi-sandbox/tests/win32/fake-acl.ts
// 后续 win32 用例共用的原生 ACL/SID 夹具：把 Win32 的字节布局（ACL 头、ACE 头 +
// 掩码 + 内联 SID、SID 记录）打包进 koffi 分配的原生内存。刻意不 import src/：
// 夹具自己写死布局，才能独立于被测代码钉住字节形状。
import koffi from "koffi";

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
