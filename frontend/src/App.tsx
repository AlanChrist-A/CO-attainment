import { useEffect, useMemo, useState, type KeyboardEvent } from "react";
import {
  analyze,
  analyzeTheory,
  compute,
  computeTheory,
  exportTheory,
  exportXlsx,
  FROM_FILE,
  readSyllabus,
  THEORY_COMPONENTS,
  type Analysis,
  type ComputeResult,
  type CourseType,
  type Settings,
  type Syllabus,
  type SyllabusCourse,
  type TheoryAnalysis,
  type TheoryFile,
} from "./api";

const COMPONENT_LABEL: Record<string, string> = { A1: "Assignment 1", A2: "Assignment 2" };

const COURSE_TYPES: { value: CourseType; label: string; ready: boolean }[] = [
  { value: "theory", label: "Theory", ready: true },
  { value: "tcp", label: "Theory cum practical (TCP)", ready: true },
  { value: "practical", label: "Practical – coming soon", ready: false },
  { value: "audit", label: "Audit – coming soon", ready: false },
];

const fmt = (v: number | null | undefined, dp: number) =>
  v === null || v === undefined ? "–" : v.toFixed(dp);

const highestCo = (a: Analysis) => Math.max(0, ...a.detected_cos, ...a.terminal.map((q) => q.co ?? 0));

function defaultSettings(a: Analysis, prev?: Settings, course: CourseType = "tcp"): Settings {
  const num = Math.max(prev?.num_cos ?? 6, highestCo(a));
  const untagged: Record<string, number[]> = {};
  // TCP: assignments default to every CO. Theory: staff pick a CO for every question.
  for (const q of a.questions)
    if (q.co === null)
      untagged[q.letter] =
        course === "tcp" && /^(A\d|ASSIGN|SL)/i.test(q.component)
          ? Array.from({ length: num }, (_, i) => i + 1)
          : [];
  // The marks sheet is the department's own calculation: its EP / ELA table wins over the syllabus.
  const keep = (list: (number | null)[] | undefined, sheet: Record<string, number>) =>
    Array.from({ length: num }, (_, i) => sheet[String(i + 1)] ?? list?.[i] ?? null);
  return {
    subject_code: prev?.subject_code ?? "",
    subject_name: prev?.subject_name ?? "",
    academic_year: prev?.academic_year ?? currentAcademicYear(),
    semester: prev?.semester ?? "",
    faculty: prev?.faculty ?? "",
    num_cos: num,
    // Staff inputs: prefilled from the sheet's yellow table, otherwise left blank to be typed.
    ep_by_co: keep(prev?.ep_by_co, a.sheet_ep),
    ela: keep(prev?.ela, a.sheet_ela),
    internal_weight: a.sheet_weight ?? prev?.internal_weight ?? 40,
    operator: prev?.operator ?? ">=",
    terminal_operator: prev?.terminal_operator ?? ">",
    decimals: prev?.decimals ?? 1,
    absent_policy: prev?.absent_policy ?? "zero",
    terminal_absent_policy: prev?.terminal_absent_policy ?? "exclude",
    ela_compare: prev?.ela_compare ?? "rounded",
    action_plans: prev?.action_plans ?? {}, // remarks survive uploading the marks again
    untagged_mapping: untagged,
    co_override: {},
    excluded_columns: [],
  };
}

