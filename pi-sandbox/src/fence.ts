import { basename, dirname, join, resolve as resolvePath } from "node:path";
import { lstatSync, readlinkSync, realpathSync, statSync, type Stats } from "node:fs";
import { escalationHintMarker, protectedPathHintMarker, sandboxDenialMarker } from "./escalation";
import { type PathSemantics, detectHost } from "./host";
import { writableRoots, type SandboxMode } from "./policy";
import { canonicalProjectConfigDir, projectConfigDir } from "./protected";

/** fs 写围栏拒绝：message 携带模型可见的双行标记（spec §7）。 */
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
 * 写目标的 canonical 化：解析**最深已存在祖先**的 symlink，保留不存在的尾部拼写。
 * 直接 realpath 整条路径会对尚不存在的写目标失败；不解析祖先则会被
 * ws/link → /etc 式 symlink 逃逸（词法前缀命中 ws/ 但实际落在围栏外）。
 * Ruling 7：realpath 失败处先 lstat 区分"悬空 symlink"与"真缺失"——悬空 symlink
 * 必须继续跟随（readlink，相对目标对 dirname 解析），否则停留词法拼写会放行
 * ws/dangling → 围栏外目标，内核写入时跟随 symlink 即逃逸；ELOOP 守卫 40 次后
 * 回退词法拼写（此时内核写入同样 ELOOP，检查与落点无分歧）。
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
				if (++symlinkGuard > 40) return resolvePath(path); // symlink 环：保守回词法拼写
				current = resolvePath(dirname(current), readlinkSync(current));
				continue;
			}
			const parent = dirname(current);
			if (parent === current) return resolvePath(path); // 连根都不可解析：保留词法拼写（保守，匹配不到任何授予根以外的东西）
			tail.push(basename(current));
			current = parent;
		}
	}
}

/** 文件系统身份：`ino`/`dev` 的宿主形态随读取方式而变（bigint 读取为 BigInt，number 读取为 Number）。 */
type FileIdentity = { dev: bigint | number; ino: bigint | number };

/**
 * 身份比较一律经 BigInt。number 形态只在注入/异常宿主出现（生产一律 `{ bigint: true }` 读取），
 * 且只有 `Number.isSafeInteger` 内的值才保证未被舍入——不精确即身份未知，不得用于判等。
 * number 分支是 mock fs 或忽略 options 的宿主降级返回 number 身份时的 fail-closed 护栏。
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
	// 身份未知 ≠ 身份相同：零身份以及无法精确化为 BigInt 的身份，两侧任一命中都一律不匹配。
	if (aIno === undefined || bIno === undefined || aDev === undefined || bDev === undefined) return false;
	if (aIno === 0n || bIno === 0n) return false;
	return aIno === bIno && aDev === bDev;
}

/**
 * 身份读取：`{ bigint: true }` 保留完整 ino/dev，避开 number 精度陷阱。注入/异常宿主即使返回
 * number 形态，也只有安全整数会参与判等；已舍入的值按未知处理。
 */
function readIdentity(path: string): FileIdentity {
	return statSync(path, { bigint: true });
}

/**
 * containment 判定：词法快路径处理常规 canonical 拼写；词法不命中时沿 target 的存在祖先向上 walk，
 * 用文件系统身份（dev+ino，一律按 bigint 读取与比较）与授予根比较——容忍 missing 后缀，防祖先 symlink
 * 换绑逃逸。词法比较（分隔符、大小写、盘根规则）全部来自传入的路径语义；身份回退本身与拼写无关。
 */
export function isWithinRoots(
	target: string,
	roots: readonly string[],
	paths: PathSemantics = detectHost().paths,
): boolean {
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
	/** 测试注入（testing.md「参数注入」）：词法比较遵循的路径语义；生产不传，缺省取宿主的语义。 */
	paths?: PathSemantics;
	/** 会话 temp 根（spec 2026-12-02 §2）：workspace-write 下唯一的 temp 可写根。 */
	tempRoot: string;
	/** workspace-write 下追加的可写根（生产来自 extraWritableDirs 配置）。 */
	extraRoots?: readonly string[];
}

/**
 * 校验一个写路径。danger-full-access 放行；read-only 全拒；workspace-write
 * 要求 canonicalizeTarget 后落在 writableRoots（workspace + 会话 temp 根 + extraRoots）内。
 * 违规抛 FenceDenialError。
 * 调用方（tools.ts）传入的是已对 cwd 解析的路径；此处 resolvePath 兜底相对路径。
 */
export function assertWriteAllowed(absPath: string, policy: FencePolicy): void {
	if (policy.mode === "danger-full-access") return;
	const roots = writableRoots(policy.mode, policy.workspaceRoot, policy.tempRoot, policy.extraRoots);
	const target = canonicalizeTarget(absPath);
	if (!isWithinRoots(target, roots, policy.paths))
		throw new FenceDenialError(resolvePath(absPath), policy.mode, policy.tempRoot);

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
