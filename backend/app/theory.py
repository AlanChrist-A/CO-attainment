"""Theory course: CAT1, CAT2, Assignment 1, Assignment 2 and Terminal marks.

Staff may upload one combined workbook or one file per component (for example
CAMU 'Mark Upload' exports). Every file is parsed on its own, then students are
matched by register number and the marks are laid side by side in one sheet,
"Theory marks", in the same shape as the TCP sheet:

    row 1 : component (CAT1, A1, CAT2, A2, Terminal)
    row 2 : CO of each question (filled from the staff's choice at export)
    row 3 : max marks
    row 4+: one student per row

The existing engine and writer then work on that sheet unchanged.
A student missing from any uploaded file is removed from the class (N).
"""

from __future__ import annotations

import io
import re
from dataclasses import dataclass

import numpy as np
from openpyxl import Workbook
from openpyxl.styles import Alignment, Font, PatternFill

from .engine import Settings, effective_co
from .parser import Issue, ParsedSheet, Question, SheetFormatError, col_letter, parse_workbook

COMPONENTS = ["CAT1", "A1", "CAT2", "A2", "Terminal"]
MIXED = "From file"  # a workbook that already labels its own components
MERGED_SHEET = "Theory marks"
FIRST_DATA_ROW = 3  # 0-based row of the first student in the merged sheet


@dataclass
class FileIn:
    name: str
    data: bytes
    sheet: str = ""
    component: str = ""  # "" = guess from the file name


@dataclass
class Merged:
    parsed: ParsedSheet
    files: list[dict]
    mismatch: list[dict]
    sources: list[tuple[int, Question]]  # per merged column: (file index, source question)
    file_parsed: list[ParsedSheet]


def guess_component(*names: str) -> str:
    """CAT2 marks.xlsx -> CAT2, Assignment2 marks.xlsx -> A2, End sem.xlsx -> Terminal."""
    for text in names:
        t = text.upper()
        if re.search(r"TERMINAL|END\s*-?\s*SEM|\bESE\b|SEMESTER\s*EXAM", t):
            return "Terminal"
        if m := re.search(r"(?:CAT|CIA|TEST)\s*[-_ ]?\s*([12])", t):
            return f"CAT{m.group(1)}"
        if m := re.search(r"(?:ASSIGN\w*|\bA)\s*[-_ ]?\s*([12])\b", t):
            return f"A{m.group(1)}"
    return ""


def _key(reg: str) -> str:
    return re.sub(r"\s+", "", reg).upper()


