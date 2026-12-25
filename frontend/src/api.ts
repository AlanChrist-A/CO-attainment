import type { Item } from "./ocr";

export type Issue = { level: "error" | "warning" | "info"; message: string; cell: string | null };

export type Question = { letter: string; component: string; co: number | null; max: number | null };

export type Analysis = {
  sheet: string;
  sheet_names: string[];
  header_rows: { component: number | null; co: number | null; max: number };
  questions: Question[];
  student_count: number;
  detected_cos: number[];
  issues: Issue[];
  ignored: { from: string; label: string; reason: string }[];
  terminal: Question[];
  sheet_ep: Record<string, number>;
  sheet_ela: Record<string, number>;
  sheet_weight: number | null; // internal (CA) weight the sheet itself uses, e.g. "CA - 0.4 wt"
};

export type CourseType = "tcp" | "theory" | "practical" | "audit";

export type SyllabusCourse = {
  code: string;
  name: string;
  category: string;
  ltpc: (number | null)[];
  course_type: CourseType | "";
  semester: string;
  ca_weight: number | null; // CA marks out of 100, when the PDF has the scheme of examinations
  cos: { co: number; tps: number | null; ep: number | null; ela: number | null; ep_grade: string | null }[];
  pattern: Record<string, Record<string, number>>; // component -> CO -> % of that component
  designers: string[];
  page: number;
  notes: string[];
};

export type Syllabus = { pages: number; courses: SyllabusCourse[] };

export const THEORY_COMPONENTS = ["CAT1", "A1", "CAT2", "A2", "Terminal"] as const;
export const FROM_FILE = "From file";

export type TheoryFile = { file: File; sheet: string; component: string };

export type TheoryAnalysis = Analysis & {
  files: { name: string; sheet: string; sheet_names: string[]; component: string; students: number; questions: number }[];
  mismatch: { reg: string; name: string; missing_from: string[] }[];
  sources: { letter: string; file: string; column: string }[];
};

export type Settings = {
  subject_code: string;
  subject_name: string;
  academic_year: string;
  semester: string;
  faculty: string;
  num_cos: number;
  ep_by_co: (number | null)[]; // null = staff have not entered it yet
  ela: (number | null)[];
  internal_weight: number;
  operator: ">=" | ">";
  terminal_operator: ">=" | ">";
  decimals: number;
  absent_policy: "zero" | "exclude";
  terminal_absent_policy: "zero" | "exclude";
  ela_compare: "exact" | "rounded";
  action_plans: Record<number, string>;
  untagged_mapping: Record<string, number[]>;
  co_override: Record<string, number>;
  excluded_columns: string[];
};

export type CoSummary = {
  co: number;
  max: number;
  questions: string[];
  ep: number;
  ela: number | null;
  count: number;
  ca_pct: number | null;
  weighted: number | null;
  te_count: number;
  te_pct: number | null;
  te_weighted: number | null;
  total: number | null;
  total_rounded: number | null;
  outcome: "Attained" | "Not Attained" | null;
  action_plan: string;
};

export type StudentRow = {
  reg: string;
  name: string;
  included: boolean;
  pct: (number | null)[];
  meets: boolean[];
  te_pct: (number | null)[];
  te_meets: boolean[];
};

export type ComputeResult = {
  n: number;
  total_students: number;
  has_terminal: boolean;
  terminal_mode: "none" | "total" | "split";
  summary: CoSummary[];
  students: StudentRow[];
  warnings: string[];
};

const MAX_UPLOAD = 15 * 1024 * 1024;
const worker = new Worker(new URL("./py.worker.ts", import.meta.url), { type: "module" });
const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
let nextId = 1;

worker.onmessage = ({ data }) => {
  const job = pending.get(data.id);
  if (!job) return;
  pending.delete(data.id);
  if (data.error) job.reject(new Error(data.error));
  else job.resolve(data.value);
};

function send<T>(message: object, transfer: Transferable[] = []): Promise<T> {
  const id = nextId++;
  return new Promise<T>((resolve, reject) => {
    pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
    worker.postMessage({ id, ...message }, transfer);
  });
}

