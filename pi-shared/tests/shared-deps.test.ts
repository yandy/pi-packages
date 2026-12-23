import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { checkSharedDeps } from "../../scripts/lib/shared-deps.ts";

const SHARED_PACKAGE = "@yandy0725/pi-shared";
const SHARED_MODEL_SPECIFIER = `${SHARED_PACKAGE}/model`;
const DEFAULT_SOURCE = "export const nothingShared = true;\n";

interface FixtureOptions {
	/** `devDependencies["@yandy0725/pi-shared"]` 的字面值；`undefined` 表示不声明。 */
	devRange?: string;
	/** 是否把共享包列入 `bundleDependencies`。 */
	bundle?: boolean;
	/** 消费方源码里对共享包的 import / require 语句；缺省为不含共享引用的源码。 */
	importStatement?: string;
	/** 是否把共享包写进普通 `dependencies`。 */
	runtimeDependency?: boolean;
	/** 消费方源码相对路径（默认 `index.ts`）。 */
	sourcePath?: string;
	/** 消费方 manifest 是否 `private: true`。 */
	privateConsumer?: boolean;
}

/** `mkdtemp` 建出的仓库根，测试结束后逐个删除。 */
const tempRoots: string[] = [];

/**
 * 构造最小仓库：`pnpm-workspace.yaml` + 私有共享包 `pi-shared` + 一个公开消费方 `app`。
 *
 * 消费方默认无依赖声明、源码不含共享引用，由各用例显式打开需要违反的那一项。
 */
function makeFixture(options: FixtureOptions = {}): string {
	const repoRoot = mkdtempSync(join(tmpdir(), "pi-shared-deps-"));
	tempRoots.push(repoRoot);

	writeFileSync(join(repoRoot, "pnpm-workspace.yaml"), "packages:\n  - pi-shared\n  - app\n");

	mkdirSync(join(repoRoot, "pi-shared"));
	writeJson(join(repoRoot, "pi-shared", "package.json"), {
		name: SHARED_PACKAGE,
		version: "0.0.0",
		private: true,
		type: "module",
		exports: { "./model": "./src/model.ts" },
	});

	const consumer: Record<string, unknown> = { name: "@yandy0725/pi-app", version: "1.0.0", type: "module" };
	if (options.privateConsumer === true) consumer.private = true;
	if (options.runtimeDependency === true) consumer.dependencies = { [SHARED_PACKAGE]: "workspace:*" };
	if (options.devRange !== undefined) consumer.devDependencies = { [SHARED_PACKAGE]: options.devRange };
	if (options.bundle === true) consumer.bundleDependencies = [SHARED_PACKAGE];

	const consumerDir = join(repoRoot, "app");
	mkdirSync(consumerDir);
	writeJson(join(consumerDir, "package.json"), consumer);

	const sourcePath = join(consumerDir, options.sourcePath ?? "index.ts");
	mkdirSync(dirname(sourcePath), { recursive: true });
	writeFileSync(sourcePath, options.importStatement ?? DEFAULT_SOURCE);

	return repoRoot;
}