def merge_files(files: list[FileIn]) -> Merged:
    if not files:
        raise SheetFormatError("Upload at least one marks file.")
    issues: list[Issue] = []
    parsed_list: list[ParsedSheet] = []
    infos: list[dict] = []
    for f in files:
        stem = re.sub(r"\.[^.]+$", "", f.name)
        comp = f.component or guess_component(stem, f.sheet)
        try:
            p = parse_workbook(f.data, f.sheet or None, comp if comp != MIXED else "")
        except SheetFormatError as exc:
            raise SheetFormatError(f"{f.name}: {exc}") from exc
        own = p.co_row >= 0 or p.component_row is not None
        if not f.component and own:
            comp = MIXED
        if comp and comp != MIXED:
            for q in p.questions + p.terminal_questions:
                q.component = comp
            if comp == "Terminal" and p.questions:  # every column of a terminal file is terminal
                p.terminal_questions = p.questions + p.terminal_questions
                p.terminal_marks = (p.marks if p.terminal_marks is None
                                    else np.hstack([p.marks, p.terminal_marks]))
                p.terminal_absent = (p.absent if p.terminal_absent is None
                                     else np.hstack([p.absent, p.terminal_absent]))
                p.questions, p.marks, p.absent = [], p.marks[:, :0], p.absent[:, :0]
            elif comp != "Terminal" and p.terminal_questions:
                p.questions = p.questions + p.terminal_questions
                p.marks = np.hstack([p.marks, p.terminal_marks])
                p.absent = np.hstack([p.absent, p.terminal_absent])
                p.terminal_questions, p.terminal_marks, p.terminal_absent = [], None, None
        for i in p.issues:
            issues.append(Issue(i.level, f"[{f.name}] {i.message}", i.cell))
        parsed_list.append(p)
        infos.append({"name": f.name, "sheet": p.sheet, "sheet_names": p.sheet_names,
                      "component": comp, "students": len(p.regs),
                      "questions": len(p.questions) + len(p.terminal_questions)})

    if any(not i["component"] for i in infos):
        missing = [i["name"] for i in infos if not i["component"]]
        issues.append(Issue("error", "Choose what each file holds (CAT1, CAT2, A1, A2 or Terminal): "
                                     + ", ".join(missing)))
    taken: dict[str, str] = {}
    for i in infos:
        c = i["component"]
        if c and c != MIXED:
            if c in taken:
                issues.append(Issue("error", f"{c} is chosen for both {taken[c]} and {i['name']}."))
            taken[c] = i["name"]

    order = sorted(range(len(files)), key=lambda j: (
        -1 if infos[j]["component"] == MIXED else
        COMPONENTS.index(infos[j]["component"]) if infos[j]["component"] in COMPONENTS else 99))

    # --- students: union by register number, first file's order first -------------
    keys: list[str] = []
    regs: list[str] = []
    names: list[str] = []
    where: dict[str, int] = {}
    for j in order:
        p = parsed_list[j]
        for reg, name in zip(p.regs, p.names):
            k = _key(reg)
            if k not in where:
                where[k] = len(keys)
                keys.append(k)
                regs.append(reg)
                names.append(name)
    n = len(keys)
    present = np.zeros((n, len(files)), dtype=bool)
    removed = np.zeros(n, dtype=bool)

    ca_q: list[Question] = []
    te_q: list[Question] = []
    ca_src: list[tuple[int, Question]] = []
    te_src: list[tuple[int, Question]] = []
    ca_cols: list[np.ndarray] = []
    ca_abs: list[np.ndarray] = []
    te_cols: list[np.ndarray] = []
    te_abs: list[np.ndarray] = []
    for j in order:
        p = parsed_list[j]
        idx = np.array([where[_key(r)] for r in p.regs], dtype=int)
        present[idx, j] = True
        if p.removed is not None:
            removed[idx[p.removed]] = True
        for qs, marks, absent, out_q, out_src, out_m, out_a in (
                (p.questions, p.marks, p.absent, ca_q, ca_src, ca_cols, ca_abs),
                (p.terminal_questions, p.terminal_marks, p.terminal_absent, te_q, te_src, te_cols, te_abs)):
            for c, q in enumerate(qs):
                col = np.full(n, np.nan)
                ab = np.ones(n, dtype=bool)
                col[idx] = marks[:, c]
                ab[idx] = absent[:, c]
                out_q.append(q)
                out_src.append((j, q))
                out_m.append(col)
                out_a.append(ab)

    # --- students missing from some files ---------------------------------------
    mismatch = []
    for s in range(n):
        gone = [files[j].name for j in order if not present[s, j]]
        if gone:
            mismatch.append({"reg": regs[s], "name": names[s], "missing_from": gone})
    if mismatch:
        removed |= ~present.all(axis=1)
        issues.append(Issue("warning", f"{len(mismatch)} student(s) are not in every file. "
                                       "If you continue they are removed from the class (N)."))

    # --- lay the columns out in the merged sheet: Reg, Name, CA ..., Terminal ... ---
    merged_q: list[Question] = []
    for i, q in enumerate(ca_q + te_q):
        c = 2 + i
        merged_q.append(Question(c, col_letter(c), q.component, q.co, q.max))
    ca_merged, te_merged = merged_q[:len(ca_q)], merged_q[len(ca_q):]

    def stack(cols, abs_):
        if not cols:
            return np.zeros((n, 0)), np.zeros((n, 0), dtype=bool)
        return np.column_stack(cols), np.column_stack(abs_)

    marks, absent = stack(ca_cols, ca_abs)
    t_marks, t_absent = stack(te_cols, te_abs)
    if not merged_q:
        raise SheetFormatError("No marks were found in the uploaded files.")

    parsed = ParsedSheet(
        sheet=MERGED_SHEET, sheet_names=[MERGED_SHEET], component_row=0, co_row=1, max_row=2,
        reg_col=0, name_col=1, questions=ca_merged, regs=regs, names=names,
        rows=[FIRST_DATA_ROW + s for s in range(n)], marks=marks, absent=absent, issues=issues,
        ignored=[], terminal_questions=te_merged,
        terminal_marks=t_marks if te_q else None, terminal_absent=t_absent if te_q else None,
        removed=removed,
    )
    return Merged(parsed, infos, mismatch, ca_src + te_src, parsed_list)


