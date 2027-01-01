# tsrs-lsp for Waffle

tsrs's language server as one single-threaded `wasm32-wasip1` command (`crates/tsrs_lsp_wasi`), with TypeScript's
`lib.*.d.ts` files embedded, packaged as a [Waffle](https://github.com/waffle-computer/kernel) program.

## Build and test

```sh
cd tools/wasi-lsp
bun install --frozen-lockfile
WASM_OPT=/path/to/binaryen-133/wasm-opt bun run build   # dist/tsrs-lsp.wasm and .sha256
node test/wasi-session.ts dist/tsrs-lsp.wasm            # requests to the module as a live server, in Node
bun run test:browser                                    # headless Chromium, Playwright 1.64.1
bun run test:editor                                     # a Singapore editor against the server
```

Built modules are attached to this fork's `wasi-lsp-v*` releases.

## Use

Register the module at an absolute path (here with the package's `tsrsLsp`, or your own `defineProgramPackage` entry
pointing at a downloaded `tsrs-lsp.wasm`), then start it:

```ts
import { startCommand } from "@waffle-os/runtime/command";
import { TSRS_LSP_PATH, tsrsLsp } from "tsrs-lsp-wasi";

await runtime.programs.onDemand(tsrsLsp);
const server = startCommand(runtime, TSRS_LSP_PATH, {
  filesystem: "runtime-root",
  cwd: "/home/project",
  stdin, // LSP frames (Content-Length) in
  stdout: { limitBytes: 0, onChunk }, // LSP frames out
});
```

The server takes no flags. File diagnostics are pull-only (`textDocument/diagnostic`), as in TypeScript 7.
The single-thread patch and its limits are described in `notes/wasi-lsp.md`.
