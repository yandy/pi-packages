// pi-sandbox/tests/unit/win32/label.test.ts
import { describe, expect, it } from "vitest";
import * as abi from "../../../src/win32/abi.js";
import { toNtPath } from "../../../src/win32/ffi.js";
import { freeSecurityDescriptor, labelLevels, openSecurityHandle, readHandleSecurity, writeLabel } from "../../../src/win32/label.js";
import { fakeAcl, HIGH_SID, LOW_SID, makeLabelApi, MEDIUM_SID, USER_SID } from "../../fixtures/fake-acl";

describe("win32 security-descriptor label helpers", () => {
	it("opens the reparse point itself for handle-based security access", () => {
		const { api, calls } = makeLabelApi({ tempRoot: "." });
		const path = "C:\\fixture\\object";
		const handle = openSecurityHandle(api as never, path, abi.READ_CONTROL | abi.WRITE_OWNER);
		expect(handle).not.toBe(-1n);
		const open = calls.find((call) => call.name === "createFileW");
		expect(open?.args).toEqual([
			toNtPath(path),
			abi.READ_CONTROL | abi.WRITE_OWNER,
			abi.FILE_SHARE_READ | abi.FILE_SHARE_WRITE | abi.FILE_SHARE_DELETE,
			null,
			abi.OPEN_EXISTING,
			abi.FILE_FLAG_BACKUP_SEMANTICS | abi.FILE_FLAG_OPEN_REPARSE_POINT,
			null,
		]);
	});

	it("reads DACL/SACL from one descriptor and releases only that descriptor", () => {
		const dacl = fakeAcl([{ type: abi.ACCESS_ALLOWED_ACE_TYPE, flags: 0, mask: abi.FILE_ALL_ACCESS, sid: USER_SID }]);
		const sacl = fakeAcl([{ type: abi.SYSTEM_MANDATORY_LABEL_ACE_TYPE, flags: abi.INHERITED_ACE, mask: abi.SYSTEM_MANDATORY_LABEL_NO_WRITE_UP, sid: LOW_SID }]);
		const { api, calls, pathOf } = makeLabelApi({ tempRoot: ".", securityOf: () => ({ dacl, sacl }) });
		const handle = openSecurityHandle(api as never, "C:\\fixture\\object", abi.READ_CONTROL);
		const security = readHandleSecurity(api as never, handle);
		expect(security.dacl).toBe(dacl);
		expect(security.sacl).toBe(sacl);
		expect(security.descriptor).not.toBeNull();
		freeSecurityDescriptor(api as never, security.descriptor);
		expect(calls.filter((call) => call.name === "localFree")).toEqual([{ name: "localFree", args: [security.descriptor] }]);
		expect(pathOf(handle)).toBe(toNtPath("C:\\fixture\\object"));
	});

	it("writes the requested non-inheritable Medium label and frees its ACL", () => {
		const { api, calls, wellKnown } = makeLabelApi({ tempRoot: "." });
		const handle = openSecurityHandle(api as never, "C:\\fixture\\object", abi.WRITE_OWNER);
		writeLabel(api as never, handle, MEDIUM_SID, 0);
		const apply = calls.find((call) => call.name === "setSecurityInfo");
		expect(apply?.args.slice(1, 6)).toEqual([abi.SE_FILE_OBJECT, abi.LABEL_SECURITY_INFORMATION, null, null, null]);
		const add = calls.find((call) => call.name === "addMandatoryAce");
		expect(add?.args.slice(1)).toEqual([abi.ACL_REVISION, 0, abi.SYSTEM_MANDATORY_LABEL_NO_WRITE_UP, MEDIUM_SID]);
		expect(add?.args[0]).toBe(apply?.args[6]);
		expect(calls.filter((call) => call.name === "localFree")).toHaveLength(1);
		expect(wellKnown.size).toBe(0);
	});

	it("frees the label ACL when SetSecurityInfo fails", () => {
		const { api, calls } = makeLabelApi({ tempRoot: ".", setFailure: /object$/u });
		const handle = openSecurityHandle(api as never, "C:\\fixture\\object", abi.WRITE_OWNER);
		expect(() => writeLabel(api as never, handle, MEDIUM_SID, 0)).toThrowError(/SetSecurityInfo/u);
		expect(calls.filter((call) => call.name === "localFree")).toHaveLength(1);
	});

	it("reports integrity RIDs and can exclude inherited labels", () => {
		const sacl = fakeAcl([
			{ type: abi.SYSTEM_MANDATORY_LABEL_ACE_TYPE, flags: abi.INHERITED_ACE, mask: abi.SYSTEM_MANDATORY_LABEL_NO_WRITE_UP, sid: LOW_SID },
			{ type: abi.ACCESS_ALLOWED_ACE_TYPE, flags: 0, mask: abi.FILE_ALL_ACCESS, sid: USER_SID },
			{ type: abi.SYSTEM_MANDATORY_LABEL_ACE_TYPE, flags: 0, mask: abi.SYSTEM_MANDATORY_LABEL_NO_WRITE_UP, sid: MEDIUM_SID },
			{ type: abi.SYSTEM_MANDATORY_LABEL_ACE_TYPE, flags: 0, mask: abi.SYSTEM_MANDATORY_LABEL_NO_WRITE_UP, sid: HIGH_SID },
			{ type: abi.SYSTEM_MANDATORY_LABEL_ACE_TYPE, flags: 0, mask: abi.SYSTEM_MANDATORY_LABEL_NO_WRITE_UP, sid: USER_SID },
		]);
		expect(labelLevels(sacl)).toEqual([abi.INTEGRITY_LOW_RID, abi.INTEGRITY_MEDIUM_RID, 0x3000]);
		expect(labelLevels(sacl, true)).toEqual([abi.INTEGRITY_MEDIUM_RID, 0x3000]);
		expect(labelLevels(null)).toEqual([]);
	});
});
