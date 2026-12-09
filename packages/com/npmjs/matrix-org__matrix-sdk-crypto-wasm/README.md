# @-/com.npmjs.matrix-org__matrix-sdk-crypto-wasm

Initializes Matrix crypto-wasm 19.1.0 on demand in Workers. The Cloudflare Vite plugin imports the
upstream `.wasm` file as a compiled module. The wrapper uses the generated bindings directly
because the upstream entry points expect to fetch or read the binary, or import its exports
through the WebAssembly ESM integration proposal.

The loader was copied from [Jaws at `f9a25fc`](https://github.com/leonsilicon/jaws/tree/f9a25fc188a877ef3e6dc4b6fa10d4fe52d38d15/packages/com/npmjs/matrix-org__matrix-sdk-crypto-wasm).
The upstream Apache-2.0 SDK is installed from the workspace catalog.
