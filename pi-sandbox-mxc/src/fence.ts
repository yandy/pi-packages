import { lstatSync, readlinkSync, realpathSync, statSync, type Stats } from "node:fs";
import { basename, dirname, join, resolve as resolvePath } from "node:path";
import { escalationHintMarker, protectedPathHintMarker, sandboxDenialMarker } from "./escalation";
import { type PathSemantics, detectHost } from "./host";
import { writableRoots, type SandboxMode } from "./policy";
import { canonicalProjectConfigDir, projectConfigDir } from "./protected";

/** fs 写围栏拒绝：message 携带模型可见的双行标记。 */
export class FenceDenialError extends Error {
	constructor(path: string, mode: SandboxMode, tempRoot: string, hint?: string) {
		super(`${sandboxDenialMarker(mode)}\n${hint ?? escalationHintMarker("operation", tempRoot)}\npath: ${path}`);
		this.name = "FenceDenialError";
	}
}

/** A writable workspace path that is nonetheless protected from the confined model. */
export class ProtectedPathDenialError extends FenceDenialError {
	constructor(path: string, mode: SandboxMode, tempRoot: string) {
		super(path, mode, tempRoot, protectedPathHintMarker("operation"));
		this.name = "ProtectedPathDenialError";
	}
}

/**
 * 写目标的 canonical 化：解析最深已存在祖先的 symlink，保留不存在的尾部拼写。
 * 直接 realpath 整条路径会对尚不存在的写目标失败；不解析祖先则会被
 * ws/link → /etc 式 symlink 逃逸（词法前缀命中 ws/ 但实际落在围栏外）。
 * realpath 失败处先 lstat 区分“悬空 symlink”与“真缺失”——悬空 symlink 必须继续跟随
 * （readlink，相对目标对 dirname 解析），否则内核写入时仍会跟随 symlink 逃逸；
 * ELOOP 守卫 40 次后回退词法拼写（此时内核写入同样 ELOOP，检查与落点无分歧）。
 */
export function canonicalizeTarget(path: string): string {
	let current = resolvePath(path);
	const tail: string[] = [];
	let symlinkGuard = 0;
	for (;;) {
		try {
			const real = realpathSync.native(current);
			return tail.length === 0 ? real : join(real, ...tail.reverse());
		} catch {
			let lst: Stats | undefined;
			try {
				lst = lstatSync(current);
			} catch {
				lst = undefined;
			}
			if (lst?.isSymbolicLink()) {
				if (++symlinkGuard > 40) return resolvePath(path);
				current = resolvePath(dirname(current), readlinkSync(current));
				continue;
			}
			const parent = dirname(current);
			if (parent === current) return resolvePath(path);
			tail.push(basename(current));
			current = parent;
		}
	}
}

/** 文件系统身份：`ino`/`dev` 的宿主形态随读取方式而变（bigint 读取为 BigInt，number 读取为 Number）。 */
type FileIdentity = { dev: bigint | number; ino: bigint | number };

/**
 * Windows NTFS FileId 是 64 位，number 形态超过 2^53 后会按偶舍入，可能让两个不同目录撞成
 * 同一身份。因此身份比较一律经 BigInt；number 形态只有安全整数才可精确化，否则按未知处理。
 */
function exact(value: bigint | number): bigint | undefined {
	if (typeof value === "bigint") return value;
	return Number.isSafeInteger(value) ? BigInt(value) : undefined;
}

function sameIdentity(a: FileIdentity, b: FileIdentity): boolean {
	const aIno = exact(a.ino);
	const bIno = exact(b.ino);
	const aDev = exact(a.dev);
	const bDev = exact(b.dev);
	// 身份未知 ≠ 身份相同：libuv 在 Windows 上可能给出 ino/dev = 0，`0 === 0` 会把两个不同
	// 目录判成同一。零身份以及无法精确化的身份，任一侧命中都一律不匹配。
	if (aIno === undefined || bIno === undefined || aDev === undefined || bDev === undefined) return false;
	if (aIno === 0n || bIno === 0n) return false;
	return aIno === bIno && aDev === bDev;
}

