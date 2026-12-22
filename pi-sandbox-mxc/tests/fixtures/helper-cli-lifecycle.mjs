import { runHelperCli } from "../../src/runtime/cli.js";

const mode = process.argv[2] ?? "unsettled";
runHelperCli(async () => {
	if (mode === "settled") return 23;
	if (mode === "rejected") throw new Error("fixture failure");
	/** @type {Promise<number>} */
	const unsettled = new Promise(() => {});
	return unsettled;
}, "sandbox-mxc-test");
