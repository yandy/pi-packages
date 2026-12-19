import { describe, expect, it } from "vitest";

import { validatePackedShared } from "../../scripts/lib/packed-shared.ts";

const SHARED_PACKAGE = "@yandy0725/pi-shared";
const SHARED_MANIFEST_PATH = `node_modules/${SHARED_PACKAGE}/package.json`;
const SHARED_MODEL_PATH = `node_modules/${SHARED_PACKAGE}/src/model.ts`;
const SHARED_SETTINGS_PATH = `node_modules/${SHARED_PACKAGE}/src/settings.ts`;

/**
 * 共享包源 manifest。必需的 tarball 文件由 `exports` 的字符串目标派生，不再由 checker 硬编码；
 * 这里用两个子路径验证「每个导出目标都必须在 tarball 里」。
 */
function sharedManifest(): Record<string, unknown> {
	return {
		name: SHARED_PACKAGE,
		version: "0.0.0",
		private: true,
		type: "module",
		files: ["src/"],
		exports: {
			"./model": "./src/model.ts",
			"./settings": "./src/settings.ts",
		},
	};
}

/** 消费方源 `package.json` 的运行时字段（发布时不应被 `pnpm pack` 改动）。 */
function sourceManifest(): Record<string, unknown> {
	return {
		name: "@yandy0725/pi-vision-tools",
		version: "0.4.0",
		type: "module",
		files: ["index.ts", "src/"],
		bundleDependencies: [SHARED_PACKAGE],
		pi: { extensions: ["./index.ts"] },
		peerDependencies: {
			"@earendil-works/pi-ai": ">=1.5.0",
			"@earendil-works/pi-coding-agent": ">=1.5.0",
			"@earendil-works/pi-tui": ">=1.5.0",
			typebox: "*",
		},
		optionalDependencies: { sharp: "^0.35.5" },
		devDependencies: { [SHARED_PACKAGE]: "workspace:*" },
	};
}

/** `pnpm pack` 输出的 manifest：与源 manifest 相同，只把 `workspace:*` 改写成版本号。 */
function packedManifest(): Record<string, unknown> {
	const manifest = structuredClone(sourceManifest());
	(manifest.devDependencies as Record<string, string>)[SHARED_PACKAGE] = "0.0.0";
	return manifest;
}

/** `pnpm pack --json` 的最小形状：默认 tarball 完整包含原有源码与 bundled 共享包。 */
function packResult(
	overrides: { files?: string[]; manifest?: Record<string, unknown> } = {},
): Record<string, unknown> {
	const defaultFiles = [
		"index.ts",
		"LICENSE",
		"package.json",
		"src/model-resolver.ts",
		SHARED_MANIFEST_PATH,
		SHARED_MODEL_PATH,
		SHARED_SETTINGS_PATH,
	];
	return {
		name: "@yandy0725/pi-vision-tools",
		version: "0.4.0",
		filename: "/tmp/yandy0725-pi-vision-tools-0.4.0.tgz",
		files: (overrides.files ?? defaultFiles).map((path) => ({ path })),
		manifest: overrides.manifest ?? packedManifest(),
	};
}

/** tarball 里某条路径换成另一条，用来构造缺文件 / 多文件的场景。 */
function replaceFile(files: string[], from: string, to: string | undefined): string[] {
	return files.flatMap((path) => (path === from ? (to === undefined ? [] : [to]) : [path]));
}

