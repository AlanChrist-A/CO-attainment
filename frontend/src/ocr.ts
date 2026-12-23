// OCR for scanned syllabus pages. Shared by the browser (api.ts) and the accuracy benchmark, so both run the same code.

/** [text, x, y (middle of the text, PDF points from the bottom of the page), width, height] – the shape pdf.js text has. */
export type Item = [string, number, number, number, number];

export type Box = { x: number; y: number; width: number; height: number };

/** What this module needs from an OCR engine (PaddleOCR in the app). Boxes are in pixels of the page picture. */
export interface OcrEngine {
  /** Finds and reads all text on the page. */
  read(image: unknown): Promise<{ text: string; box: Box }[]>;
  /** Reads the text inside each given box, without looking for text first. */
  readBoxes(image: unknown, boxes: Box[]): Promise<string[]>;
}

const DIGIT: Record<string, string> = { O: "0", o: "0", Q: "0", D: "0", I: "1", l: "1", "|": "1", i: "1", S: "5", s: "5", Z: "2", z: "2", B: "8" };

/**
 * Puts back characters OCR commonly mixes up, but only in the short codes the syllabus tables use, where the
 * right answer is clear from the shape: CO labels (COS → CO5), TPS levels (IPS3 → TPS3) and numbers (7O → 70).
 * Ordinary words are left alone.
 */
export function fixWord(raw: string): string {
  const t = raw.replace(/^[|\[\]{}()'"‘’“”`,.:;_~-]+/, "").replace(/[|\[\]{}()'"‘’“”`,.:;°*_~-]+$/, "");
  if (!t) return raw;
  // CO labels: co1, Cco3, C06, COS → CO1, CO3, CO6, CO5. "COs" is the column head, not CO5.
  let m = t === "COs" ? null : /^[CcGg]{1,2}[Oo0Q]([0-9]|[SsIilt|Zz])$/.exec(t);
  if (m) return "CO" + (DIGIT[m[1]] ?? (m[1] === "t" ? "1" : m[1]));
  m = /^[TIl1|][PF][S5$]([0-9SZzlI|])$/.exec(t);
  if (m) return "TPS" + (DIGIT[m[1]] ?? m[1]);
  m = /^([0-9OoQDIl|SZz]{1,3})(%?)$/.exec(t);
  if (m && /\d/.test(m[1]) && /\D/.test(m[1])) return [...m[1]].map((c) => DIGIT[c] ?? c).join("") + m[2];
  if (/^\d{1,3}%?$/.test(t)) return t;
  return raw;
}

/**
 * Reads one page picture. `rgba` is the page rendered at `scale` × PDF points; it is straightened in place.
 * `toImage` turns pixels into something the engine accepts (a canvas).
 *
 * Tables are where OCR goes wrong: small numbers in narrow cells get missed or glued together ("456123"). So the
 * table grid is found from its ruled lines, and every one-line cell is read on its own and placed at the cell.
 */
export async function ocrPage(
  engine: OcrEngine,
  rgba: Uint8ClampedArray,
  w: number,
  h: number,
  scale: number,
  toImage: (rgba: Uint8ClampedArray, w: number, h: number) => unknown,
): Promise<Item[]> {
  let gray = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) gray[i] = (rgba[i * 4] * 299 + rgba[i * 4 + 1] * 587 + rgba[i * 4 + 2] * 114) / 1000;
  const angle = skewAngle(gray, w, h);
  if (Math.abs(angle) >= 0.1) gray = rotate(gray, w, h, angle);
  for (let i = 0; i < w * h; i++) rgba[i * 4] = rgba[i * 4 + 1] = rgba[i * 4 + 2] = gray[i];
  const image = toImage(rgba, w, h);

  let words = (await engine.read(image)).filter((x) => x.text.trim());
  const heights = words.map((x) => x.box.height).sort((a, b) => a - b);
  const lineH = heights[heights.length >> 1] || scale * 12;
  const dark = adaptiveThreshold(gray, w, h, Math.round(scale * 12));
  const cells: { cell: Box; ink: Box }[] = [];
  for (const c of tableCells(dark, w, h, scale)) {
    const ink = inkBox(dark, w, c, Math.ceil(scale * 2));
    // A double rule finds the same cell twice; read its text once.
    if (ink && ink.height <= lineH * 1.6 && !cells.some((o) => overlap(o.ink, ink) > 0.5 * ink.width * ink.height)) cells.push({ cell: c, ink });
  }
  if (cells.length) {
    // A lone digit is a crop a few pixels wide, too narrow for the reader: widen it to twice its height.
    const crop = ({ ink, cell }: { ink: Box; cell: Box }) =>
      pad(ink, ink.width < ink.height * 0.6 ? Math.ceil(ink.height - ink.width / 2) : Math.round(scale * 2), Math.round(scale * 2), cell);
    const texts = await engine.readBoxes(image, cells.map(crop));
    const read = cells.flatMap((c, i) => (texts[i]?.trim() ? [{ text: texts[i].trim(), box: c.ink, cell: c.cell }] : []));
    // A word found on the whole page that sits mostly inside a cell read on its own is replaced by that reading.
    words = words.filter((x) => !read.some((r) => overlap(x.box, r.cell) > 0.4 * x.box.width * x.box.height));
    words.push(...read);
  }
  return words.map(({ text, box }) => [
    fixWord(text.trim()),
    +(box.x / scale).toFixed(1),
    +((h - box.y - box.height / 2) / scale).toFixed(1), // y is flipped: PDF counts up
    +(box.width / scale).toFixed(1),
    +(box.height / scale).toFixed(1),
  ]);
}

const overlap = (a: Box, b: Box) =>
  Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)) *
  Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));

