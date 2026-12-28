import assert from "node:assert/strict";
import { closeSync, fstatSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WASI } from "node:wasi";

const [, , wasmPath] = process.argv;
assert(wasmPath, "usage: node test/wasi-smoke.ts <tsrs-lsp.wasm>");

const request = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  // More than the protocol reader's 4 KiB, less than Rust stdin's 8 KiB.
  params: { processId: null, rootUri: null, capabilities: {}, clientInfo: { name: "x".repeat(6000) } },
});

const scratch = mkdtempSync(join(tmpdir(), "tsrs-wasi-smoke-"));
try {
  const inputPath = join(scratch, "stdin");
  const outputPath = join(scratch, "stdout");
  writeFileSync(inputPath, `Content-Length: ${Buffer.byteLength(request)}\r\n\r\n${request}`);
  const stdin = openSync(inputPath, "r");
  const stdout = openSync(outputPath, "w");
  try {
    const wasi = new WASI({ version: "preview1", stdin, stdout, returnOnExit: true });
    const module = await WebAssembly.compile(readFileSync(wasmPath));
    // A live client sends nothing else until the reply. A regular file would
    // hide a second read-ahead buffer by reporting EOF as immediately ready.
    const inputSize = fstatSync(stdin).size;
    let consumed = 0;
    const { fd_read, poll_oneoff } = wasi.wasiImport;
    const imports = {
      ...wasi.wasiImport,
      fd_read(fd: number, vec: number, count: number, read: number) {
        const result = fd_read(fd, vec, count, read);
        if (fd === 0 && result === 0) {
          const memory = instance.exports.memory as WebAssembly.Memory;
          consumed += new DataView(memory.buffer).getUint32(read, true);
        }
        return result;
      },
      poll_oneoff(...args: number[]) {
        if (consumed === inputSize) assert(fstatSync(stdout).size > 0, "polled past a complete request before answering");
        return poll_oneoff(...args);
      },
    };
    const instance: WebAssembly.Instance = await WebAssembly.instantiate(module, { wasi_snapshot_preview1: imports });
    assert.equal(wasi.start(instance), 0, "the server must exit cleanly at EOF");
  } finally {
    closeSync(stdin);
    closeSync(stdout);
  }

  const output = readFileSync(outputPath);
  const headerEnd = output.indexOf("\r\n\r\n");
  assert(headerEnd !== -1, "missing LSP response header");
  const length = /^Content-Length: (\d+)\r?$/im.exec(output.toString("ascii", 0, headerEnd));
  const body = output.subarray(headerEnd + 4);
  assert.equal(Number(length?.[1]), body.length, "incorrect LSP response Content-Length");
  const response = JSON.parse(body.toString("utf8"));
  assert.equal(response.jsonrpc, "2.0");
  assert.equal(response.id, 1);
  assert.equal(response.result?.capabilities?.hoverProvider, true, "initialize must advertise hover support");
  console.log("WASI smoke passed: initialize over stdio and exit at EOF");
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