describe("validatePackedShared", () => {
	it("accepts a tarball that bundles the shared package next to the consumer sources", () => {
		expect(validatePackedShared(packResult(), sourceManifest(), sharedManifest())).toEqual([]);
	});

	it("requires every string target exported by the shared manifest", () => {
		// 共享包新增 ./settings 导出：只钉死 ./model 时，漏打包的 src/settings.ts 不会被发现。
		const files = replaceFile(
			packResult().files.map((entry) => (entry as { path: string }).path),
			SHARED_SETTINGS_PATH,
			undefined,
		);

		const problems = validatePackedShared(packResult({ files }), sourceManifest(), sharedManifest());

		expect(problems).toHaveLength(1);
		expect(problems[0]).toContain(SHARED_SETTINGS_PATH);
		expect(problems[0]).toContain('exports["./settings"]');
	});

	it("rejects unsupported non-string export targets", () => {
		// 条件对象形式无法派生出 tarball 内的具体文件，必须明确报错而不是静默跳过。
		const manifest = sharedManifest();
		manifest.exports = {
			"./model": "./src/model.ts",
			"./settings": { import: "./src/settings.ts" },
		};

		const problems = validatePackedShared(packResult(), sourceManifest(), manifest);

		expect(problems).toHaveLength(1);
		expect(problems[0]).toContain('exports["./settings"]');
		expect(problems[0]).toContain("不是字符串");
	});

	it("rejects a wildcard export key even when its target is constant", () => {
		const manifest = sharedManifest();
		manifest.exports = { "./*": "./src/model.ts" };

		const problems = validatePackedShared(packResult(), sourceManifest(), manifest);

		expect(problems).toHaveLength(1);
		expect(problems[0]).toContain('exports key "./*"');
		expect(problems[0]).toContain("显式子路径");
	});

	it("rejects a wildcard export target before checking literal files", () => {
		const manifest = sharedManifest();
		manifest.exports = { "./model": "./src/*.ts" };

		const problems = validatePackedShared(packResult(), sourceManifest(), manifest);

		expect(problems).toHaveLength(1);
		expect(problems[0]).toContain('exports["./model"]');
		expect(problems[0]).toContain("不是包内相对路径");
	});

	it("rejects a backslash export target", () => {
		const manifest = sharedManifest();
		manifest.exports = { "./model": String.raw`./src\model.ts` };

		const problems = validatePackedShared(packResult(), sourceManifest(), manifest);

		expect(problems).toHaveLength(1);
		expect(problems[0]).toContain('exports["./model"]');
		expect(problems[0]).toContain("不是包内相对路径");
	});

	it.each([
		["the root export", "."],
		["the ./ root export", "./"],
		["a key without the ./ prefix", "model"],
		["a key containing a backslash", String.raw`./mod\el`],
		["a key with an empty segment", "./src//model"],
		["a key with a current-directory segment", "./src/./model"],
		["a key with a parent-directory segment", "./src/../model"],
	])("rejects %s", (_description, key) => {
		const manifest = sharedManifest();
		manifest.exports = { [key]: "./src/model.ts" };

		const problems = validatePackedShared(packResult(), sourceManifest(), manifest);

		expect(problems).toHaveLength(1);
		expect(problems[0]).toContain("exports key");
		expect(problems[0]).toContain("显式子路径");
	});

	it.each([
		["a shared manifest without exports", undefined, "缺少 exports"],
		["exports that is not a subpath map", ["./src/model.ts"], "不是子路径映射对象"],
		["an export target without the ./ prefix", { "./model": "src/model.ts" }, "不是包内相对路径"],
		["an export target escaping the package root", { "./model": "./../src/model.ts" }, "不是包内相对路径"],
		["an export target with an empty segment", { "./model": "./src//model.ts" }, "不是包内相对路径"],
		["an export target with a current-directory segment", { "./model": "./src/./model.ts" }, "不是包内相对路径"],
		["an export target with a parent-directory segment", { "./model": "./src/../model.ts" }, "不是包内相对路径"],
		["an exports map without any entry", {}, "没有任何字符串目标"],
	])("rejects %s", (_description, exportsMap, fragment) => {
		const manifest = sharedManifest();
		if (exportsMap === undefined) delete manifest.exports;
		else manifest.exports = exportsMap;

		const problems = validatePackedShared(packResult(), sourceManifest(), manifest);

		expect(problems).toHaveLength(1);
		expect(problems[0]).toContain(fragment);
	});

	it("reports the missing bundled shared package manifest", () => {
		const files = [
			"index.ts",
			"LICENSE",
			"package.json",
			"src/model-resolver.ts",
			SHARED_MODEL_PATH,
			SHARED_SETTINGS_PATH,
		];

		const problems = validatePackedShared(packResult({ files }), sourceManifest(), sharedManifest());

		expect(problems).toHaveLength(1);
		expect(problems[0]).toContain(SHARED_MANIFEST_PATH);
	});

	it("reports the missing shared model source", () => {
		const files = [
			"index.ts",
			"LICENSE",
			"package.json",
			"src/model-resolver.ts",
			SHARED_MANIFEST_PATH,
			SHARED_SETTINGS_PATH,
		];

		const problems = validatePackedShared(packResult({ files }), sourceManifest(), sharedManifest());

		expect(problems).toHaveLength(1);
		expect(problems[0]).toContain(SHARED_MODEL_PATH);
	});

	it("rejects the shared package in ordinary dependencies", () => {
		const manifest = packedManifest();
		manifest.dependencies = { [SHARED_PACKAGE]: "0.0.0" };

		const problems = validatePackedShared(packResult({ manifest }), sourceManifest(), sharedManifest());

		expect(problems).toHaveLength(1);
		expect(problems[0]).toContain(`dependencies["${SHARED_PACKAGE}"]`);
	});

	it("rejects a manifest that still carries the workspace protocol", () => {
		const manifest = packedManifest();
		(manifest.devDependencies as Record<string, string>)[SHARED_PACKAGE] = "workspace:*";

		const problems = validatePackedShared(packResult({ manifest }), sourceManifest(), sharedManifest());

		expect(problems).toHaveLength(1);
		expect(problems[0]).toContain("workspace:");
		expect(problems[0]).toContain(`devDependencies["${SHARED_PACKAGE}"]`);
	});

	it("reports a missing bundleDependencies entry", () => {
		const manifest = packedManifest();
		delete manifest.bundleDependencies;

		const problems = validatePackedShared(packResult({ manifest }), sourceManifest(), sharedManifest());

		expect(problems).toHaveLength(1);
		expect(problems[0]).toContain("bundleDependencies");
		expect(problems[0]).toContain(SHARED_PACKAGE);
	});

	it("rejects a bundled copy of a host-provided package", () => {
		for (const bundled of ["node_modules/@earendil-works/pi-ai/package.json", "node_modules/typebox/package.json"]) {
			const problems = validatePackedShared(
				packResult({ files: [...packResult().files.map((entry) => (entry as { path: string }).path), bundled] }),
				sourceManifest(),
				sharedManifest(),
			);

			expect(problems).toHaveLength(1);
			expect(problems[0]).toContain(bundled);
		}
	});

	it("rejects the shared package in optionalDependencies", () => {
		// 共享包以可选形式残留：安装方会尝试解析一个永不发布的私有包名。
		const manifest = packedManifest();
		manifest.optionalDependencies = {
			...(manifest.optionalDependencies as Record<string, string>),
			[SHARED_PACKAGE]: "0.0.0",
		};

		const problems = validatePackedShared(packResult({ manifest }), sourceManifest(), sharedManifest());

		expect(problems).toHaveLength(1);
		expect(problems[0]).toContain(`optionalDependencies["${SHARED_PACKAGE}"]`);
	});

	it("rejects the shared package in peerDependencies", () => {
		const manifest = packedManifest();
		manifest.peerDependencies = {
			...(manifest.peerDependencies as Record<string, string>),
			[SHARED_PACKAGE]: "0.0.0",
		};

		const problems = validatePackedShared(packResult({ manifest }), sourceManifest(), sharedManifest());

		expect(problems).toHaveLength(1);
		expect(problems[0]).toContain(`peerDependencies["${SHARED_PACKAGE}"]`);
	});

	it("rejects nested host-provided package copies", () => {
		// 只看顶层 `node_modules/` 前缀会漏掉出现在依赖的 node_modules 里的副本。
		const nested = [
			"node_modules/some-dep/node_modules/@earendil-works/pi-ai/package.json",
			"node_modules/some-dep/node_modules/typebox/package.json",
		];
		const baseFiles = packResult().files.map((entry) => (entry as { path: string }).path);

		for (const path of nested) {
			const problems = validatePackedShared(
				packResult({ files: [...baseFiles, path] }),
				sourceManifest(),
				sharedManifest(),
			);

			expect(problems).toHaveLength(1);
			expect(problems[0]).toContain(path);
		}
	});

	it("reports runtime dependencies that no longer match the source manifest", () => {
		// 接入共享包时误删了 optionalDependencies.sharp：tarball 安装后拿不到可选依赖。
		const manifest = packedManifest();
		delete manifest.optionalDependencies;

		const problems = validatePackedShared(packResult({ manifest }), sourceManifest(), sharedManifest());

		expect(problems).toHaveLength(1);
		expect(problems[0]).toContain("optionalDependencies");
		expect(problems[0]).toContain("sharp");
	});

	it("reports every problem instead of stopping at the first one", () => {
		const files = replaceFile(
			packResult().files.map((entry) => (entry as { path: string }).path),
			SHARED_MODEL_PATH,
			undefined,
		);
		const manifest = packedManifest();
		delete manifest.bundleDependencies;

		const problems = validatePackedShared(packResult({ files, manifest }), sourceManifest(), sharedManifest());

		expect(problems).toHaveLength(2);
		expect(problems.join("\n")).toContain(SHARED_MODEL_PATH);
		expect(problems.join("\n")).toContain("bundleDependencies");
	});
});