const pad = (b: Box, px: number, py: number, within: Box): Box => {
  const x = Math.max(within.x, b.x - px), y = Math.max(within.y, b.y - py);
  return { x, y, width: Math.min(within.x + within.width, b.x + b.width + px) - x, height: Math.min(within.y + within.height, b.y + b.height + py) - y };
};

// The ink inside a cell, staying `margin` pixels clear of its borders; null when the cell is empty.
function inkBox(dark: Uint8Array, w: number, c: Box, margin: number): Box | null {
  let x0 = Infinity, y0 = Infinity, x1 = -1, y1 = -1, n = 0;
  for (let y = c.y + margin; y < c.y + c.height - margin; y++)
    for (let x = c.x + margin; x < c.x + c.width - margin; x++)
      if (dark[y * w + x]) (n++, (x0 = Math.min(x0, x)), (x1 = Math.max(x1, x)), (y0 = Math.min(y0, y)), (y1 = Math.max(y1, y)));
  return n >= margin * margin * 2 ? { x: x0, y: y0, width: x1 - x0 + 1, height: y1 - y0 + 1 } : null;
}

type Rule = { at: number; from: number; to: number }; // a ruled line: its row (or column) and where it starts and ends

// Long straight runs of ink: table rules. A rule a few pixels thick is merged into one.
function rules(dark: Uint8Array, w: number, h: number, horizontal: boolean, minRun: number, gap: number): Rule[] {
  const len = horizontal ? w : h, count = horizontal ? h : w;
  const at = (k: number, r: number) => (horizontal ? dark[r * w + k] : dark[k * w + r]);
  const raw: Rule[] = [];
  for (let r = 0; r < count; r++) {
    let start = -1, last = -1, ink = 0;
    const close = () => {
      if (start >= 0 && last - start + 1 >= minRun && ink >= 0.85 * (last - start + 1)) raw.push({ at: r, from: start, to: last });
      start = -1;
      ink = 0;
    };
    for (let k = 0; k < len; k++)
      if (at(k, r)) {
        if (start < 0 || k - last > gap) close(), (start = k);
        last = k;
        ink++;
      }
    close();
  }
  const out: (Rule & { n: number })[] = [];
  for (const s of raw) {
    const m = out.find((o) => s.at - o.at <= gap + o.n && s.from <= o.to && o.from <= s.to);
    if (m) (m.from = Math.min(m.from, s.from)), (m.to = Math.max(m.to, s.to)), (m.n = s.at - m.at + 1);
    else out.push({ ...s, n: 1 });
  }
  return out.map((o) => ({ at: o.at + (o.n >> 1), from: o.from, to: o.to }));
}