/** 以 bigint 读取完整 64 位身份；忽略 options 的异常宿主由 exact() 降级为 fail-closed。 */
function readIdentity(path: string): FileIdentity {
	return statSync(path, { bigint: true });
}

/** 盘符相对路径（"C:" / "C:work"）依赖 per-drive CWD，是歧义路径，不得进入围栏判定。 */
const DRIVE_RELATIVE_PATH = /^[A-Za-z]:(?![\\/])/;

/**
 * containment 判定：词法快路径处理常规 canonical 拼写；词法不命中时沿 target 的存在祖先向上
 * walk，用文件系统身份（dev+ino，bigint）与授予根比较，容忍 missing 后缀并防祖先 symlink
 * 换绑逃逸。词法比较的分隔符、大小写与盘根规则全部来自传入的路径语义。
 */
export function isWithinRoots(
	target: string,
	roots: readonly string[],
	paths: PathSemantics = detectHost().paths,
): boolean {
	// 大小写不敏感语义里，盘符相对路径的结果随进程 CWD 漂移；围栏判定必须确定，故一律拒绝。
	if (!paths.caseSensitive && DRIVE_RELATIVE_PATH.test(target)) return false;
	for (const root of roots) {
		if (paths.isSameOrUnder(target, root)) return true;
	}
	for (const root of roots) {
		let rootInfo: FileIdentity;
		try {
			rootInfo = readIdentity(root);
		} catch {
			continue; // 授予根不存在：匹配不到任何东西
		}
		let ancestor = target;
		for (;;) {
			let info: FileIdentity | undefined;
			try {
				info = readIdentity(ancestor);
			} catch {
				info = undefined;
			}
			if (info && sameIdentity(info, rootInfo)) return true;
			const parent = dirname(ancestor);
			if (parent === ancestor) break;
			ancestor = parent;
		}
	}
	return false;
}

export interface FencePolicy {
	mode: SandboxMode;
	workspaceRoot: string;
	/** 测试注入：词法比较遵循的路径语义；生产不传，缺省取宿主语义。 */
	paths?: PathSemantics;
	/** 会话 temp 根：workspace-write 下唯一的 temp 可写根。 */
	tempRoot: string;
	/** workspace-write 下追加的可写根（生产来自 extraWritableDirs 配置）。 */
	extraRoots?: readonly string[];
}

/**
 * 同步校验一个写路径。danger-full-access 放行；read-only 全拒；workspace-write 要求
 * canonicalizeTarget 后落在 writableRoots（workspace + 会话 temp 根 + extraRoots）内。
 * 项目配置目录在 workspace-write 下始终拒绝，extra roots 不能覆盖该保护。
 * 违规抛 FenceDenialError。调用方传入已对 cwd 解析的路径；resolvePath 兜底相对路径。
 */
export function assertWriteAllowed(absPath: string, policy: FencePolicy): void {
	if (policy.mode === "danger-full-access") return;
	const roots = writableRoots(policy.mode, policy.workspaceRoot, policy.tempRoot, policy.extraRoots);
	const target = canonicalizeTarget(absPath);
	if (!isWithinRoots(target, roots, policy.paths)) {
		throw new FenceDenialError(resolvePath(absPath), policy.mode, policy.tempRoot);
	}

	if (policy.mode === "workspace-write") {
		const lexicalRoot = projectConfigDir(policy.workspaceRoot);
		const canonicalRoot = canonicalProjectConfigDir(policy.workspaceRoot);
		const lexicalHit = lexicalRoot !== null && isWithinRoots(resolvePath(absPath), [lexicalRoot], policy.paths);
		const canonicalHit = canonicalRoot !== null && isWithinRoots(target, [canonicalRoot], policy.paths);
		if (lexicalHit || canonicalHit) {
			throw new ProtectedPathDenialError(resolvePath(absPath), policy.mode, policy.tempRoot);
		}
	}
}
