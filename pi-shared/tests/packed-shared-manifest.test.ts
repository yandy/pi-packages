import { describe, expect, it } from "vitest";

import { validatePackedShared } from "../../scripts/lib/packed-shared.mjs";

const SHARED_PACKAGE = "@yandy0725/pi-shared";
const SHARED_MANIFEST_PATH = `node_modules/${SHARED_PACKAGE}/package.json`;
const SHARED_MODEL_PATH = `node_modules/${SHARED_PACKAGE}/src/model.ts`;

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
		expect(validatePackedShared(packResult(), sourceManifest())).toEqual([]);
	});

	it("reports the missing bundled shared package manifest", () => {
		const files = ["index.ts", "LICENSE", "package.json", "src/model-resolver.ts", SHARED_MODEL_PATH];

		const problems = validatePackedShared(packResult({ files }), sourceManifest());

		expect(problems).toHaveLength(1);
		expect(problems[0]).toContain(SHARED_MANIFEST_PATH);
	});

	it("reports the missing shared model source", () => {
		const files = ["index.ts", "LICENSE", "package.json", "src/model-resolver.ts", SHARED_MANIFEST_PATH];

		const problems = validatePackedShared(packResult({ files }), sourceManifest());

		expect(problems).toHaveLength(1);
		expect(problems[0]).toContain(SHARED_MODEL_PATH);
	});

	it("rejects the shared package in ordinary dependencies", () => {
		const manifest = packedManifest();
		manifest.dependencies = { [SHARED_PACKAGE]: "0.0.0" };

		const problems = validatePackedShared(packResult({ manifest }), sourceManifest());

		expect(problems).toHaveLength(1);
		expect(problems[0]).toContain(`dependencies["${SHARED_PACKAGE}"]`);
	});

	it("rejects a manifest that still carries the workspace protocol", () => {
		const manifest = packedManifest();
		(manifest.devDependencies as Record<string, string>)[SHARED_PACKAGE] = "workspace:*";

		const problems = validatePackedShared(packResult({ manifest }), sourceManifest());

		expect(problems).toHaveLength(1);
		expect(problems[0]).toContain("workspace:");
		expect(problems[0]).toContain(`devDependencies["${SHARED_PACKAGE}"]`);
	});

	it("reports a missing bundleDependencies entry", () => {
		const manifest = packedManifest();
		delete manifest.bundleDependencies;

		const problems = validatePackedShared(packResult({ manifest }), sourceManifest());

		expect(problems).toHaveLength(1);
		expect(problems[0]).toContain("bundleDependencies");
		expect(problems[0]).toContain(SHARED_PACKAGE);
	});

	it("rejects a bundled copy of a host-provided package", () => {
		for (const bundled of ["node_modules/@earendil-works/pi-ai/package.json", "node_modules/typebox/package.json"]) {
			const problems = validatePackedShared(
				packResult({ files: [...packResult().files.map((entry) => (entry as { path: string }).path), bundled] }),
				sourceManifest(),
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

		const problems = validatePackedShared(packResult({ manifest }), sourceManifest());

		expect(problems).toHaveLength(1);
		expect(problems[0]).toContain(`optionalDependencies["${SHARED_PACKAGE}"]`);
	});

	it("rejects the shared package in peerDependencies", () => {
		const manifest = packedManifest();
		manifest.peerDependencies = {
			...(manifest.peerDependencies as Record<string, string>),
			[SHARED_PACKAGE]: "0.0.0",
		};

		const problems = validatePackedShared(packResult({ manifest }), sourceManifest());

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
			);

			expect(problems).toHaveLength(1);
			expect(problems[0]).toContain(path);
		}
	});

	it("reports runtime dependencies that no longer match the source manifest", () => {
		// 接入共享包时误删了 optionalDependencies.sharp：tarball 安装后拿不到可选依赖。
		const manifest = packedManifest();
		delete manifest.optionalDependencies;

		const problems = validatePackedShared(packResult({ manifest }), sourceManifest());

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

		const problems = validatePackedShared(packResult({ files, manifest }), sourceManifest());

		expect(problems).toHaveLength(2);
		expect(problems.join("\n")).toContain(SHARED_MODEL_PATH);
		expect(problems.join("\n")).toContain("bundleDependencies");
	});
});