/** The cells of every ruled table on the page: boxes closed by a rule on all four sides, merged cells included. */
export function tableCells(dark: Uint8Array, w: number, h: number, scale: number): Box[] {
  const gap = Math.round(scale * 1.5), tol = Math.round(scale * 3);
  const H = rules(dark, w, h, true, Math.round(scale * 20), gap).sort((a, b) => a.at - b.at);
  const V = rules(dark, w, h, false, Math.round(scale * 12), gap).sort((a, b) => a.at - b.at);
  const crosses = (r: Rule, p: number) => r.from - tol <= p && p <= r.to + tol;
  const cells: Box[] = [];
  for (const v of V)
    for (const top of H) {
      if (!crosses(top, v.at) || !crosses(v, top.at)) continue; // not a top-left corner
      const bottom = H.find((b) => b.at > top.at + tol && crosses(b, v.at) && crosses(v, b.at));
      if (!bottom) continue;
      const right = V.find((r) => r.at > v.at + tol && crosses(top, r.at) && crosses(bottom, r.at) && crosses(r, top.at) && crosses(r, bottom.at));
      if (right) cells.push({ x: v.at, y: top.at, width: right.at - v.at, height: bottom.at - top.at });
    }
  return cells;
}

// Bradley's method: a pixel is ink when clearly darker than the average around it. Works under uneven light.
function adaptiveThreshold(gray: Uint8Array, w: number, h: number, half: number): Uint8Array {
  const W = w + 1;
  const sat = new Uint32Array(W * (h + 1)); // summed-area table
  for (let y = 0; y < h; y++) {
    let row = 0;
    for (let x = 0; x < w; x++) {
      row += gray[y * w + x];
      sat[(y + 1) * W + x + 1] = sat[y * W + x + 1] + row;
    }
  }
  const dark = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - half), y1 = Math.min(h, y + half + 1);
    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - half), x1 = Math.min(w, x + half + 1);
      const sum = sat[y1 * W + x1] - sat[y0 * W + x1] - sat[y1 * W + x0] + sat[y0 * W + x0];
      const g = gray[y * w + x];
      dark[y * w + x] = g < (sum / ((x1 - x0) * (y1 - y0))) * 0.82 && g < 190 ? 1 : 0;
    }
  }
  return dark;
}

// Text lines are sharpest (row sums most uneven) when the page is level. Try small angles on a shrunken copy.
function skewAngle(gray: Uint8Array, w: number, h: number): number {
  const f = 4, sw = Math.floor(w / f), sh = Math.floor(h / f);
  const pts: number[] = [];
  for (let y = 0; y < sh; y++)
    for (let x = 0; x < sw; x++) {
      let s = 0;
      for (let dy = 0; dy < f; dy++) for (let dx = 0; dx < f; dx++) s += gray[(y * f + dy) * w + x * f + dx];
      if (s / (f * f) < 128) pts.push(x, y);
    }
  if (pts.length < 200) return 0;
  const score = (deg: number) => {
    const t = Math.tan((deg * Math.PI) / 180);
    const rows = new Float64Array(sh + sw);
    for (let i = 0; i < pts.length; i += 2) {
      const r = Math.round(pts[i + 1] - pts[i] * t + sw / 2);
      if (r >= 0 && r < rows.length) rows[r]++;
    }
    let v = 0;
    for (const r of rows) v += r * r;
    return v;
  };
  let best = 0, bestScore = -1;
  for (let d = -3; d <= 3.001; d += 0.2) {
    const sc = score(d);
    if (sc > bestScore) [best, bestScore] = [d, sc];
  }
  for (let d = best - 0.2; d <= best + 0.2001; d += 0.05) {
    const sc = score(d);
    if (sc > bestScore) [best, bestScore] = [d, sc];
  }
  return Math.round(best * 100) / 100;
}

// Rotates about the centre so a page tilted by `deg` comes out level (bilinear; outside is white).
function rotate(gray: Uint8Array, w: number, h: number, deg: number): Uint8Array {
  const out = new Uint8Array(w * h).fill(255);
  const a = (deg * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a), cx = w / 2, cy = h / 2;
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const sx = c * (x - cx) - s * (y - cy) + cx, sy = s * (x - cx) + c * (y - cy) + cy;
      const x0 = Math.floor(sx), y0 = Math.floor(sy);
      if (x0 < 0 || y0 < 0 || x0 >= w - 1 || y0 >= h - 1) continue;
      const fx = sx - x0, fy = sy - y0, i = y0 * w + x0;
      out[y * w + x] =
        (gray[i] * (1 - fx) + gray[i + 1] * fx) * (1 - fy) + (gray[i + w] * (1 - fx) + gray[i + w + 1] * fx) * fy;
    }
  return out;
}