// Start loading now so the first upload is quicker. A failure is reported on that upload.
send({ kind: "boot" }).catch(() => {});

function check(file: File) {
  if (!/\.(xlsx|xlsm)$/i.test(file.name)) throw new Error(`${file.name}: please upload an Excel .xlsx file.`);
  if (file.size === 0) throw new Error(`${file.name} is empty.`);
  if (file.size > MAX_UPLOAD) throw new Error(`${file.name} is larger than 15 MB.`);
}

async function run<T>(kind: string, file: File, sheet: string, settings?: Settings): Promise<T> {
  check(file);
  const buffer = await file.arrayBuffer();
  return send<T>({ kind, buffer, sheet, settings: settings ? JSON.stringify(settings) : "{}" }, [buffer]);
}

const MAX_PDF = 40 * 1024 * 1024;
const MIN_TEXT_ITEMS = 8; // a page with fewer text pieces than this is treated as an image
const MAX_OCR_PAGES = 40;
const OCR_SCALE = 3;

// Reads page pictures with OCR (self-hosted, runs in the browser). Positions are turned into PDF points so the
// same parser works for scanned and text PDFs. Each worker reads one page at a time on one core, so a few workers
// read pages side by side.
async function ocrPages(
  doc: { getPage: (n: number) => Promise<any> }, // eslint-disable-line @typescript-eslint/no-explicit-any
  numbers: number[],
  progress: (msg: string) => void,
): Promise<Map<number, Item[]>> {
  const cores = navigator.hardwareConcurrency || 2;
  const count = Math.max(1, Math.min(numbers.length, 3, cores - 1)); // shortcut: 3 caps memory (~250 MB each)
  const workers = Array.from({ length: count }, () => new Worker(new URL("./ocr.worker.ts", import.meta.url), { type: "module" }));
  const read = (worker: Worker, rgba: Uint8ClampedArray, w: number, h: number) =>
    new Promise<Item[]>((resolve, reject) => {
      worker.onmessage = ({ data }) => (data.error ? reject(new Error(data.error)) : resolve(data.items));
      worker.onerror = () => reject(new Error("The text reader could not start. Reload the page and try again."));
      worker.postMessage({ rgba, w, h, scale: OCR_SCALE }, [rgba.buffer]);
    });
  const out = new Map<number, Item[]>();
  const queue = [...numbers];
  const started = performance.now();
  const total = numbers.length;
  const report = () => {
    const done = out.size;
    if (!done) return progress(`Reading ${total} scanned page${total > 1 ? "s" : ""}… the first time takes longer while the text reader downloads.`);
    // Pages run `count` at a time: time per round of pages, times the rounds, less the time already spent.
    const elapsed = performance.now() - started;
    const left = Math.round(((elapsed / Math.ceil(done / count)) * Math.ceil(total / count) - elapsed) / 60000);
    const eta = left >= 1 ? `about ${left} min left` : "almost done";
    progress(done < total ? `Read ${done} of ${total} scanned pages – ${eta}…` : "Finding the course details…");
  };
  async function loop(worker: Worker) {
    for (let n = queue.shift(); n !== undefined; n = queue.shift()) {
      const page = await doc.getPage(n);
      const vp = page.getViewport({ scale: OCR_SCALE });
      const canvas = document.createElement("canvas");
      canvas.width = Math.ceil(vp.width);
      canvas.height = Math.ceil(vp.height);
      const g = canvas.getContext("2d", { willReadFrequently: true })!;
      // "print" draws without animation frames, which stop while the tab is in the background.
      await page.render({ canvasContext: g, viewport: vp, intent: "print" }).promise;
      const img = g.getImageData(0, 0, canvas.width, canvas.height);
      canvas.width = canvas.height = 0;
      out.set(n, await read(worker, img.data, img.width, img.height));
      report();
    }
  }
  try {
    report();
    await Promise.all(workers.map(loop));
  } finally {
    workers.forEach((w) => w.terminate());
  }
  return out;
}

