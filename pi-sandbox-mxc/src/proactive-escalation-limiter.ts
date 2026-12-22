/**
 * proactive-escalation-limiter.ts — 无 denial 的主动提权的进程级令牌桶
 * （spec 2026-11-30 §5）。
 *
 * 语义：只有「无匹配 denial、且已解析到审批通道」的严格更宽请求才 `tryConsume()`；
 * 桶空时不弹窗，按当前 effective mode 执行。真实 denial 后的重试走快速通道，不经过这里。
 *
 * 固定参数（不暴露给模型、不做配置项）：容量 3，每 5 分钟补 1 个，允许小数累计。
 * 惰性结算，不创建定时器；时钟回退时负 elapsed 按 0 处理，且不把 refill 基准向前回拨
 * （否则回退再前进会白送时间）。桶随进程存活：session shutdown、会话替换与子会话
 * disposed 都不重置；不落盘，进程重启后从满桶开始。
 *
 * 跨 jiti 实例：父子会话是各自独立的模块实例，globalThis 是唯一共享点
 * （与 denial-ledger.ts / escalation-broker.ts 同构）。
 */

export interface ProactiveEscalationLimiter {
	/** 同步检查并扣款：成功返回 true（扣 1 个），额度不足返回 false（不扣）。 */
	tryConsume(): boolean;
}

const CAPACITY = 3;
const REFILL_MS = 5 * 60 * 1000;

/** 进程全局槽位键：带包名前缀，避免与其他扩展的 globalThis 使用相撞。 */
const LIMITER_KEY = Symbol.for("@yandy0725/pi-sandbox-mxc:proactive-escalation-limiter");

class LazyTokenBucket implements ProactiveEscalationLimiter {
	private tokens = CAPACITY;
	private lastRefill: number;

	constructor(private readonly now: () => number) {
		this.lastRefill = now();
	}

	tryConsume(): boolean {
		const at = this.now();
		const elapsed = Math.max(0, at - this.lastRefill);
		if (elapsed > 0) {
			this.tokens = Math.min(CAPACITY, this.tokens + elapsed / REFILL_MS);
			this.lastRefill = at;
		}
		if (this.tokens < 1) return false;
		this.tokens -= 1;
		return true;
	}
}

/** 独立实例（测试注入逻辑时钟；生产走 getProactiveEscalationLimiter 的进程单例）。 */
export function createProactiveEscalationLimiter(now: () => number = () => Date.now()): ProactiveEscalationLimiter {
	return new LazyTokenBucket(now);
}

/** 进程全局单例：父子会话各自的 jiti 实例共享同一对象。 */
export function getProactiveEscalationLimiter(): ProactiveEscalationLimiter {
	const store = globalThis as Record<symbol, unknown>;
	const existing = store[LIMITER_KEY] as ProactiveEscalationLimiter | undefined;
	if (existing !== undefined) return existing;
	const limiter = createProactiveEscalationLimiter();
	store[LIMITER_KEY] = limiter;
	return limiter;
}

/** 仅供测试复位全局槽位（生产代码不得调用：桶不随 session 生命周期重置）。 */
export function resetProactiveEscalationLimiterForTests(): void {
	delete (globalThis as Record<symbol, unknown>)[LIMITER_KEY];
}
