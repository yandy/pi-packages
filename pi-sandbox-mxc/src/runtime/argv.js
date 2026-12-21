// @ts-check

/**
 * Quote one argv entry for the Windows CommandLineToArgvW convention. This is
 * argv preservation, not cmd.exe/PowerShell source generation.
 * @param {string} argument
 * @returns {string}
 */
function quoteWindowsArg(argument) {
	if (argument === "") return '""';
	// A trailing backslash must be quoted so it can be doubled before the
	// closing quote; otherwise it would escape that quote.
	if (!/[\s"]/u.test(argument) && !argument.endsWith("\\")) return argument;
	let quoted = '"';
	for (let index = 0; index < argument.length; index += 1) {
		let backslashes = 0;
		while (index < argument.length && argument.charAt(index) === "\\") {
			backslashes += 1;
			index += 1;
		}
		if (index === argument.length) {
			quoted += "\\".repeat(backslashes * 2);
		} else if (argument.charAt(index) === '"') {
			quoted += `${"\\".repeat(backslashes * 2 + 1)}"`;
		} else {
			quoted += "\\".repeat(backslashes) + argument.charAt(index);
		}
	}
	return `${quoted}"`;
}

/**
 * Quote one argv entry for a POSIX shell command line. Single quotes preserve
 * empty arguments and all shell metacharacters; an embedded quote ends the
 * quoted segment, emits an escaped quote, then resumes it.
 * @param {string} argument
 * @returns {string}
 */
function quotePosixArg(argument) {
	return `'${argument.replaceAll("'", "'\\''")}'`;
}

/**
 * Serialize a complete argv array, including its executable at index zero.
 * The caller chooses the SDK backend's command-line convention explicitly.
 * @param {readonly string[]} argv
 * @param {"win32" | "posix"} style
 * @returns {string}
 */
export function buildCommandLine(argv, style) {
	if (!Array.isArray(argv) || argv.length === 0) throw new Error("container argv must not be empty");
	if (argv.some((argument) => typeof argument !== "string")) {
		throw new Error("container argv entries must be strings");
	}
	if (argv[0].length === 0) throw new Error("container executable must not be empty");
	if (style !== "win32" && style !== "posix") throw new Error(`unknown command-line style: ${String(style)}`);
	return argv.map(style === "win32" ? quoteWindowsArg : quotePosixArg).join(" ");
}
