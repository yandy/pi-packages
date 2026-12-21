import { afterEach, describe, expect, it } from "vitest";
import {
	createProactiveEscalationLimiter,
	getProactiveEscalationLimiter,
	resetProactiveEscalationLimiterForTests,
} from "../../src/proactive-escalation-limiter";

const REFILL_MS = 5 * 60 * 1000;

afterEach(() => {
	// 模块级全局槽位跨测试复位（testing.md：模块单例必须显式复位）
	resetProactiveEscalationLimiterForTests();
});

/** 可注入的逻辑时钟：测试里绝不使用真实 timer 或 sleep。 */
function createClock(start: number) {
	let now = start;
	return {
		now: () => now,
		advance: (ms: number) => {
			now += ms;
		},
		rewind: (ms: number) => {
			now -= ms;
		},
	};
}

describe("createProactiveEscalationLimiter（惰性令牌桶）", () => {
	it("初始 3 个令牌，4 连发仅前 3 次成功，满 5 分钟补 1 个", () => {
		let now = 0;
		const limiter = createProactiveEscalationLimiter(() => now);
		expect([limiter.tryConsume(), limiter.tryConsume(), limiter.tryConsume(), limiter.tryConsume()]).toEqual([
			true,
			true,
			true,
			false,
		]);
		now += 299_999;
		expect(limiter.tryConsume()).toBe(false);
		now += 1;
		expect(limiter.tryConsume()).toBe(true);
		expect(limiter.tryConsume()).toBe(false);
	});

	it("长期空闲后连续调用只能成功 3 次（容量封顶）", () => {
		const clock = createClock(1_000_000);
		const limiter = createProactiveEscalationLimiter(clock.now);
		clock.advance(REFILL_MS * 100);
		expect([limiter.tryConsume(), limiter.tryConsume(), limiter.tryConsume(), limiter.tryConsume()]).toEqual([
			true,
			true,
			true,
			false,
		]);
	});

	it("不足一个补充周期的余量不产生令牌，但按小数累计（部分周期 + 部分周期 = 1 个）", () => {
		const clock = createClock(0);
		const limiter = createProactiveEscalationLimiter(clock.now);
		expect([limiter.tryConsume(), limiter.tryConsume(), limiter.tryConsume()]).toEqual([true, true, true]);
		clock.advance(REFILL_MS - 1);
		expect(limiter.tryConsume()).toBe(false);
		// 累计 1.5 个周期 → 1 个令牌可用；扣款后余 0.5 个周期的小数额度
		clock.advance(REFILL_MS / 2 + 1);
		expect(limiter.tryConsume()).toBe(true);
		expect(limiter.tryConsume()).toBe(false);
		clock.advance(REFILL_MS / 2 - 1);
		expect(limiter.tryConsume()).toBe(false);
		clock.advance(1);
		expect(limiter.tryConsume()).toBe(true);
	});

	it("时钟回退不补充，且不把 refill 基准向前回拨（回退后仍按原基准结算）", () => {
		const clock = createClock(1_000_000);
		const limiter = createProactiveEscalationLimiter(clock.now);
		expect([limiter.tryConsume(), limiter.tryConsume(), limiter.tryConsume()]).toEqual([true, true, true]);
		clock.rewind(600_000);
		expect(limiter.tryConsume()).toBe(false);
		// 若回退时把基准也回拨，这里会提前满 5 分钟；基准不动则应恰好从 1_000_000 起算
		clock.advance(600_000 + REFILL_MS - 1);
		expect(limiter.tryConsume()).toBe(false);
		clock.advance(1);
		expect(limiter.tryConsume()).toBe(true);
	});

	it("每个工厂实例各自独立计数", () => {
		const clock = createClock(0);
		const first = createProactiveEscalationLimiter(clock.now);
		const second = createProactiveEscalationLimiter(clock.now);
		expect([first.tryConsume(), first.tryConsume(), first.tryConsume(), first.tryConsume()]).toEqual([
			true,
			true,
			true,
			false,
		]);
		expect(second.tryConsume()).toBe(true);
	});
});

describe("getProactiveEscalationLimiter（进程全局单例）", () => {
	it("重复调用返回同一对象，reset 后换新对象", () => {
		const first = getProactiveEscalationLimiter();
		expect(getProactiveEscalationLimiter()).toBe(first);
		expect(
			(globalThis as Record<symbol, unknown>)[Symbol.for("@yandy0725/pi-sandbox-mxc:proactive-escalation-limiter")],
		).toBe(first);
		expect(
			(globalThis as Record<symbol, unknown>)[Symbol.for("@yandy0725/pi-sandbox:proactive-escalation-limiter")],
		).not.toBe(first);
		resetProactiveEscalationLimiterForTests();
		expect(getProactiveEscalationLimiter()).not.toBe(first);
	});
});