/** Read a syllabus PDF: pdf.js pulls out the text with positions, Python finds the course details. */
export async function readSyllabus(file: File, progress: (msg: string) => void = () => {}): Promise<Syllabus> {
  if (!/\.pdf$/i.test(file.name)) throw new Error(`${file.name}: please upload the syllabus as a PDF.`);
  if (file.size > MAX_PDF) throw new Error(`${file.name} is larger than 40 MB.`);
  const pdfjs = await import("pdfjs-dist");
  const { default: workerSrc } = await import("pdfjs-dist/build/pdf.worker.min.mjs?url");
  pdfjs.GlobalWorkerOptions.workerSrc = workerSrc;
  let doc;
  try {
    doc = await pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()) }).promise;
  } catch {
    throw new Error(`${file.name} could not be opened as a PDF.`);
  }
  try {
    const pages: Item[][] = [];
    for (let p = 1; p <= doc.numPages; p++) {
      const content = await (await doc.getPage(p)).getTextContent();
      pages.push(
        content.items.flatMap((i) =>
          "str" in i && i.str.trim()
            ? [[i.str, +i.transform[4].toFixed(1), +i.transform[5].toFixed(1), +i.width.toFixed(1), +(i.height || 0).toFixed(1)] as Item]
            : [],
        ),
      );
    }
    // Pages that have no (or hardly any) text are pictures: read them with OCR.
    const images = pages.flatMap((items, i) => (items.length < MIN_TEXT_ITEMS ? [i + 1] : []));
    if (images.length) {
      if (images.length > MAX_OCR_PAGES)
        throw new Error(
          `${file.name} has ${images.length} pages that are pictures. Reading that many would take too long – upload only the pages of your course.`,
        );
      const read = await ocrPages(doc, images, progress);
      read.forEach((items, n) => (pages[n - 1] = items));
    }
    if (!pages.some((p) => p.length)) throw new Error(`No text could be read from ${file.name}. Fill in the details below by hand.`);
    progress("Finding the course details…");
    const result = await send<Syllabus>({ kind: "syllabus", pages: JSON.stringify(pages) });
    if (!result.courses.length) throw new Error(`No course was found in ${file.name}. Fill in the details below by hand.`);
    if (images.length)
      result.courses.forEach((c) =>
        c.notes.unshift("Read from a scanned picture – check every value, text recognition can make mistakes."),
      );
    return result;
  } finally {
    await doc.destroy();
  }
}

export const analyze = (file: File, sheet = "") => run<Analysis>("analyze", file, sheet);

export const compute = (file: File, sheet: string, s: Settings) => run<ComputeResult>("compute", file, sheet, s);

async function runTheory<T>(kind: string, files: TheoryFile[], settings?: Settings): Promise<T> {
  files.forEach((f) => check(f.file));
  const buffers = await Promise.all(files.map((f) => f.file.arrayBuffer()));
  const meta = files.map((f) => ({ name: f.file.name, sheet: f.sheet, component: f.component }));
  return send<T>(
    { kind, buffers, files: JSON.stringify(meta), settings: settings ? JSON.stringify(settings) : "{}" },
    buffers,
  );
}

export const analyzeTheory = (files: TheoryFile[]) => runTheory<TheoryAnalysis>("analyze", files);

export const computeTheory = (files: TheoryFile[], s: Settings) => runTheory<ComputeResult>("compute", files, s);

export async function exportTheory(files: TheoryFile[], s: Settings) {
  const bytes = await runTheory<Uint8Array>("export", files, s);
  const stem = (s.subject_code || "Theory").replace(/[^\w\-. ]/g, "_");
  download(bytes, `${stem}_CO_attainment.xlsx`);
}

export async function exportXlsx(file: File, sheet: string, s: Settings) {
  const bytes = await run<Uint8Array>("export", file, sheet, s);
  const stem = file.name.replace(/\.[^.]+$/, "").replace(/[^\w\-. ]/g, "_");
  download(bytes, `${stem}_CO_attainment.xlsx`);
}

function download(bytes: Uint8Array, name: string) {
  const blob = new Blob([bytes], {
    type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
}
