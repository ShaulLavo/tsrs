// Runs tsrs-lsp.wasm in Node as a live server over pipes and checks requests that once ended the process. A panic
// aborts the module, so a session that dies fails its case.
//   node test/wasi-session.ts <tsrs-lsp.wasm>
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { WASI } from "node:wasi";

type Message = { id?: number; method?: string; params?: any; result?: any; error?: { message: string } };
type Files = Record<string, string>;

const SERVE = "--serve";
const UNKNOWN_NAME = 2304;
const UMD_GLOBAL_IN_MODULE = 2686;
const FILE_CREATED = 1;
const FILE_CHANGED = 2;
const FILE_DELETED = 3;
// The directory walk reads this many folders itself and hands the rest to rayon.
const INLINE_FOLDERS = 64;
const PACKAGE: Files = {
  "/p/package.json": '{"dependencies":{"pkg":"1.0.0"}}',
  "/p/node_modules/pkg/package.json": '{"name":"pkg","version":"1.0.0","types":"index.d.ts"}',
  "/p/node_modules/pkg/index.d.ts": "export declare function fromPackage(): void;\n",
};

const CLOSED_FILES: Files = {
  "/p/tsconfig.json": "{}",
  "/p/main.ts": "export const helper = 1;\n",
  "/p/a.ts": "helper;\n",
  "/p/b.ts": "helper;\n",
};
const UMD_LIBRARY: Files = {
  "/p/tsconfig.json": "{}",
  "/p/lib.d.ts": "export declare const value: number;\nexport as namespace Lib;\n",
  "/p/use.ts": "Lib.value;\nexport {};\n",
};
const COMPOSITE_PROJECT: Files = {
  "/p/tsconfig.json": '{"compilerOptions":{"composite":true}}',
  "/p/a.ts": "export const first = 1;\n",
  "/p/b.ts": "export const second = 2;\n",
};

// `three` references `two`, which references `one`, whose file uses one in `three`.
const REFERENCE_CHAIN: Files = {
  "/p/one/tsconfig.json": '{"compilerOptions":{"composite":true}}',
  "/p/one/a.ts": "export const first = 1;\n",
  "/p/one/b.ts": 'import { third } from "../three/c";\nexport const second = third;\n',
  "/p/two/tsconfig.json": '{"compilerOptions":{"composite":true},"references":[{"path":"../one"}]}',
  "/p/three/tsconfig.json": '{"references":[{"path":"../two"}]}',
  "/p/three/c.ts": "export const third = 3;\n",
};
const MISSING_REFERENCE: Files = {
  "/p/tsconfig.json": '{"compilerOptions":{"composite":true},"references":[{"path":"../missing"}]}',
  "/p/a.ts": "export const first = 1;\n",
};

async function serve(path: string, preopen: string) {
  const wasi = new WASI({ version: "preview1", preopens: { "/": preopen }, returnOnExit: true });
  const module = await WebAssembly.compile(readFileSync(path));
  const instance = await WebAssembly.instantiate(module, { wasi_snapshot_preview1: wasi.wasiImport });
  process.exit(wasi.start(instance));
}

