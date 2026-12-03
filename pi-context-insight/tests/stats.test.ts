import { describe, expect, it } from "vitest";
import { mean, median, nearestRank, ratio } from "../src/session/stats";

describe("shared statistics", () => {
	it("takes the mean of the two middle samples for an even median", () => {
		expect(median([])).toBeNull();
		expect(median([3])).toBe(3);
		expect(median([50, 100, 100, 25])).toBe(75);
	});
	it("reads a quantile by nearest rank", () => {
		expect(nearestRank([], 0.95)).toBeNull();
		expect(nearestRank([1000, 2000, 4000, 8000], 0.95)).toBe(8000);
		expect(nearestRank([1000, 2000, 4000], 0.95)).toBe(4000);
		expect(nearestRank([2000, 1000], 0.5)).toBe(1000);
	});
	it("averages the samples", () => {
		expect(mean([])).toBeNull();
		expect(mean([1000, 2000, 4000, 8000])).toBe(3750);
	});
	it("returns a ratio only for a positive finite denominator", () => {
		expect(ratio(1, 0)).toBeNull();
		expect(ratio(1, Number.NaN)).toBeNull();
		expect(ratio(Number.NaN, 2)).toBeNull();
		expect(ratio(3, -1)).toBeNull();
		expect(ratio(800, 15)).toBeCloseTo(800 / 15, 10);
		expect(ratio(0, 5)).toBe(0);
	});
});
