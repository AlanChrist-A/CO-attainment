// Reads scanned pages with PaddleOCR in a worker, so the page stays responsive. The models and the ONNX runtime are
// served by this site (public/ocr, assets): nothing is sent anywhere.
import * as ort from "onnxruntime-web";
import { PaddleOcrService, type RecognitionOptions } from "ppu-paddle-ocr/web";
import wasm from "../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.wasm?url";
import mjs from "../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.mjs?url";
import { ocrPage, type OcrEngine } from "./ocr";

ort.env.wasm.wasmPaths = { wasm, mjs };
const base = `${import.meta.env.BASE_URL}ocr/`;
const service = new PaddleOcrService({
  model: { detection: `${base}det.ort`, recognition: `${base}rec.ort`, charactersDictionary: `${base}dict.txt` },
  recognition: { strategy: "per-box" } as RecognitionOptions, // the type wants the loaded dictionary too; it is filled in from `model`
  session: { executionProviders: ["wasm"] },
});
const ready = service.initialize();

const engine: OcrEngine = {
  read: async (image) => (await service.recognize(image as OffscreenCanvas)).lines.flat(),
  // One box per call: crops read together are padded to one width, which garbles narrow cells.
  readBoxes: async (image, boxes) => {
    const out: string[] = [];
    for (const b of boxes) out.push((await service.recognizeBoxes(image as OffscreenCanvas, [b]))[0]?.text ?? "");
    return out;
  },
};

self.onmessage = async ({ data }: MessageEvent<{ rgba: Uint8ClampedArray; w: number; h: number; scale: number }>) => {
  try {
    await ready;
    const items = await ocrPage(engine, data.rgba, data.w, data.h, data.scale, (px, w, h) => {
      const canvas = new OffscreenCanvas(w, h);
      canvas.getContext("2d")!.putImageData(new ImageData(px, w, h), 0, 0);
      return canvas;
    });
    self.postMessage({ items });
  } catch (e) {
    self.postMessage({ error: String(e) });
  }
};