const CASES: Record<string, (path: string) => Promise<void>> = {
  "completion from a package in a project with many folders": (path) =>
    session(path, manyFolders(), async (server) => {
      server.open("/p/main.ts");
      const completion = await server.request("textDocument/completion", {
        textDocument: { uri: "file:///p/main.ts" },
        position: { line: 0, character: "fromPack".length },
      });
      const labels = completion.items.map((item: { label: string }) => item.label);
      assert(labels.includes("fromPackage"), "completion must offer the package's export");
    }),
  "import fixes in files that are not open": (path) =>
    session(path, CLOSED_FILES, async (server) => {
      server.open("/p/main.ts");
      // Each request replaces the file that auto imports were last prepared for.
      for (const file of ["/p/a.ts", "/p/b.ts", "/p/a.ts"]) {
        assert.deepEqual(await server.quickFixes(file, "helper", UNKNOWN_NAME), ['Add import from "./main"']);
      }
    }),
  "import after a file creation and config change followed by typing": (path) =>
    session(path, CLOSED_FILES, async (server) => {
      const file = "/p/a.ts";
      server.open(file);
      assert.deepEqual(await server.quickFixes(file, "helper", UNKNOWN_NAME), ['Add import from "./main"']);
      server.writeAndNotify([
        ["/p/new.ts", "export const added = 1;\n", FILE_CREATED],
        ["/p/tsconfig.json", '{"compilerOptions":{"strict":true}}', FILE_CHANGED],
      ]);
      const textDocument = { uri: "file://" + file, version: 2 };
      const contentChanges = [{ text: "added;\n" }];
      server.send({ method: "textDocument/didChange", params: { textDocument, contentChanges } });
      assert.deepEqual(await server.quickFixes(file, "added", UNKNOWN_NAME), ['Add import from "./new"']);
    }),
  "UMD global fix in a file that is not open": (path) =>
    session(path, UMD_LIBRARY, async (server) => {
      const fixes = await server.quickFixes("/p/use.ts", "Lib", UMD_GLOBAL_IN_MODULE);
      assert.deepEqual(fixes, ['Add import from "./lib"']);
    }),
  "request on a deleted file of a composite project": (path) =>
    session(path, COMPOSITE_PROJECT, async (server) => {
      assert.match((await server.hover("/p/b.ts")).contents.value, /const second/);
      server.remove("/p/b.ts");
      await assert.rejects(server.hover("/p/b.ts"), /no project found/);
      assert.match((await server.hover("/p/a.ts")).contents.value, /const first/);
    }),
  "request after the folder of an open file and its project are deleted": (path) =>
    session(path, MISSING_REFERENCE, async (server) => {
      server.open("/p/a.ts");
      assert.match((await server.hover("/p/a.ts")).contents.value, /const first/);
      server.remove("/p");
      assert.match((await server.hover("/p/a.ts")).contents.value, /const first/);
    }),
  "references after the middle project of a reference chain is deleted": (path) =>
    session(path, REFERENCE_CHAIN, async (server) => {
      const referencingFiles = async (file: string) => {
        const locations = await server.request("textDocument/references", {
          ...server.exportedName(file),
          context: { includeDeclaration: true },
        });
        return locations.map(({ uri }: { uri: string }) => uri);
      };
      await server.hover("/p/three/c.ts");
      assert.deepEqual(await referencingFiles("/p/one/a.ts"), ["file:///p/one/a.ts"]);
      server.remove("/p/two/tsconfig.json");
      assert.deepEqual(await referencingFiles("/p/one/a.ts"), ["file:///p/one/a.ts"]);
    }),
};

async function runCases(path: string) {
  for (const [name, run] of Object.entries(CASES)) {
    try {
      await run(path);
      console.log(`WASI session passed: ${name}`);
    } catch (error) {
      process.exitCode = 1;
      console.error(`WASI session failed: ${name}:`, error);
    }
  }
}

function manyFolders(): Files {
  const files: Files = { ...PACKAGE, "/p/tsconfig.json": "{}", "/p/main.ts": "fromPack\nexport {};\n" };
  for (let index = 0; index <= INLINE_FOLDERS; index++) files[`/p/src/folder${index}/index.ts`] = "export {};\n";
  return files;
}

async function session(path: string, files: Files, run: (server: Server) => Promise<void>) {
  const scratch = mkdtempSync(join(tmpdir(), "tsrs-wasi-session-"));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(scratch, name)), { recursive: true });
    writeFileSync(join(scratch, name), text);
  }
  const server = new Server(path, scratch, files);
  try {
    await server.request("initialize", { processId: null, rootUri: "file:///p", capabilities: {} });
    server.send({ method: "initialized", params: {} });
    await run(server);
    await server.request("shutdown");
    server.send({ method: "exit" });
    assert.equal(await server.exited, 0, "the server must exit cleanly");
  } finally {
    server.kill();
    rmSync(scratch, { recursive: true, force: true });
  }
}

class Server {
  readonly exited: Promise<number | null>;
  readonly #child;
  readonly #files: Files;
  readonly #scratch: string;
  readonly #waiting = new Map<number, { resolve(result: any): void; reject(error: Error): void }>();
  #received = Buffer.alloc(0);
  #id = 0;