def _put(ws, r: int, c: int, v):
    """Write a value; text that starts with '=' stays text instead of becoming a live formula."""
    cell = ws.cell(r, c, v)
    if isinstance(v, str) and v.startswith("="):
        cell.data_type = "s"
    return cell


def _safe_title(name: str, used: set[str]) -> str:
    base = re.sub(r"[\[\]:*?/\\']", "_", name)[:28] or "Sheet"
    title, i = base, 2
    while title.upper() in used:
        title = f"{base[:25]} ({i})"
        i += 1
    used.add(title.upper())
    return title


def build_workbook(files: list[FileIn], m: Merged, settings: Settings) -> bytes:
    """New workbook: the merged marks sheet, then each uploaded sheet copied as it was."""
    from .parser import load_workbook_grids

    wb = Workbook()
    ws = wb.active
    ws.title = MERGED_SHEET
    p = m.parsed
    bold, fill = Font(bold=True), PatternFill("solid", fgColor="EEF1F3")
    ws.cell(1, 1, "Component")
    ws.cell(2, 1, "CO")
    ws.cell(3, 1, "Max marks")
    ws.cell(3, 2, "Reg. No / Name")
    for q in p.questions + p.terminal_questions:
        c = q.col + 1
        co = effective_co(q, settings)
        _put(ws, 1, c, q.component)
        ws.cell(2, c, f"CO{co}" if co else "")
        ws.cell(3, c, q.max)
    for r in range(1, 4):
        for c in range(1, 3 + len(p.questions) + len(p.terminal_questions)):
            ws.cell(r, c).font = bold
            ws.cell(r, c).fill = fill
            ws.cell(r, c).alignment = Alignment(horizontal="center")
    for s in range(len(p.regs)):
        r = FIRST_DATA_ROW + s + 1
        _put(ws, r, 1, p.regs[s])
        _put(ws, r, 2, p.names[s])
        for qs, marks in ((p.questions, p.marks), (p.terminal_questions, p.terminal_marks)):
            for i, q in enumerate(qs):
                v = marks[s, i]
                if not np.isnan(v):
                    ws.cell(r, q.col + 1, float(v))
    ws.column_dimensions["A"].width = 19
    ws.column_dimensions["B"].width = 24
    ws.freeze_panes = "C4"

    used = {MERGED_SHEET.upper()}
    rank = {c: i for i, c in enumerate([MIXED, *COMPONENTS])}
    for f, info in sorted(zip(files, m.files), key=lambda fi: rank.get(fi[1]["component"], 99)):
        _, grids = load_workbook_grids(f.data)
        grid = grids.get(info["sheet"], [])
        label = info["component"] if info["component"] not in ("", MIXED) else re.sub(r"\.[^.]+$", "", f.name)
        cs = wb.create_sheet(_safe_title(label, used))
        for r, row in enumerate(grid, start=1):
            for c, v in enumerate(row, start=1):
                if v not in (None, ""):
                    _put(cs, r, c, v)
    out = io.BytesIO()
    wb.save(out)
    return out.getvalue()
