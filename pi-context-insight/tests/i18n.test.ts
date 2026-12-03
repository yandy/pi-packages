import { describe, expect, it } from "vitest";
import { DICT, t } from "../src/i18n";

describe("i18n", () => {
	it("keeps the en and zh key sets identical", () => {
		expect(Object.keys(DICT.zh).sort()).toEqual(Object.keys(DICT.en).sort());
	});
	it("interpolates params", () => {
		expect(t("zh", { key: "warning.brokenChild", params: { id: 87 } })).toContain("87");
		expect(t("en", { key: "warning.brokenChild", params: { id: 87 } })).toContain("87");
	});
	it("falls back to the key itself", () => {
		expect(t("en", { key: "missing.key" })).toBe("missing.key");
	});
	it("renames the cached-share wording without renaming the keys", () => {
		expect(DICT.zh["kpi.cacheHit"]).toBe("缓存占本轮 prompt");
		expect(DICT.en["detail.cache"]).toBe("cached share {p}%");
		expect(DICT.zh["timing.requests"]).toBe("逐请求明细（{count} 次）");
	});
	it("labels the timeline overlays in both languages", () => {
		expect(DICT.zh["toggle.tps"]).toBe("TPS");
		expect(DICT.zh["toggle.cache"]).toBe("缓存");
		expect(DICT.en["toggle.cache"]).toBe("Cache");
	});
	it("defines every cache cause in both languages", () => {
		for (const cause of ["model", "system", "tools", "compaction", "contextEdit", "branch", "idle", "none"]) {
			expect(DICT.en[`cache.cause.${cause}`]).toBeDefined();
			expect(DICT.zh[`cache.cause.${cause}`]).toBeDefined();
		}
	});
});