  constructor(path: string, scratch: string, files: Files) {
    this.#files = files;
    this.#scratch = scratch;
    this.#child = spawn(process.execPath, ["--no-warnings", import.meta.filename, path, SERVE, scratch], {
      stdio: ["pipe", "pipe", "inherit"],
    });
    this.#child.stdin.on("error", () => {}); // The exit below reports a server that died.
    this.#child.stdout.on("data", (chunk: Buffer) => this.#receive(chunk));
    this.exited = new Promise((resolve) => this.#child.on("exit", resolve));
    void this.exited.then((status) => {
      for (const { reject } of this.#waiting.values()) reject(new Error(`the server exited with status ${status}`));
    });
  }

  kill() {
    this.#child.kill();
  }

  send(message: Message) {
    const body = JSON.stringify({ jsonrpc: "2.0", ...message });
    this.#child.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  }

  request(method: string, params?: unknown): Promise<any> {
    const id = ++this.#id;
    return new Promise((resolve, reject) => {
      this.#waiting.set(id, { resolve, reject });
      this.send({ id, method, params });
    });
  }

  open(file: string) {
    const textDocument = { uri: `file://${file}`, languageId: "typescript", version: 1, text: this.#files[file] };
    this.send({ method: "textDocument/didOpen", params: { textDocument } });
  }

  writeAndNotify(files: readonly [string, string, number][]) {
    const changes = files.map(([file, text, type]) => {
      writeFileSync(join(this.#scratch, file), text);
      return { uri: "file://" + file, type };
    });
    this.send({ method: "workspace/didChangeWatchedFiles", params: { changes } });
  }

  remove(path: string) {
    rmSync(join(this.#scratch, path), { recursive: true });
    const changes = [{ uri: `file://${path}`, type: FILE_DELETED }];
    this.send({ method: "workspace/didChangeWatchedFiles", params: { changes } });
  }

  // The name declared after `export const ` on the first line.
  exportedName(file: string) {
    return { textDocument: { uri: `file://${file}` }, position: { line: 0, character: "export const ".length } };
  }

  hover(file: string): Promise<any> {
    return this.request("textDocument/hover", this.exportedName(file));
  }

  // The titles of the fixes for an error on `name`, which starts the file.
  async quickFixes(file: string, name: string, code: number): Promise<string[]> {
    const range = { start: { line: 0, character: 0 }, end: { line: 0, character: name.length } };
    const actions = await this.request("textDocument/codeAction", {
      textDocument: { uri: `file://${file}` },
      range,
      context: { diagnostics: [{ range, code, source: "ts", message: name }] },
    });
    return actions.map((action: { title: string }) => action.title);
  }

  #receive(chunk: Buffer) {
    this.#received = Buffer.concat([this.#received, chunk]);
    for (let message = this.#take(); message; message = this.#take()) this.#handle(message);
  }

  #take(): Message | undefined {
    const headerEnd = this.#received.indexOf("\r\n\r\n");
    if (headerEnd === -1) return undefined;
    const length = /^Content-Length: (\d+)\r?$/im.exec(this.#received.toString("ascii", 0, headerEnd));
    const start = headerEnd + 4;
    const end = start + Number(length?.[1]);
    if (this.#received.length < end) return undefined;
    const body = this.#received.toString("utf8", start, end);
    this.#received = this.#received.subarray(end);
    return JSON.parse(body);
  }

  #handle({ id, method, params, result, error }: Message) {
    if (id === undefined) return;
    if (method) {
      const settings = method === "workspace/configuration" ? params.items.map(() => null) : null;
      this.send({ id, result: settings });
      return;
    }
    const waiting = this.#waiting.get(id);
    this.#waiting.delete(id);
    if (error) waiting?.reject(new Error(error.message));
    else waiting?.resolve(result);
  }
}

const [, , wasmPath, mode, root] = process.argv;
assert(wasmPath, "usage: node test/wasi-session.ts <tsrs-lsp.wasm>");
if (mode === SERVE) await serve(wasmPath, root!);
else await runCases(wasmPath);