// The academic year starts in June: Dec 2026 → "2026-27", Mar 2027 → "2026-27".
function currentAcademicYear(d = new Date()): string {
  const start = d.getMonth() >= 5 ? d.getFullYear() : d.getFullYear() - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, "0")}`;
}

const effectiveCo = (s: Settings, letter: string, co: number | null) => s.co_override[letter] ?? co;

/** Fill the subject settings from the chosen syllabus course. Everything stays editable.
 *  Values the marks sheet states itself (EP / ELA table, CA weight) win: the sheet is the department's calculation. */
function withSyllabus(s: Settings, c: SyllabusCourse, a: Analysis | null): Settings {
  const num = Math.min(12, Math.max(a ? highestCo(a) : 0, ...c.cos.map((d) => d.co), 1));
  const pick = (key: "ep" | "ela", list: (number | null)[]) =>
    Array.from({ length: num }, (_, i) => {
      const sheet = a?.[key === "ep" ? "sheet_ep" : "sheet_ela"][String(i + 1)];
      const d = c.cos.find((x) => x.co === i + 1);
      return sheet ?? (d ? d[key] : list[i] ?? null);
    });
  // No guess from the course type: a book listing states the split, otherwise the 40 / 60 default stays.
  const weight = a?.sheet_weight ?? c.ca_weight;
  return {
    ...s,
    subject_code: c.code || s.subject_code,
    subject_name: c.name || s.subject_name,
    semester: c.semester || s.semester,
    faculty: s.faculty || c.designers[0] || "",
    num_cos: c.cos.length ? num : s.num_cos,
    ep_by_co: c.cos.length ? pick("ep", s.ep_by_co) : s.ep_by_co,
    ela: c.cos.length ? pick("ela", s.ela) : s.ela,
    internal_weight: weight ?? s.internal_weight,
    untagged_mapping: Object.fromEntries(
      Object.entries(s.untagged_mapping).map(([k, v]) => [k, v.filter((x) => x <= num)]),
    ),
  };
}

// Syllabus, course type and settings (with remarks) are kept in this browser, so a reload loses nothing typed.
// Marks are never stored: they are uploaded again.
const DRAFT_KEY = "co-attainment-draft";
type Draft = {
  course: CourseType | "";
  syllabus: { file: string; data: Syllabus } | null;
  pick: SyllabusCourse | null;
  settings: Settings | null;
};
const saved: Draft | null = (() => {
  try {
    return JSON.parse(localStorage.getItem(DRAFT_KEY) ?? "null");
  } catch {
    return null;
  }
})();

export default function App() {
  const [course, setCourse] = useState<CourseType | "">(saved?.course ?? "");
  const [file, setFile] = useState<File | null>(null);
  const [theoryFiles, setTheoryFiles] = useState<TheoryFile[]>([]);
  const [continued, setContinued] = useState(false); // staff accepted the student mismatch
  const [analysis, setAnalysis] = useState<Analysis | TheoryAnalysis | null>(null);
  const [settings, setSettings] = useState<Settings | null>(saved?.settings ?? null);
  const [result, setResult] = useState<ComputeResult | null>(null);
  const [stale, setStale] = useState(false);
  const [busy, setBusy] = useState<"" | "analyze" | "compute" | "export" | "syllabus">("");
  const [syllabus, setSyllabus] = useState<{ file: string; data: Syllabus } | null>(saved?.syllabus ?? null);
  const [pick, setPick] = useState<SyllabusCourse | null>(saved?.pick ?? null); // the course chosen from the syllabus
  const [restored] = useState(!!saved?.course || !!saved?.syllabus);

  useEffect(() => {
    try {
      localStorage.setItem(DRAFT_KEY, JSON.stringify({ course, syllabus, pick, settings } satisfies Draft));
    } catch {
      // storage full or blocked: the page still works, it just won't remember
    }
  }, [course, syllabus, pick, settings]);

  function startOver() {
    localStorage.removeItem(DRAFT_KEY);
    window.location.reload();
  }
  const [syllabusMsg, setSyllabusMsg] = useState("");
  const [error, setError] = useState("");

  async function run<T>(kind: typeof busy, fn: () => Promise<T>): Promise<T | undefined> {
    setBusy(kind);
    setError("");
    try {
      return await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy("");
    }
  }

  async function onSyllabus(f: File | null) {
    if (!f) return;
    const data = await run("syllabus", () => readSyllabus(f, setSyllabusMsg));
    if (!data) return;
    setSyllabus({ file: f.name, data });
    // One course: use it. Several (the department book): preselect one whose code is in the file name.
    const byName = data.courses.find((c) => f.name.toUpperCase().includes(c.code));
    if (data.courses.length === 1 || byName) chooseSyllabusCourse(byName ?? data.courses[0]);
    else setPick(null);
  }

  function chooseSyllabusCourse(c: SyllabusCourse | null) {
    setPick(c);
    if (!c) return;
    // The syllabus decides the course type; staff can still change it in the list.
    if ((c.course_type === "theory" || c.course_type === "tcp") && c.course_type !== course) {
      chooseCourse(c.course_type);
      return; // marks are uploaded after this, and take the syllabus values then
    }
    setSettings((s) => (s ? withSyllabus(s, c, analysis) : s));
    if (result) setStale(true);
  }

  function chooseCourse(c: CourseType) {
    setCourse(c);
    setFile(null);
    setTheoryFiles([]);
    setAnalysis(null);
    setSettings(null);
    setResult(null);
    setError("");
  }

  async function onFile(f: File | null, sheet = "") {
    if (!f) return;
    setFile(f);
    setResult(null);
    const a = await run("analyze", () => analyze(f, sheet));
    if (a) {
      setAnalysis(a);
      setSettings((prev) => fill(defaultSettings(a, prev ?? undefined, "tcp"), a, !prev));
    } else {
      setAnalysis(null);
    }
  }

  // Theory: any change to the file list re-reads every file and re-matches students.
  async function onTheoryFiles(list: TheoryFile[]) {
    setTheoryFiles(list);
    setResult(null);
    setContinued(false);
    if (!list.length) {
      setAnalysis(null);
      return;
    }
    const a = await run("analyze", () => analyzeTheory(list));
    if (a) {
      setAnalysis(a);
      // Fill in what was guessed from each file name, so staff see and can change it.
      setTheoryFiles(list.map((f, i) => ({ ...f, component: f.component || a.files[i]?.component || "", sheet: f.sheet || a.files[i]?.sheet || "" })));
      setSettings((prev) => fill(defaultSettings(a, prev ?? undefined, "theory"), a, !prev));
    } else {
      setAnalysis(null);
    }
  }

  // First settings for this course: take what the syllabus gives.
  function fill(s: Settings, a: Analysis, first: boolean) {
    return pick && first ? withSyllabus(s, pick, a) : s;
  }

  function update(patch: Partial<Settings>) {
    if (!settings) return;
    const next = { ...settings, ...patch };
    if (patch.num_cos !== undefined) {
      const n = patch.num_cos;
      next.ela = Array.from({ length: n }, (_, i) => settings.ela[i] ?? null);
      next.ep_by_co = Array.from({ length: n }, (_, i) => settings.ep_by_co[i] ?? null);
      next.untagged_mapping = Object.fromEntries(
        Object.entries(settings.untagged_mapping).map(([k, v]) => [k, v.filter((c) => c <= n)]),
      );
    }
    setSettings(next);
    if (result) setStale(true);
  }

  // Action plans only change the report text, so results stay valid.
  function setPlan(co: number, text: string) {
    setSettings((s) => (s ? { ...s, action_plans: { ...s.action_plans, [co]: text } } : s));
  }

  async function onCompute() {
    if (!analysis || !settings) return;
    const r = await run("compute", () =>
      course === "theory" ? computeTheory(theoryFiles, settings) : compute(file!, analysis.sheet, settings),
    );
    if (r) {
      setResult(r);
      setStale(false);
    }
  }

  async function onExport() {
    if (!analysis || !settings) return;
    await run("export", () =>
      course === "theory" ? exportTheory(theoryFiles, settings) : exportXlsx(file!, analysis.sheet, settings),
    );
  }

  const errors = analysis?.issues.filter((i) => i.level === "error").length ?? 0;
  const validTarget = (v: number | null) => v !== null && v >= 0 && v <= 100;
  const targetsReady = !!settings && settings.ep_by_co.every(validTarget) && settings.ela.every(validTarget);
  const mismatch = course === "theory" && analysis && "mismatch" in analysis ? analysis.mismatch : [];
  const waitingMismatch = mismatch.length > 0 && !continued;
  // Theory: every question needs a CO. Terminal: all columns get a CO, or a single total counts for every CO.
  const unpicked = (() => {
    if (course !== "theory" || !analysis || !settings) return 0;
    const off = new Set(settings.excluded_columns);
    const ca = analysis.questions.filter((q) => !off.has(q.letter) && effectiveCo(settings, q.letter, q.co) === null);
    const te = analysis.terminal.filter((q) => !off.has(q.letter));
    const teMissing = te.filter((q) => effectiveCo(settings, q.letter, q.co) === null);
    const singleTotal = te.length === 1 && teMissing.length === 1;
    return ca.length + (singleTotal ? 0 : teMissing.length);
  })();
  const blocker = errors
    ? `Fix the ${errors} error(s) in the sheet and upload again.`
    : waitingMismatch
      ? "Some students are not in every file – review the list above and press Continue."
      : unpicked
        ? `Pick a CO for every question (${unpicked} left).`
        : !targetsReady
          ? "Enter EP and ELA (0 to 100) for every CO."
          : "";

  return (
    <div className="page">
      <header className="top">
        <div>
          <h1>CO Attainment</h1>
        </div>
      </header>

      <section className="card">
        <h2>
          <span className="step">1</span> Syllabus, course type and marks
        </h2>
        <SyllabusPick
          syllabus={syllabus}
          pick={pick}
          course={course}
          busy={busy}
          message={syllabusMsg}
          onFile={onSyllabus}
          onPick={chooseSyllabusCourse}
        />
        <div className="row">
          <label className="field inline">
            <span>Course type</span>
            <select value={course} onChange={(e) => chooseCourse(e.target.value as CourseType)}>
              <option value="" disabled>
                Choose…
              </option>
              {COURSE_TYPES.map((c) => (
                <option key={c.value} value={c.value} disabled={!c.ready}>
                  {c.label}
                </option>
              ))}
            </select>
          </label>
        </div>
        {course === "theory" && (
          <TheoryUpload files={theoryFiles} analysis={analysis as TheoryAnalysis | null} busy={busy} onChange={onTheoryFiles} />
        )}
        {course === "tcp" && (
        <label className={`drop ${busy === "analyze" ? "is-busy" : ""}`}>
          <input
            type="file"
            accept=".xlsx,.xlsm"
            onChange={(e) => onFile(e.target.files?.[0] ?? null)}
          />
          <span>
            {file ? <strong>{file.name}</strong> : "Choose the department marks sheet (.xlsx)"}
          </span>
          {busy === "analyze" && <span className="muted small">Reading the file… the first one can take a few seconds.</span>}
        </label>
        )}
        {course === "tcp" && analysis && analysis.sheet_names.length > 1 && (
          <div className="row">
            <label className="field inline">
              <span>Sheet</span>
              <select value={analysis.sheet} onChange={(e) => onFile(file, e.target.value)}>
                {analysis.sheet_names.map((s) => (
                  <option key={s}>{s}</option>
                ))}
              </select>
            </label>
          </div>
        )}
      </section>

      {restored && !analysis && (
        <div className="alert info">
          Your syllabus, settings and remarks from last time are kept – upload the marks again to continue.{" "}
          <button className="link" onClick={startOver}>
            Start over
          </button>
        </div>
      )}
      {error && <div className="alert error">{error}</div>}

      {analysis && settings && (
        <>
          {mismatch.length > 0 && (
            <MismatchCard mismatch={mismatch} continued={continued} onContinue={() => setContinued(true)} />
          )}
          <SheetCheck analysis={analysis} settings={settings} update={update} theory={course === "theory"} />
          <SettingsCard
            settings={settings}
            update={update}
            designers={pick?.designers ?? []}
            fromSyllabus={!!pick}
            sheetNote={analysis ? sheetNote(analysis, pick) : ""}
          />
          {pick && Object.keys(pick.pattern).length > 0 && (
            <SplitCheck analysis={analysis} settings={settings} course={pick} theory={course === "theory"} />
          )}

          <div className="actions">
            <button
              className="primary"
              onClick={onCompute}
              disabled={busy !== "" || blocker !== ""}
              title={blocker}
            >
              {busy === "compute" ? "Calculating…" : "Calculate"}
            </button>
            {blocker && <span className="muted small">{blocker}</span>}
          </div>
        </>
      )}

      {result && settings && (
        <Results
          result={result}
          settings={settings}
          stale={stale}
          busy={busy}
          onExport={onExport}
        />
      )}

      {result && settings && <Charts result={result} settings={settings} stale={stale} />}

      {result && settings && (
        <Report result={result} settings={settings} stale={stale} busy={busy} setPlan={setPlan} onExport={onExport} />
      )}
    </div>
  );
}

const TYPE_LABEL: Record<string, string> = {
  theory: "Theory",
  tcp: "Theory cum practical",
  practical: "Practical",
  audit: "Audit",
};

function SyllabusPick({
  syllabus,
  pick,
  course,
  busy,
  message,
  onFile,
  onPick,
}: {
  syllabus: { file: string; data: Syllabus } | null;
  pick: SyllabusCourse | null;
  course: CourseType | "";
  busy: string;
  message: string;
  onFile: (f: File | null) => void;
  onPick: (c: SyllabusCourse | null) => void;
}) {
  const [query, setQuery] = useState("");
  const courses = syllabus?.data.courses ?? [];
  const q = query.trim().toLowerCase();
  const shown = courses.filter((c) => !q || `${c.code} ${c.name}`.toLowerCase().includes(q));
  const unsupported = pick && pick.course_type && pick.course_type !== "theory" && pick.course_type !== "tcp";
  const otherType = pick && pick.course_type && !unsupported && pick.course_type !== course;
  return (
    <>
      <label className={`drop ${busy === "syllabus" ? "is-busy" : ""}`}>
        <input
          type="file"
          accept=".pdf,application/pdf"
          onChange={(e) => {
            onFile(e.target.files?.[0] ?? null);
            e.target.value = "";
          }}
        />
        <span>{syllabus ? <strong>{syllabus.file}</strong> : "Upload the course syllabus (PDF) – optional"}</span>
        <span className="muted small">
          {busy === "syllabus"
            ? message || "Reading the syllabus…"
            : "Text or scanned picture. Fills in the subject code, name, semester, faculty, COs with EP and ELA, and the CA / terminal split. You can change any of them."}
        </span>
      </label>
      {courses.length > 1 && (
        <div className="row">
          <label className="field inline">
            <span>Course ({courses.length} in this PDF)</span>
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search code or name"
              aria-label="Search courses in the syllabus"
            />
          </label>
          <select
            value={pick?.code ?? ""}
            className={pick ? "" : "empty"}
            onChange={(e) => onPick(courses.find((c) => c.code === e.target.value) ?? null)}
            aria-label="Course from the syllabus"
          >
            <option value="">Choose your course…</option>
            {shown.map((c) => (
              <option key={`${c.code}-${c.page}`} value={c.code}>
                {c.code} – {c.name}
              </option>
            ))}
          </select>
        </div>
      )}
      {pick && (
        <div className="syllabus-facts">
          <p className="facts">
            <strong>
              {pick.code} {pick.name}
            </strong>
            {pick.course_type && <> · {TYPE_LABEL[pick.course_type]}</>}
            {pick.category && <> · {pick.category}</>}
            {pick.ltpc[0] !== null && <> · L T P {pick.ltpc.slice(0, 3).join(" ")}, {pick.ltpc[3]} credits</>}
            {pick.semester && <> · {pick.semester} semester</>}
            {" "}· {pick.cos.length} COs{pick.designers.length > 0 && <> · {pick.designers.length} course designer(s)</>}
          </p>
          {unsupported && (
            <div className="alert warn">
              This syllabus is for a {TYPE_LABEL[pick.course_type]} course, which is not supported yet. Choose the course
              type below.
            </div>
          )}
          {otherType && course && (
            <div className="alert warn">
              The syllabus says this is a {TYPE_LABEL[pick.course_type]} course, but the course type below is set to{" "}
              {TYPE_LABEL[course]}.
            </div>
          )}
          {pick.notes.length > 0 && (
            <ul className="issues">
              {pick.notes.map((n, i) => (
                <li key={i} className="warning">
                  <span className="tag">check</span>
                  {n}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </>
  );
}

function TheoryUpload({
  files,
  analysis,
  busy,
  onChange,
}: {
  files: TheoryFile[];
  analysis: TheoryAnalysis | null;
  busy: string;
  onChange: (list: TheoryFile[]) => void;
}) {
  function add(list: FileList | null) {
    if (!list?.length) return;
    onChange([...files, ...[...list].map((file) => ({ file, sheet: "", component: "" }))]);
  }
  function patch(i: number, p: Partial<TheoryFile>) {
    onChange(files.map((f, j) => (j === i ? { ...f, ...p } : f)));
  }
  return (
    <>
      <label className={`drop ${busy === "analyze" ? "is-busy" : ""}`}>
        <input
          type="file"
          accept=".xlsx,.xlsm"
          multiple
          onChange={(e) => {
            add(e.target.files);
            e.target.value = "";
          }}
        />
        <span>Add CAT1, CAT2, Assignment 1, Assignment 2 and Terminal files – or one combined workbook</span>
        <span className="muted small">
          {busy === "analyze"
            ? "Reading the files… the first one can take a few seconds."
            : "You can upload what you have so far. Without terminal marks only CA is shown."}
        </span>
      </label>
      {files.length > 0 && (
        <div className="table-wrap">
          <table className="grid compact">
            <thead>
              <tr>
                <th>File</th>
                <th>Holds</th>
                <th>Sheet</th>
                <th>Students</th>
                <th>Questions</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {files.map((f, i) => {
                const info = analysis?.files[i];
                return (
                  <tr key={`${f.file.name}-${i}`}>
                    <td>{f.file.name}</td>
                    <td>
                      <select
                        value={f.component}
                        className={f.component ? "" : "empty"}
                        onChange={(e) => patch(i, { component: e.target.value })}
                        aria-label={`What ${f.file.name} holds`}
                      >
                        <option value="">Choose…</option>
                        {THEORY_COMPONENTS.map((c) => (
                          <option key={c} value={c}>
                            {COMPONENT_LABEL[c] ?? c}
                          </option>
                        ))}
                        <option value={FROM_FILE}>Several (labelled in the file)</option>
                      </select>
                    </td>
                    <td>
                      {info && info.sheet_names.length > 1 ? (
                        <select value={f.sheet || info.sheet} onChange={(e) => patch(i, { sheet: e.target.value })}>
                          {info.sheet_names.map((s) => (
                            <option key={s}>{s}</option>
                          ))}
                        </select>
                      ) : (
                        info?.sheet ?? "–"
                      )}
                    </td>
                    <td className="num">{info?.students ?? "–"}</td>
                    <td className="num">{info?.questions ?? "–"}</td>
                    <td>
                      <button className="link" onClick={() => onChange(files.filter((_, j) => j !== i))}>
                        remove
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

function MismatchCard({
  mismatch,
  continued,
  onContinue,
}: {
  mismatch: TheoryAnalysis["mismatch"];
  continued: boolean;
  onContinue: () => void;
}) {
  return (
    <section className="card">
      <div className="alert warn">
        <strong>{mismatch.length} student(s) are not in every uploaded file.</strong> If you continue, they are
        removed from the class (N) and not counted.
      </div>
      <div className="table-wrap">
        <table className="grid compact">
          <thead>
            <tr>
              <th>Reg. No</th>
              <th>Name</th>
              <th>Missing from</th>
            </tr>
          </thead>
          <tbody>
            {mismatch.map((m) => (
              <tr key={m.reg}>
                <td>
                  <code>{m.reg}</code>
                </td>
                <td>{m.name}</td>
                <td>{m.missing_from.join(", ")}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="actions">
        {continued ? (
          <span className="muted small">Continuing without these students.</span>
        ) : (
          <button className="primary" onClick={onContinue}>
            Continue without them
          </button>
        )}
      </div>
    </section>
  );
}

function SheetCheck({
  analysis,
  settings,
  update,
  theory,
}: {
  analysis: Analysis | TheoryAnalysis;
  settings: Settings;
  update: (p: Partial<Settings>) => void;
  theory: boolean;
}) {
  const a = analysis;
  const excluded = new Set(settings.excluded_columns);
  const coList = Array.from({ length: settings.num_cos }, (_, i) => i + 1);

  function toggleColumn(letter: string) {
    const next = new Set(excluded);
    if (next.has(letter)) next.delete(letter);
    else next.add(letter);
    update({ excluded_columns: [...next] });
  }

  function toggleMap(letter: string, co: number) {
    const cur = settings.untagged_mapping[letter] ?? [];
    const next = cur.includes(co) ? cur.filter((c) => c !== co) : [...cur, co].sort((x, y) => x - y);
    update({ untagged_mapping: { ...settings.untagged_mapping, [letter]: next } });
  }

  function pickCo(letter: string, value: string) {
    const next = { ...settings.co_override };
    if (value === "") delete next[letter];
    else next[letter] = Number(value);
    update({ co_override: next });
  }

  const sources = new Map(("sources" in a ? a.sources : []).map((s) => [s.letter, s]));
  const rows = theory ? [...a.questions, ...a.terminal] : a.questions;

  function setAll(letter: string, on: boolean) {
    update({ untagged_mapping: { ...settings.untagged_mapping, [letter]: on ? coList : [] } });
  }

  const comps = useMemo(() => {
    const m = new Map<string, number>();
    for (const q of a.questions) m.set(q.component, (m.get(q.component) ?? 0) + 1);
    return [...m.entries()];
  }, [a.questions]);

  return (
    <section className="card">
      <h2>
        <span className="step">2</span> Check what was read
      </h2>
      <p className="facts">
        {theory ? "Merged" : "Sheet"} <strong>{a.sheet}</strong> · <strong>{a.student_count}</strong> students ·{" "}
        <strong>{a.questions.length}</strong> question columns (
        {comps.map(([c, n]) => `${c}: ${n}`).join(", ")}){!theory && (
          <>
            {" "}· header rows {a.header_rows.component ?? "–"} / {a.header_rows.co ?? "–"} / {a.header_rows.max}
          </>
        )}{" "}
        · terminal:{" "}
        <strong>
          {a.terminal.length === 0
            ? "not found"
            : a.terminal.some((q) => q.co !== null)
              ? `split by CO (${a.terminal.length} columns)`
              : `one total in column ${a.terminal[0].letter} (out of ${a.terminal[0].max})`}
        </strong>
      </p>

      {a.issues.length > 0 && (
        <ul className="issues">
          {a.issues.map((i, k) => (
            <li key={k} className={i.level}>
              <span className="tag">{i.level}</span>
              {i.cell && <code>{i.cell}</code>} {i.message}
            </li>
          ))}
        </ul>
      )}
      {a.ignored.length > 0 && (
        <p className="muted small">
          Not read as marks:{" "}
          {a.ignored.map((g) => `${g.label} (from column ${g.from}) – ${g.reason}`).join("; ")}
        </p>
      )}

      <div className="table-wrap">
        <table className="grid compact">
          <thead>
            <tr>
              <th>Use</th>
              <th>Column</th>
              {theory && <th>From</th>}
              <th>Component</th>
              <th>CO</th>
              <th>Max</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((q) => {
              const off = excluded.has(q.letter);
              const mapped = settings.untagged_mapping[q.letter] ?? [];
              return (
                <tr key={q.letter} className={off ? "off" : ""}>
                  <td>
                    <input
                      type="checkbox"
                      checked={!off}
                      onChange={() => toggleColumn(q.letter)}
                      aria-label={`Use column ${q.letter}`}
                    />
                  </td>
                  <td>
                    <code>{q.letter}</code>
                  </td>
                  {theory && (
                    <td className="muted small">
                      {sources.get(q.letter) ? `${sources.get(q.letter)!.file} · ${sources.get(q.letter)!.column}` : ""}
                    </td>
                  )}
                  <td>{q.component}</td>
                  <td>
                    {theory ? (
                      <select
                        value={effectiveCo(settings, q.letter, q.co) ?? ""}
                        className={effectiveCo(settings, q.letter, q.co) === null && !off ? "empty" : ""}
                        disabled={off}
                        onChange={(e) => pickCo(q.letter, e.target.value)}
                        aria-label={`CO for column ${q.letter}`}
                      >
                        <option value="">{q.co === null ? "Pick CO" : `CO${q.co} (from file)`}</option>
                        {coList.map((c) => (
                          <option key={c} value={c}>
                            CO{c}
                          </option>
                        ))}
                      </select>
                    ) : q.co !== null ? (
                      `CO${q.co}`
                    ) : (
                      <div className="chips">
                        <span className="muted small">Add to:</span>
                        {coList.map((c) => (
                          <button
                            key={c}
                            className={`chip ${mapped.includes(c) ? "on" : ""}`}
                            onClick={() => toggleMap(q.letter, c)}
                            disabled={off}
                          >
                            CO{c}
                          </button>
                        ))}
                        <button
                          className="link"
                          disabled={off}
                          onClick={() => setAll(q.letter, mapped.length !== coList.length)}
                        >
                          {mapped.length === coList.length ? "none" : "all"}
                        </button>
                      </div>
                    )}
                  </td>
                  <td>{q.max ?? <span className="bad">missing</span>}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="muted small">
        {theory
          ? "The CO written in the file is used unless you pick another one. Terminal: give every column a CO, or upload a single total that counts for every CO."
          : "Columns without a CO tag (like an assignment) are added in full to each CO you pick."}
      </p>
    </section>
  );
}


/** Component name in the marks (CAT 1, Assignment1, TERMINAL …) in the syllabus's terms. */
function splitKey(component: string): string {
  const t = component.toUpperCase();
  if (/TERMINAL|END\s*SEM/.test(t)) return "Terminal";
  const cat = t.match(/(?:CAT|TEST)\s*-?\s*([12])/);
  if (cat) return `CAT${cat[1]}`;
  const asg = t.match(/^(?:A|ASSIGN\w*)\s*-?\s*([12])$/);
  return asg ? `A${asg[1]}` : t;
}

/**
 * The syllabus's Assessment Pattern gives each CO a % of every component (out of 100).
 * Converted to the paper's actual total (e.g. CAT out of 60) and compared with the
 * question marks tagged to each CO. Only a warning – staff decide.
 */
function SplitCheck({
  analysis: a,
  settings: s,
  course,
  theory,
}: {
  analysis: Analysis | TheoryAnalysis;
  settings: Settings;
  course: SyllabusCourse;
  theory: boolean;
}) {
  const off = new Set(s.excluded_columns);
  const rows = [...a.questions, ...a.terminal].filter((q) => !off.has(q.letter));
  const comps = THEORY_COMPONENTS.filter((c) => course.pattern[c]).flatMap((comp) => {
    const qs = rows.filter((q) => splitKey(q.component) === comp);
    const tagged = qs.filter((q) => effectiveCo(s, q.letter, q.co) !== null);
    if (!qs.length) return [];
    const total = qs.reduce((t, q) => t + (q.max ?? 0), 0);
    const got: Record<number, number> = {};
    for (const q of tagged) {
      const co = effectiveCo(s, q.letter, q.co)!;
      got[co] = (got[co] ?? 0) + (q.max ?? 0);
    }
    return [{ comp, total, got, partial: tagged.length < qs.length, none: tagged.length === 0 }];
  });
  const cos = Array.from({ length: s.num_cos }, (_, i) => i + 1);
  const r1 = (v: number) => Math.round(v * 10) / 10;
  const differs = comps.some(
    (c) => !c.none && cos.some((co) => Math.abs(((course.pattern[c.comp][co] ?? 0) * c.total) / 100 - (c.got[co] ?? 0)) > 1),
  );
  const skipped = THEORY_COMPONENTS.filter((c) => course.pattern[c] && !comps.some((x) => x.comp === c));
  return (
    <section className="card">
      <h2>Mark split check (syllabus vs uploaded marks)</h2>
      <p className="muted small">
        The syllabus gives each CO a share of every test out of 100. It is converted to the paper&apos;s real total (the
        sum of its question max marks) and compared with the marks you tagged to each CO.
      </p>
      {comps.length === 0 ? (
        <p className="muted small">None of the syllabus components ({Object.keys(course.pattern).join(", ")}) are in the uploaded marks.</p>
      ) : (
        <>
          {differs ? (
            <div className="alert warn">Some COs differ from the syllabus by more than 1 mark (in red). Check the question COs above.</div>
          ) : (
            <div className="alert ok">The marks per CO match the syllabus (within 1 mark).</div>
          )}
          <div className="table-wrap">
            <table className="grid compact split">
              <thead>
                <tr>
                  <th>CO</th>
                  {comps.map((c) => (
                    <th key={c.comp}>
                      {COMPONENT_LABEL[c.comp] ?? c.comp}
                      <span className="muted small"> · out of {r1(c.total)}</span>
                    </th>
                  ))}
                </tr>
                <tr className="sub">
                  <th />
                  {comps.map((c) => (
                    <th key={c.comp} className="muted small">
                      syllabus → marks
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {cos.map((co) => (
                  <tr key={co}>
                    <td>
                      <strong>CO{co}</strong>
                    </td>
                    {comps.map((c) => {
                      const want = ((course.pattern[c.comp][co] ?? 0) * c.total) / 100;
                      const have = c.got[co] ?? 0;
                      const bad = !c.none && Math.abs(want - have) > 1;
                      return (
                        <td key={c.comp} className={`num ${bad ? "low" : ""}`}>
                          {c.none ? "–" : `${r1(want)} → ${r1(have)}`}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
      {(comps.some((c) => c.partial) || skipped.length > 0) && (
        <p className="muted small">
          {comps
            .filter((c) => c.none)
            .map((c) => `${COMPONENT_LABEL[c.comp] ?? c.comp}: no question has a CO${theory ? "" : " (e.g. one total, or added to every CO)"}, so it is not checked. `)
            .join("")}
          {comps
            .filter((c) => c.partial && !c.none)
            .map((c) => `${COMPONENT_LABEL[c.comp] ?? c.comp}: some questions have no CO yet. `)
            .join("")}
          {skipped.length > 0 && `Not in the uploaded marks: ${skipped.map((c) => COMPONENT_LABEL[c] ?? c).join(", ")}.`}
        </p>
      )}
    </section>
  );
}

// Left / right arrows move between EP and ELA boxes, continuing onto the next row.
function moveBetweenTargets(e: KeyboardEvent<HTMLInputElement>) {
  if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
  e.preventDefault();
  const inputs = [...(e.currentTarget.closest("table")?.querySelectorAll("input") ?? [])];
  const next = inputs[inputs.indexOf(e.currentTarget) + (e.key === "ArrowRight" ? 1 : -1)];
  next?.focus();
  next?.select();
}

const OTHER = "__other__";

/** The marks sheet's own EP / ELA table and CA weight are used when present; tell staff, and where the syllabus differs. */
function sheetNote(a: Analysis, c: SyllabusCourse | null): string {
  const has = [
    Object.keys(a.sheet_ep).length || Object.keys(a.sheet_ela).length ? "EP / ELA" : "",
    a.sheet_weight !== null ? `CA / terminal weights ${a.sheet_weight} / ${100 - a.sheet_weight}` : "",
  ].filter(Boolean);
  if (!has.length) return "";
  const out: string[] = [];
  for (const d of c?.cos ?? []) {
    const ep = a.sheet_ep[String(d.co)];
    const ela = a.sheet_ela[String(d.co)];
    if (ep !== undefined && d.ep !== null && ep !== d.ep) out.push(`CO${d.co} EP ${ep} (syllabus ${d.ep})`);
    if (ela !== undefined && d.ela !== null && ela !== d.ela) out.push(`CO${d.co} ELA ${ela} (syllabus ${d.ela})`);
  }
  const w = a.sheet_weight;
  if (w !== null && c?.ca_weight != null && w !== c.ca_weight)
    out.push(`weights ${w} / ${100 - w} (syllabus ${c.ca_weight} / ${100 - c.ca_weight})`);
  return (
    `The marks sheet has its own ${has.join(" and ")} – these are used.` +
    (out.length ? ` The syllabus says otherwise: ${out.join(" · ")}.` : "")
  );
}

function SettingsCard({
  settings: s,
  update,
  designers,
  fromSyllabus,
  sheetNote,
}: {
  settings: Settings;
  update: (p: Partial<Settings>) => void;
  designers: string[];
  fromSyllabus: boolean;
  sheetNote: string;
}) {
  const listed = designers.includes(s.faculty);
  const presets = [40, 50];
  const custom = !presets.includes(s.internal_weight);
  return (
    <section className="card">
      <h2>
        <span className="step">3</span> Subject settings
      </h2>
      {fromSyllabus && (
        <p className="muted small">Filled in from the syllabus – check every value and change anything that is wrong.</p>
      )}
      {sheetNote && <div className="alert info">{sheetNote}</div>}
      <div className="form">
        <label className="field">
          <span>Subject code</span>
          <input value={s.subject_code} onChange={(e) => update({ subject_code: e.target.value })} placeholder="22IT260" />
        </label>
        <label className="field wide">
          <span>Subject name</span>
          <input value={s.subject_name} onChange={(e) => update({ subject_name: e.target.value })} />
        </label>
        <label className="field">
          <span>Academic year</span>
          <input value={s.academic_year} onChange={(e) => update({ academic_year: e.target.value })} placeholder="2025-26" />
        </label>
        <label className="field">
          <span>Semester</span>
          <input value={s.semester} onChange={(e) => update({ semester: e.target.value })} />
        </label>
        <label className="field wide">
          <span>Course faculty</span>
          {designers.length > 0 ? (
            <span className="combo">
              <select
                value={listed ? s.faculty : OTHER}
                onChange={(e) => update({ faculty: e.target.value === OTHER ? "" : e.target.value })}
                aria-label="Course faculty"
              >
                {designers.map((d) => (
                  <option key={d} value={d}>
                    {d}
                  </option>
                ))}
                <option value={OTHER}>Other staff – type the name</option>
              </select>
              {!listed && (
                <input
                  value={s.faculty}
                  placeholder="Staff name"
                  onChange={(e) => update({ faculty: e.target.value })}
                  aria-label="Course faculty name"
                />
              )}
            </span>
          ) : (
            <input value={s.faculty} onChange={(e) => update({ faculty: e.target.value })} />
          )}
        </label>
        <label className="field">
          <span>Number of COs</span>
          <input
            type="number"
            min={1}
            max={12}
            value={s.num_cos}
            onChange={(e) => update({ num_cos: Math.min(12, Math.max(1, Number(e.target.value) || 1)) })}
          />
        </label>
        <label className="field">
          <span>Internal: meets EP when</span>
          <select value={s.operator} onChange={(e) => update({ operator: e.target.value as Settings["operator"] })}>
            <option value=">=">≥ EP</option>
            <option value=">">&gt; EP</option>
          </select>
        </label>
        <label className="field">
          <span>Terminal: meets EP when</span>
          <select
            value={s.terminal_operator}
            onChange={(e) => update({ terminal_operator: e.target.value as Settings["terminal_operator"] })}
          >
            <option value=">=">≥ EP</option>
            <option value=">">&gt; EP</option>
          </select>
        </label>
        <label className="field">
          <span>Compare total with ELA</span>
          <select
            value={s.ela_compare}
            onChange={(e) => update({ ela_compare: e.target.value as Settings["ela_compare"] })}
          >
            <option value="rounded">Rounded (81.91 → 82)</option>
            <option value="exact">Exact (81.91 &lt; 82)</option>
          </select>
        </label>
        <label className="field">
          <span>Decimal places</span>
          <select value={s.decimals} onChange={(e) => update({ decimals: Number(e.target.value) })}>
            <option value={0}>0</option>
            <option value={1}>1</option>
            <option value={2}>2</option>
          </select>
        </label>
        <div className="field">
          <span>Internal / terminal weight</span>
          <div className="seg">
            {presets.map((p) => (
              <button key={p} className={s.internal_weight === p ? "on" : ""} onClick={() => update({ internal_weight: p })}>
                {p} / {100 - p}
              </button>
            ))}
            <input
              type="number"
              min={1}
              max={100}
              className={custom ? "on" : ""}
              value={s.internal_weight}
              onChange={(e) => update({ internal_weight: Math.min(100, Math.max(1, Number(e.target.value) || 1)) })}
              aria-label="Custom internal weight"
            />
          </div>
        </div>
        <label className="field">
          <span>Blank / AB internal marks</span>
          <select
            value={s.absent_policy}
            onChange={(e) => update({ absent_policy: e.target.value as Settings["absent_policy"] })}
          >
            <option value="zero">Count as 0</option>
            <option value="exclude">Leave student out</option>
          </select>
        </label>
        <label className="field">
          <span>Blank / AB terminal mark</span>
          <select
            value={s.terminal_absent_policy}
            onChange={(e) => update({ terminal_absent_policy: e.target.value as Settings["terminal_absent_policy"] })}
          >
            <option value="exclude">Leave student out</option>
            <option value="zero">Count as 0</option>
          </select>
        </label>
      </div>

      <div className="ela">
        <span className="label">EP and ELA for each CO (the yellow boxes in the staff sheet)</span>
        <div className="table-wrap targets">
          <table className="grid compact">
            <thead>
              <tr>
                <th />
                {s.ela.map((_, i) => (
                  <th key={i}>CO{i + 1}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {(
                [
                  ["ep_by_co", "EP %"],
                  ["ela", "ELA %"],
                ] as const
              ).map(([key, label]) => (
                <tr key={key}>
                  <td className="strong">{label}</td>
                  {s[key].map((v, i) => (
                    <td key={i}>
                      <input
                        type="number"
                        min={0}
                        max={100}
                        value={v ?? ""}
                        aria-label={`${label} for CO${i + 1}`}
                        className={v === null ? "empty" : ""}
                        onKeyDown={moveBetweenTargets}
                        onChange={(e) => {
                          const next = [...s[key]];
                          next[i] = e.target.value === "" ? null : Number(e.target.value);
                          update({ [key]: next });
                        }}
                      />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </section>
  );
}

function Results({
  result: r,
  settings: s,
  stale,
  busy,
  onExport,
}: {
  result: ComputeResult;
  settings: Settings;
  stale: boolean;
  busy: string;
  onExport: () => void;
}) {
  const dp = s.decimals;
  const sign = (o: string) => (o === ">=" ? "≥" : ">");
  const wIn = s.internal_weight;
  const wTe = 100 - wIn;
  return (
    <section className="card">
      <div className="card-head">
        <h2>
          <span className="step">4</span> CO attainment
        </h2>
        <button className="primary" onClick={onExport} disabled={busy !== "" || stale}>
          {busy === "export" ? "Preparing…" : "Download Excel"}
        </button>
      </div>
      {stale && <div className="alert warn">Settings changed – press Calculate again.</div>}
      <p className="facts">
        {r.n} of {r.total_students} students counted · internal {sign(s.operator)} EP, terminal{" "}
        {sign(s.terminal_operator)} EP · weights {wIn} / {wTe}
      </p>
      {r.warnings.length > 0 && (
        <ul className="issues">
          {r.warnings.map((w, i) => (
            <li key={i} className="warning">
              <span className="tag">note</span>
              {w}
            </li>
          ))}
        </ul>
      )}

      <div className="table-wrap">
        <table className="grid">
          <thead>
            <tr>
              <th>CO</th>
              <th>Max</th>
              <th>EP</th>
              <th>ELA</th>
              <th>CA students</th>
              <th>CA %</th>
              <th>CA × {wIn / 100}</th>
              <th>TE students</th>
              <th>TE %</th>
              <th>TE × {wTe / 100}</th>
              <th>CA + TE</th>
              {s.ela_compare === "rounded" && <th>Rounded</th>}
              <th>Outcome</th>
            </tr>
          </thead>
          <tbody>
            {r.summary.map((c) => (
              <tr key={c.co}>
                <td>
                  <strong>CO{c.co}</strong>
                </td>
                <td className="num">{c.max}</td>
                <td className="num">{c.ep}</td>
                <td className="num">{c.ela ?? "–"}</td>
                <td className="num">{c.ca_pct === null ? "–" : `${c.count} / ${r.n}`}</td>
                <td className="num">{fmt(c.ca_pct, 2)}</td>
                <td className="num">{fmt(c.weighted, 2)}</td>
                <td className="num">{c.te_pct === null ? "–" : `${c.te_count} / ${r.n}`}</td>
                <td className="num">{fmt(c.te_pct, 2)}</td>
                <td className="num">{fmt(c.te_weighted, 2)}</td>
                <td className="num strong">{fmt(c.total, 2)}</td>
                {s.ela_compare === "rounded" && <td className="num strong">{fmt(c.total_rounded, 0)}</td>}
                <td className={c.outcome === "Attained" ? "ok" : c.outcome ? "low" : ""}>{c.outcome ?? "–"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <h3>Students · CO %</h3>
      <div className="table-wrap tall">
        <table className="grid">
          <thead>
            <tr>
              <th>#</th>
              <th>Reg. No</th>
              <th>Name</th>
              {r.summary.map((c) => (
                <th key={c.co}>CO{c.co}</th>
              ))}
              {r.terminal_mode === "total" && <th>Terminal</th>}
              {r.terminal_mode === "split" && r.summary.map((c) => <th key={c.co}>TE CO{c.co}</th>)}
            </tr>
          </thead>
          <tbody>
            {r.students.map((st, i) => (
              <tr key={i} className={st.included ? "" : "off"}>
                <td className="muted">{i + 1}</td>
                <td>
                  <code>{st.reg}</code>
                </td>
                <td>{st.name}</td>
                {st.pct.map((p, k) => (
                  <td key={k} className={`num ${p === null ? "" : st.meets[k] ? "ok" : "low"}`}>
                    {fmt(p, dp)}
                  </td>
                ))}
                {r.terminal_mode === "total" && (
                  <td className={`num ${st.te_pct[0] === null ? "" : st.te_meets[0] ? "ok" : "low"}`}>
                    {fmt(st.te_pct[0], dp)}
                  </td>
                )}
                {r.terminal_mode === "split" &&
                  st.te_pct.map((p, k) => (
                    <td key={k} className={`num ${p === null ? "" : st.te_meets[k] ? "ok" : "low"}`}>
                      {fmt(p, dp)}
                    </td>
                  ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="muted small">
        Green = meets EP, red = below EP, grey = left out.
      </p>
    </section>
  );
}

function Charts({ result: r, settings: s, stale }: { result: ComputeResult; settings: Settings; stale: boolean }) {
  return (
    <section className="card">
      <h2>
        <span className="step">5</span> Charts
      </h2>
      {stale && <div className="alert warn">Settings changed – press Calculate again.</div>}
      <div className={`charts ${r.has_terminal ? "" : "single"}`}>
        <figure className="chart">
          <figcaption>How many COs are attained</figcaption>
          <Donut result={r} />
        </figure>
        {r.has_terminal && (
          <figure className="chart wide">
            <figcaption>Students who reached EP, per CO (% of {r.n} counted)</figcaption>
            <EpBars result={r} settings={s} />
          </figure>
        )}
      </div>
      <StudentSplit result={r} settings={s} />
    </section>
  );
}

// Who reached EP and who did not, for one CO – the students behind the attained / not attained result.
function StudentSplit({ result: r, settings: s }: { result: ComputeResult; settings: Settings }) {
  const [co, setCo] = useState(1);
  const [basis, setBasis] = useState<"ca" | "te">("ca");
  const useTe = basis === "te" && r.has_terminal;
  const i = Math.min(co, r.summary.length) - 1;
  const rows = r.students.filter((st) => st.included).flatMap((st) => {
    const pct = useTe ? st.te_pct[i] : st.pct[i];
    if (pct === null || pct === undefined) return []; // absent for this CO
    return [{ st, pct, met: useTe ? st.te_meets[i] : st.meets[i] }];
  });
  const met = rows.filter((x) => x.met);
  const not = rows.filter((x) => !x.met).sort((a, b) => a.pct - b.pct);
  const summary = r.summary[i];
  const list = (items: typeof rows, empty: string) =>
    items.length ? (
      <ul className="people">
        {items.map(({ st, pct }) => (
          <li key={st.reg}>
            <span className="reg">{st.reg}</span>
            <span className="who">{st.name}</span>
            <span className="muted small">{Number(pct.toFixed(1))}%</span>
          </li>
        ))}
      </ul>
    ) : (
      <p className="muted small">{empty}</p>
    );
  return (
    <div className="students">
      <h3>Students behind each CO</h3>
      <div className="row">
        <label className="field inline">
          <span>CO</span>
          <select value={i + 1} onChange={(e) => setCo(Number(e.target.value))} aria-label="CO for the student lists">
            {r.summary.map((c) => (
              <option key={c.co} value={c.co}>
                CO{c.co}
                {c.outcome ? ` – ${c.outcome}` : ""}
              </option>
            ))}
          </select>
        </label>
        {r.has_terminal && (
          <label className="field inline">
            <span>Marks</span>
            <select value={basis} onChange={(e) => setBasis(e.target.value as "ca" | "te")} aria-label="Marks for the student lists">
              <option value="ca">Internal (CA)</option>
              <option value="te">Terminal</option>
            </select>
          </label>
        )}
      </div>
      <p className="muted small">
        EP for CO{summary?.co} is {summary?.ep}%. A student reached it when their {useTe ? "terminal" : "internal"} marks
        for this CO are {(useTe ? s.terminal_operator : s.operator) === ">=" ? "at or above" : "above"} that. {rows.length} students counted
        {rows.length ? ` – ${met.length} reached (${Math.round((100 * met.length) / rows.length)}%), ${not.length} did not.` : "."}
      </p>
      <div className="split-lists">
        <div>
          <h4>
            <span className="swatch ok" /> Reached EP – {met.length}
          </h4>
          {list(met, "Nobody reached EP.")}
        </div>
        <div>
          <h4>
            <span className="swatch bad" /> Did not reach EP – {not.length}
          </h4>
          {list(not, "Everybody reached EP.")}
        </div>
      </div>
    </div>
  );
}

function Donut({ result: r }: { result: ComputeResult }) {
  const done = r.summary.filter((c) => c.outcome);
  const ok = done.filter((c) => c.outcome === "Attained");
  const bad = done.filter((c) => c.outcome === "Not Attained");
  if (!done.length)
    return <p className="muted small chart-empty">Attained / not attained needs terminal marks. Upload them to see this chart.</p>;
  const R = 80;
  const r0 = 50;
  const cx = 100;
  const cy = 100;
  const arc = (a0: number, a1: number) => {
    const p = (a: number, rad: number) => [cx + rad * Math.sin(a), cy - rad * Math.cos(a)];
    const large = a1 - a0 > Math.PI ? 1 : 0;
    const [x0, y0] = p(a0, R);
    const [x1, y1] = p(a1, R);
    const [x2, y2] = p(a1, r0);
    const [x3, y3] = p(a0, r0);
    return `M${x0},${y0} A${R},${R} 0 ${large} 1 ${x1},${y1} L${x2},${y2} A${r0},${r0} 0 ${large} 0 ${x3},${y3} Z`;
  };
  const split = (2 * Math.PI * ok.length) / done.length;
  const full = (n: number) => n === done.length;
  return (
    <div className="donut">
      <svg viewBox="0 0 200 200" role="img" aria-label={`${ok.length} of ${done.length} COs attained`}>
        {full(ok.length) || full(bad.length) ? (
          <circle cx={cx} cy={cy} r={(R + r0) / 2} fill="none" strokeWidth={R - r0} className={full(ok.length) ? "ring-ok" : "ring-bad"} />
        ) : (
          <>
            <path d={arc(0, split)} className="fill-ok" />
            <path d={arc(split, 2 * Math.PI)} className="fill-bad" />
          </>
        )}
        <text x={cx} y={cy + 4} textAnchor="middle" className="donut-big">
          {ok.length}/{done.length}
        </text>
        <text x={cx} y={cy + 22} textAnchor="middle" className="donut-small">
          COs attained
        </text>
      </svg>
      <ul className="legend">
        <li>
          <span className="swatch ok" />
          <strong>Attained – {ok.length}</strong>
          <span className="muted small">{ok.map((c) => `CO${c.co}`).join(", ") || "none"}</span>
        </li>
        <li>
          <span className="swatch bad" />
          <strong>Not attained – {bad.length}</strong>
          <span className="muted small">{bad.map((c) => `CO${c.co}`).join(", ") || "none"}</span>
        </li>
      </ul>
    </div>
  );
}

function EpBars({ result: r, settings: s }: { result: ComputeResult; settings: Settings }) {
  const cos = r.summary;
  const series = [
    { key: "ca", label: "CA – students meeting EP", get: (c: (typeof cos)[number]) => c.ca_pct, cls: "fill-accent" },
    { key: "te", label: "Terminal – students meeting EP", get: (c: (typeof cos)[number]) => c.te_pct, cls: "fill-accent2" },
  ];
  const W = 560;
  const H = 260;
  const left = 36;
  const top = 16;
  const bottom = 28;
  const plotH = H - top - bottom;
  const slot = (W - left - 8) / Math.max(cos.length, 1);
  const bw = Math.min(30, (slot * 0.7) / series.length);
  const y = (v: number) => top + plotH * (1 - v / 100);
  const dp = s.decimals;
  return (
    <>
      <svg viewBox={`0 0 ${W} ${H}`} className="bars" role="img" aria-label="Students meeting EP per CO">
        {[0, 20, 40, 60, 80, 100].map((v) => (
          <g key={v}>
            <line x1={left} x2={W - 8} y1={y(v)} y2={y(v)} className="grid-line" />
            <text x={left - 6} y={y(v) + 4} textAnchor="end" className="axis">
              {v}
            </text>
          </g>
        ))}
        {cos.map((c, i) => {
          const cx = left + slot * (i + 0.5);
          return (
            <g key={c.co}>
              {series.map((sr, k) => {
                const v = sr.get(c);
                const x = cx - (bw * series.length) / 2 + k * bw;
                if (v === null) return null;
                return (
                  <g key={sr.key}>
                    <rect x={x + 1} y={y(v)} width={bw - 2} height={y(0) - y(v)} rx={2} className={sr.cls}>
                      <title>{`CO${c.co} ${sr.label}: ${v.toFixed(dp)}%`}</title>
                    </rect>
                    <text x={x + bw / 2} y={y(v) - 4} textAnchor="middle" className="bar-label">
                      {Number(v.toFixed(dp))}
                    </text>
                  </g>
                );
              })}
              <text x={cx} y={H - 8} textAnchor="middle" className="axis strong-axis">
                CO{c.co}
              </text>
            </g>
          );
        })}
      </svg>
      <ul className="legend row-legend">
        {series.map((sr) => (
          <li key={sr.key}>
            <span className={`swatch ${sr.key === "ca" ? "accent" : "accent2"}`} />
            {sr.label}
          </li>
        ))}
      </ul>
    </>
  );
}

function Report({
  result: r,
  settings: s,
  stale,
  busy,
  setPlan,
  onExport,
}: {
  result: ComputeResult;
  settings: Settings;
  stale: boolean;
  busy: string;
  setPlan: (co: number, text: string) => void;
  onExport: () => void;
}) {
  const total = (c: ComputeResult["summary"][number]) =>
    s.ela_compare === "rounded" ? fmt(c.total_rounded, 0) : fmt(c.total, 2);
  const plan = (c: ComputeResult["summary"][number]) => s.action_plans[c.co] ?? c.action_plan;
  const notAttained = r.summary.filter((c) => c.outcome === "Not Attained");
  const missing = notAttained.filter((c) => !plan(c).trim());
  const [common, setCommon] = useState("");
  const yearSem = [s.academic_year, s.semester].filter(Boolean).join(" / ");
  return (
    <section className="card report-card">
      <div className="card-head no-print">
        <h2>
          <span className="step">6</span> Remarks – steps to be taken
        </h2>
        <div className="btns">
          <button onClick={() => window.print()} disabled={stale || missing.length > 0}>
            Print report
          </button>
          <button className="primary" onClick={onExport} disabled={busy !== "" || stale}>
            {busy === "export" ? "Preparing…" : "Download Excel"}
          </button>
        </div>
      </div>
      {!r.has_terminal && <p className="muted small no-print">Outcomes appear once terminal marks are uploaded.</p>}
      {notAttained.length > 0 && (
        <label className="field no-print">
          <span>Remarks for COs not attained ({notAttained.map((c) => `CO${c.co}`).join(", ")})</span>
          <textarea
            rows={3}
            value={common}
            onChange={(e) => {
              setCommon(e.target.value);
              notAttained.forEach((c) => setPlan(c.co, e.target.value));
            }}
            placeholder="Steps to be taken – fills the action plan of every CO not attained below"
          />
        </label>
      )}
      {missing.length > 0 && (
        <div className="alert warn no-print">
          Add remarks for {missing.map((c) => `CO${c.co}`).join(", ")} (not attained) before printing.
        </div>
      )}
      <datalist id="plan-options">
        <option value="Existing system to be retained" />
        <option value="Solve more practice problems in class" />
        <option value="Add more practical demonstrations" />
        <option value="Increase laboratory sessions" />
        <option value="Review the syllabus coverage for this CO" />
      </datalist>

      <div className="form-sheet">
        <dl className="course">
          <dt>Course Code &amp; Name</dt>
          <dd>: {`${s.subject_code} ${s.subject_name}`.trim()}</dd>
          <dt>Academic Year / Semester</dt>
          <dd>: {yearSem}</dd>
          <dt>Course Faculty</dt>
          <dd>: {s.faculty}</dd>
        </dl>

        <h3>CO Attainment</h3>
        <table className="paper">
          <thead>
            <tr>
              <th />
              {r.summary.map((c) => (
                <th key={c.co}>CO{c.co}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            <tr>
              <td className="left">Expected Proficiency (EP)</td>
              {r.summary.map((c) => (
                <td key={c.co}>{c.ep}</td>
              ))}
            </tr>
            <tr>
              <td className="left">Expected level of attainment (ELA)</td>
              {r.summary.map((c) => (
                <td key={c.co}>{c.ela ?? "–"}</td>
              ))}
            </tr>
            <tr>
              <td className="left">Total CO Attainment (CA+TE)</td>
              {r.summary.map((c) => (
                <td key={c.co}>{total(c)}</td>
              ))}
            </tr>
          </tbody>
        </table>

        <table className="paper plans">
          <thead>
            <tr>
              <th>COs</th>
              <th>
                Outcome
                <br />
                Attained / Not-attained
              </th>
              <th>Action Plan for Improvement</th>
            </tr>
          </thead>
          <tbody>
            {r.summary.map((c) => (
              <tr key={c.co}>
                <td>CO{c.co}</td>
                <td>
                  <strong>{c.outcome ?? "–"}</strong>
                </td>
                <td className="left">
                  <input
                    className="no-print"
                    list="plan-options"
                    value={plan(c)}
                    onChange={(e) => setPlan(c.co, e.target.value)}
                    placeholder={c.outcome === "Not Attained" ? "Steps to be taken (required)" : "Remarks"}
                    aria-label={`Remarks for CO${c.co}`}
                  />
                  <span className="print-only">{plan(c)}</span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>

        <div className="signs">
          <strong>Faculty Signature</strong>
          <strong>HoD Signature</strong>
        </div>
      </div>
    </section>
  );
}
