import { describe, expect, it } from "vitest";
import { buildCommandLine } from "../../../src/runtime/argv.js";

describe("buildCommandLine", () => {
	it("quotes Windows empty arguments, whitespace, quotes and trailing backslashes literally", () => {
		expect(
			buildCommandLine(
				[
					"C:\\Program Files\\Node\\node.exe",
					"",
					"plain",
					"two words",
					'quote"inside',
					"trailing\\",
				],
				"win32",
			),
		).toBe(
			'"C:\\Program Files\\Node\\node.exe" "" plain "two words" "quote\\"inside" "trailing\\\\"',
		);
	});

	it("doubles backslashes that precede a Windows quote", () => {
		expect(buildCommandLine(["node.exe", 'a\\"b'], "win32")).toBe('node.exe "a\\\\\\"b"');
	});

	it("single-quotes every POSIX argv entry, including empty values and shell metacharacters", () => {
		expect(
			buildCommandLine(
				["/bin/sh", "", "a b", "quote'and\"double", "$HOME;*?&|<>", "back\\slash"],
				"posix",
			),
		).toBe("'/bin/sh' '' 'a b' 'quote'\\''and\"double' '$HOME;*?&|<>' 'back\\slash'");
	});

	it("rejects an empty argv, an empty executable and an unknown command-line style", () => {
		expect(() => buildCommandLine([], "posix")).toThrow(/argv/);
		expect(() => buildCommandLine([""], "win32")).toThrow(/executable/);
		expect(() => buildCommandLine(["echo"], "other" as "posix")).toThrow(/command-line style/);
	});
});
