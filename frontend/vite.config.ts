import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  // PaddleOCR runs on the plain WASM build of ONNX Runtime (12 MB) instead of the default WebGPU one (23 MB).
  resolve: { alias: [{ find: /^onnxruntime-web$/, replacement: "onnxruntime-web/wasm" }] },
  worker: { format: "es" },
  server: {
    port: 5173,
    fs: { allow: [".", "../backend/app"] }, // the worker loads the Python files; nothing else outside frontend/ is served
  },
});
