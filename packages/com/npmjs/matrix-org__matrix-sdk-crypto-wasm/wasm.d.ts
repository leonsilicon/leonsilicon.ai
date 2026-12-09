// The Cloudflare Vite plugin, which bundles the Workers, imports a .wasm file as a compiled module.
declare module "*.wasm" {
  const value: WebAssembly.Module;
  export default value;
}
