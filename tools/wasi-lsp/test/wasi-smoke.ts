import assert from "node:assert/strict";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WASI } from "node:wasi";

const [, , wasmPath] = process.argv;
assert(wasmPath, "usage: node test/wasi-smoke.ts <tsrs-lsp.wasm>");

const request = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { processId: null, rootUri: null, capabilities: {} },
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
    const instance = await WebAssembly.instantiate(module, { wasi_snapshot_preview1: wasi.wasiImport });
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
