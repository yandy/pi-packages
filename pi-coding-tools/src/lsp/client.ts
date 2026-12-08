import { type ChildProcess, spawn } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { detectHost, type CommandLaunch, type Host } from "@yandy0725/pi-shared/host";
import {
	createMessageConnection,
	type MessageConnection,
	StreamMessageReader,
	StreamMessageWriter,
} from "vscode-jsonrpc/node";
import type { ServerDef } from "./servers";
import type { DocumentSymbol, Hover, Location, LocationLink, SymbolInformation } from "./types";

const POST_OPEN_DELAY_MS = 200;

/** Injected dependencies: the host adapter picks the launch shape, `spawnFn` lets tests fake the child. */
export interface LspClientDeps {
	host?: Host;
	spawnFn?: typeof spawn;
}

/**
 * Resolve a server command to something spawnable: the executable is looked up on `PATH` first,
 * and the host decides how to run it (a Windows `.cmd` / `.bat` shim goes through `cmd.exe`).
 */
export function launchCommand(host: Host, command: readonly string[]): CommandLaunch {
	const [name = "", ...args] = command;
	return host.launch(host.resolveCommand(name) ?? name, args);
}

export class LspClient {
	private conn: MessageConnection | null = null;
	private proc: ChildProcess | null = null;
	private readonly host: Host;
	private readonly openedFiles = new Set<string>();
	private readonly documentVersions = new Map<string, number>();
	private readonly lastMtime = new Map<string, number>();
	private alive = false;

	constructor(
		private readonly root: string,
		private readonly server: ServerDef,
		private readonly deps: LspClientDeps = {},
	) {
		this.host = deps.host ?? detectHost();
	}

	command(): string[] {
		return this.server.command;
	}

	isAlive(): boolean {
		return this.alive;
	}

	async start(): Promise<void> {
		const launch = launchCommand(this.host, this.server.command);
		const spawnFn = this.deps.spawnFn ?? spawn;
		const proc = spawnFn(launch.file, [...launch.args], {
			...launch.options,
			cwd: this.root,
			stdio: ["pipe", "pipe", "pipe"],
		});
		this.proc = proc;
		// Listeners go on first: a spawnFn can emit `spawn` or `error` right after it returns.
		// A runtime error kills the client and releases the connection: an `exit` event may never follow.
		proc.on("error", () => {
			this.alive = false;
			this.disposeConnection();
		});
		proc.once("exit", () => {
			this.alive = false;
		});
		let rejectSpawned: ((error: Error) => void) | undefined;
		const spawned = new Promise<void>((resolveSpawned, reject) => {
			rejectSpawned = reject;
			proc.once("spawn", () => {
				this.alive = true;
				resolveSpawned();
			});
		});
		// A failed spawn releases the connection the client may already hold, then rejects.
		const onSpawnError = (error: Error): void => {
			this.disposeConnection();
			rejectSpawned?.(error);
		};
		proc.once("error", onSpawnError);
		this.conn = createMessageConnection(new StreamMessageReader(proc.stdout), new StreamMessageWriter(proc.stdin));
		this.conn.listen();
		try {
			await spawned;
		} finally {
			// The rejecting listener only matters until the start promise settles; a later error goes to the
			// persistent listener above instead of firing a handler nobody can observe.
			proc.off("error", onSpawnError);
		}
	}

	/** Dispose the JSON-RPC connection (if any) and forget it, so a dead client holds no open streams. */
	private disposeConnection(): void {
		if (!this.conn) return;
		this.conn.dispose();
		this.conn = null;
	}

	async initialize(): Promise<void> {
		if (!this.conn) throw new Error("not started");
		await this.conn.sendRequest("initialize", {
			processId: process.pid,
			rootUri: pathToFileURL(this.root).href,
			capabilities: {
				textDocument: {
					documentSymbol: { hierarchicalDocumentSymbolSupport: true },
					hover: { contentFormat: ["markdown", "plaintext"] },
					definition: { linkSupport: true },
				},
			},
			workspaceFolders: [{ uri: pathToFileURL(this.root).href, name: "root" }],
			initializationOptions: this.server.initOptions ?? {},
		});
		await this.conn.sendNotification("initialized", {});
	}

	private async sendRequest<R>(method: string, params: unknown): Promise<R> {
		if (!this.conn) throw new Error("not started");
		return this.conn.sendRequest(method, params);
	}

	private async sendNotification(method: string, params: unknown): Promise<void> {
		if (!this.conn) throw new Error("not started");
		await this.conn.sendNotification(method, params);
	}

	async openFile(filePath: string): Promise<void> {
		const absPath = resolve(filePath);
		const uri = pathToFileURL(absPath).href;

		const mtime = statSync(absPath).mtimeMs;
		if (this.openedFiles.has(absPath)) {
			// mtime unchanged → skip (no disk read)
			if (this.lastMtime.get(uri) === mtime) return;
			// mtime changed → close to re-open below (captures external edits)
			await this.sendNotification("textDocument/didClose", { textDocument: { uri } });
			this.openedFiles.delete(absPath);
		}

		const text = readFileSync(absPath, "utf-8");
		const version = (this.documentVersions.get(uri) ?? 0) + 1;
		this.documentVersions.set(uri, version);
		this.lastMtime.set(uri, mtime);
		await this.sendNotification("textDocument/didOpen", {
			textDocument: { uri, languageId: this.server.languageId, version, text },
		});
		this.openedFiles.add(absPath);
		await new Promise((r) => setTimeout(r, POST_OPEN_DELAY_MS));
	}

	async hover(filePath: string, line: number, character: number): Promise<Hover> {
		const absPath = resolve(filePath);
		await this.openFile(absPath);
		return this.sendRequest<Hover>("textDocument/hover", {
			textDocument: { uri: pathToFileURL(absPath).href },
			position: { line: line - 1, character },
		});
	}

	async documentSymbols(filePath: string): Promise<Array<DocumentSymbol | SymbolInformation>> {
		const absPath = resolve(filePath);
		await this.openFile(absPath);
		return this.sendRequest<Array<DocumentSymbol | SymbolInformation>>("textDocument/documentSymbol", {
			textDocument: { uri: pathToFileURL(absPath).href },
		});
	}

	async definition(
		filePath: string,
		line: number,
		character: number,
	): Promise<Location | LocationLink | Array<Location | LocationLink> | null> {
		const absPath = resolve(filePath);
		await this.openFile(absPath);
		return this.sendRequest("textDocument/definition", {
			textDocument: { uri: pathToFileURL(absPath).href },
			position: { line: line - 1, character },
		});
	}

	async references(filePath: string, line: number, character: number, includeDeclaration = true): Promise<Location[]> {
		const absPath = resolve(filePath);
		await this.openFile(absPath);
		return this.sendRequest<Location[]>("textDocument/references", {
			textDocument: { uri: pathToFileURL(absPath).href },
			position: { line: line - 1, character },
			context: { includeDeclaration },
		});
	}

	async stop(): Promise<void> {
		this.alive = false;
		try {
			if (this.conn) {
				await this.conn.sendRequest("shutdown", null).catch(() => {});
				await this.conn.sendNotification("exit", null).catch(() => {});
			}
		} catch {}
		this.disposeConnection();
		if (this.proc) {
			this.proc.stdin?.destroy();
			this.host.killTree(this.proc, "SIGKILL");
			this.proc = null;
		}
	}
}
