import { beforeEach, describe, expect, it, vi } from "vitest";

const native = vi.hoisted(() => {
	const getLogicalDrives = vi.fn();
	const getDriveType = vi.fn();
	const func = vi.fn((name: string) => {
		if (name === "GetLogicalDrives") return getLogicalDrives;
		if (name === "GetDriveTypeW") return getDriveType;
		throw new Error(`unexpected native binding: ${name}`);
	});
	return {
		getLogicalDrives,
		getDriveType,
		func,
		load: vi.fn(() => ({ func })),
	};
});

vi.mock("koffi", () => ({ default: { load: native.load } }));

import { listReadonlyVolumeRoots } from "../../../src/runtime/win32-drives.js";

const FIXED = 3;
const REMOVABLE = 2;
const REMOTE = 4;

beforeEach(() => {
	native.load.mockClear();
	native.func.mockClear();
	native.getLogicalDrives.mockReset();
	native.getDriveType.mockReset();
});

describe("listReadonlyVolumeRoots", () => {
	it("binds only logical-drive enumeration and drive-type lookup, returning fixed/removable roots", () => {
		const types: Record<string, number> = {
			"C:\\": FIXED,
			"D:\\": FIXED,
			"E:\\": REMOTE,
			"F:\\": REMOVABLE,
			"G:\\": REMOTE,
		};
		native.getLogicalDrives.mockReturnValue((1 << 2) | (1 << 3) | (1 << 4) | (1 << 5) | (1 << 6));
		native.getDriveType.mockImplementation((root: string) => types[root] ?? 0);

		expect(listReadonlyVolumeRoots({ SystemDrive: "C:" })).toEqual(["C:\\", "D:\\", "F:\\"]);
		expect(native.load).toHaveBeenCalledWith("kernel32.dll");
		expect(native.func.mock.calls).toEqual([
			["GetLogicalDrives", "uint32", []],
			["GetDriveTypeW", "uint32", ["str16"]],
		]);
		expect(native.getDriveType.mock.calls).toEqual([["D:\\"], ["E:\\"], ["F:\\"], ["G:\\"]]);
	});

	it("accepts narrow injected bindings without loading the native adapter", () => {
		const bindings = {
			getLogicalDrives: vi.fn(() => (1 << 3) | (1 << 5)),
			getDriveType: vi.fn((root: string) => (root === "D:\\" ? FIXED : REMOTE)),
		};
		expect(listReadonlyVolumeRoots({ systemdrive: "C:" }, bindings)).toEqual(["C:\\", "D:\\"]);
		expect(bindings.getDriveType.mock.calls).toEqual([["D:\\"], ["F:\\"]]);
		expect(native.load).not.toHaveBeenCalled();
	});

	it.each([
		{ type: 0, label: "DRIVE_UNKNOWN" },
		{ type: 1, label: "DRIVE_NO_ROOT_DIR" },
		{ type: 99, label: "an unrecognized value" },
	])("fails closed when GetDriveTypeW returns $label ($type)", ({ type }) => {
		native.getLogicalDrives.mockReturnValue((1 << 2) | (1 << 3));
		native.getDriveType.mockReturnValue(type);

		expect(() => listReadonlyVolumeRoots({ SystemDrive: "C:" })).toThrow(
			/sandbox-mxc startup policy: GetDriveTypeW/,
		);
		expect(native.getDriveType).toHaveBeenCalledTimes(1);
		expect(native.getDriveType).toHaveBeenCalledWith("D:\\");
	});

	it("fails closed when SystemDrive is absent or the drive mask reports failure", () => {
		expect(() => listReadonlyVolumeRoots({}, { getLogicalDrives: vi.fn(), getDriveType: vi.fn() })).toThrow(
			/SystemDrive/,
		);
		native.getLogicalDrives.mockReturnValue(0);
		expect(() => listReadonlyVolumeRoots({ SystemDrive: "C:" })).toThrow(/GetLogicalDrives/);
	});

	it.each([-1, 0x4000000, 1.5])("rejects invalid drive mask %s", (mask) => {
		native.getLogicalDrives.mockReturnValue(mask);
		expect(() => listReadonlyVolumeRoots({ SystemDrive: "C:" })).toThrow(/GetLogicalDrives/);
	});
});