function writeJson(path: string, value: unknown): void {
	writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

/** 共享包依赖对完整、源码有共享 import 的合规仓库。 */
function validFixture(): string {
	return makeFixture({
		devRange: "workspace:*",
		bundle: true,
		importStatement: `import { findBestModelMatch } from "${SHARED_MODEL_SPECIFIER}";\n`,
	});
}

afterEach(() => {
	for (const repoRoot of tempRoots.splice(0)) rmSync(repoRoot, { recursive: true, force: true, maxRetries: 3 });
});

describe("checkSharedDeps", () => {
	it("accepts a public consumer that pairs workspace:* devDependency with bundleDependencies", () => {
		expect(checkSharedDeps(validFixture())).toEqual([]);
	});

	it("reports the missing devDependency when the source imports the shared package", () => {
		const fixture = makeFixture({
			bundle: true,
			importStatement: `import { formatModelList } from "${SHARED_MODEL_SPECIFIER}";\n`,
		});

		const problems = checkSharedDeps(fixture);

		expect(problems.join("\n")).toContain('devDependencies["@yandy0725/pi-shared"]');
		expect(problems).toHaveLength(1);
	});

	it("reports a devDependency range other than workspace:*", () => {
		const fixture = makeFixture({
			devRange: "^0.0.0",
			bundle: true,
			importStatement: `import { formatModelRef } from "${SHARED_MODEL_SPECIFIER}";\n`,
		});

		const problems = checkSharedDeps(fixture);

		expect(problems.join("\n")).toContain("workspace:*");
		expect(problems).toHaveLength(1);
	});

	it("reports the missing bundleDependencies entry for a consumer", () => {
		const fixture = makeFixture({
			devRange: "workspace:*",
			importStatement: `import { formatModelRef } from "${SHARED_MODEL_SPECIFIER}";\n`,
		});

		const problems = checkSharedDeps(fixture);

		expect(problems.join("\n")).toContain("bundleDependencies");
		expect(problems).toHaveLength(1);
	});

	it("rejects the shared package in ordinary dependencies", () => {
		const fixture = makeFixture({
			devRange: "workspace:*",
			bundle: true,
			runtimeDependency: true,
			importStatement: `import { formatModelRef } from "${SHARED_MODEL_SPECIFIER}";\n`,
		});

		const problems = checkSharedDeps(fixture);

		expect(problems.join("\n")).toContain("dependencies");
		expect(problems).toHaveLength(1);
		expect(problems[0]).toContain(`dependencies["${SHARED_PACKAGE}"]`);
	});

	it("does not require the dependency pair when nothing imports the shared package", () => {
		expect(checkSharedDeps(makeFixture())).toEqual([]);
	});

	it("reports bundleDependencies without the matching devDependency", () => {
		const problems = checkSharedDeps(makeFixture({ bundle: true }));

		expect(problems.join("\n")).toContain("devDependencies");
		expect(problems).toHaveLength(1);
	});

	it("checks the range and the bundled entry even when nothing imports the shared package", () => {
		const problems = checkSharedDeps(makeFixture({ devRange: "workspace:^" }));

		expect(problems.join("\n")).toContain("workspace:*");
		expect(problems).toHaveLength(2); // 范围错误 + 未列入 bundleDependencies
	});

	it("treats an import type as a bundled consumer too", () => {
		// 不声明依赖对时，只有真的识别到类型导入才会报这两项；识别不到就是 0 项。
		const problems = checkSharedDeps(
			makeFixture({ importStatement: `import type { ModelDescriptor } from "${SHARED_MODEL_SPECIFIER}";\n` }),
		);

		const report = problems.join("\n");
		expect(problems).toHaveLength(2);
		expect(report).toContain('devDependencies["@yandy0725/pi-shared"]');
		expect(report).toContain("bundleDependencies");
	});

	it("accepts an import type with the full dependency pair", () => {
		const fixture = makeFixture({
			devRange: "workspace:*",
			bundle: true,
			importStatement: `import type { ModelDescriptor } from "${SHARED_MODEL_SPECIFIER}";\n`,
		});

		expect(checkSharedDeps(fixture)).toEqual([]);
	});

	it("recognizes dynamic import and require specifiers", () => {
		for (const importStatement of [
			`const shared = await import("${SHARED_MODEL_SPECIFIER}");\nexport const nothingShared = shared;\n`,
			`const shared = require("${SHARED_MODEL_SPECIFIER}");\nmodule.exports = shared;\n`,
		]) {
			const problems = checkSharedDeps(makeFixture({ importStatement }));
			expect(problems).toHaveLength(2); // 缺 devDependency + 缺 bundleDependencies
		}
	});

	it("scans src/ recursively, not only index.ts", () => {
		const problems = checkSharedDeps(
			makeFixture({
				sourcePath: join("src", "deep", "model-usage.ts"),
				importStatement: `import { findBestModelMatch } from "${SHARED_MODEL_SPECIFIER}";\n`,
			}),
		);

		expect(problems).toHaveLength(2);
	});

	it("returns a problem line for an invalid package.json instead of throwing", () => {
		const fixture = makeFixture();
		writeFileSync(join(fixture, "app", "package.json"), "{ invalid json\n");

		const problems = checkSharedDeps(fixture);

		expect(problems).toHaveLength(1);
		expect(problems[0]).toContain("app: 无法读取或解析 package.json");
	});

	it("skips a listed workspace directory that is missing on disk", () => {
		const fixture = makeFixture();
		rmSync(join(fixture, "app"), { recursive: true, force: true });

		expect(checkSharedDeps(fixture)).toEqual([]);
	});

	it("restricts scanning to the selected workspace target", () => {
		const fixture = makeFixture({
			importStatement: `import { findBestModelMatch } from "${SHARED_MODEL_SPECIFIER}";\n`,
		});

		expect(checkSharedDeps(fixture, "pi-shared")).toEqual([]);
		expect(checkSharedDeps(fixture, "app").join("\n")).toContain("缺少 devDependencies");
		expect(checkSharedDeps(fixture).join("\n")).toContain("缺少 devDependencies");
	});

	it("does not demand a bundle pair from a private workspace", () => {
		// 私有包不发布、没有 tarball，bundleDependencies 对它没有意义；规范只约束公开包。
		const fixture = makeFixture({
			privateConsumer: true,
			importStatement: `import { findBestModelMatch } from "${SHARED_MODEL_SPECIFIER}";\n`,
		});

		expect(checkSharedDeps(fixture)).toEqual([]);
	});
});
