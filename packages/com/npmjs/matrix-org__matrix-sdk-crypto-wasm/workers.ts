// The upstream exports hide these two files. This wrapper is the only caller of them.
/* oxlint-disable flatcap/no-relative-imports, flatcap/no-workspace-import-bypass */
// @ts-expect-error wasm-bindgen publishes the corresponding types under a different filename.
import * as rawBindings from "./node_modules/@matrix-org/matrix-sdk-crypto-wasm/pkg/matrix_sdk_crypto_wasm_bg.js";
import wasmModule from "./node_modules/@matrix-org/matrix-sdk-crypto-wasm/pkg/matrix_sdk_crypto_wasm_bg.wasm";
/* oxlint-enable flatcap/no-relative-imports, flatcap/no-workspace-import-bypass */

type MatrixCryptoBindings = Omit<typeof import("@matrix-org/matrix-sdk-crypto-wasm"), "initAsync">;

const bindings = rawBindings as MatrixCryptoBindings & {
  __wbg_set_wasm(exports: WebAssembly.Exports): void;
};

let memory: WebAssembly.Memory | undefined;

export function loadMatrixCrypto(): MatrixCryptoBindings {
  if (!memory) {
    const { exports } = new WebAssembly.Instance(wasmModule as WebAssembly.Module, {
      "./matrix_sdk_crypto_wasm_bg.js": rawBindings as WebAssembly.ModuleImports,
    });
    bindings.__wbg_set_wasm(exports);
    (exports.__wbindgen_start as () => void)();
    memory = exports.memory as WebAssembly.Memory;
  }
  return bindings;
}

export function wasmMemoryBytes(): number {
  return memory?.buffer.byteLength ?? 0;
}
