"""Read a department marks sheet into a structured, numeric form.

Expected layout (same as the department's existing Excel):
    row N-1 : component labels   (CAT1 / CAT2 / A1 ... ; merged cells are fine)
    row N   : CO label per question (CO1, CO2 ...; blank for assignments)
    row N+1 : max marks per question
    rows    : one student per row (Reg No, Name, marks ...)

The CO row is found by looking for cells like "CO1", so extra title rows
above, or a different number of questions, do not matter.
"""

from __future__ import annotations

import io
import re
from dataclasses import dataclass, field

import numpy as np

try:
    from python_calamine import CalamineWorkbook
except ImportError:  # not available in the browser runtime
    CalamineWorkbook = None

# Accepts the common typo C04 (zero instead of the letter O).
CO_RE = re.compile(r"^\s*C\s*[O0]\s*[-_.]?\s*(\d{1,2})\s*$", re.IGNORECASE)
ABSENT_RE = re.compile(r"^\s*(AB|A|ABS|ABSENT|NA|N/A|N\.A\.?|-)\s*$", re.IGNORECASE)
# NA is a placeholder for a student removed from the class (not an absence).
REMOVED_RE = re.compile(r"^\s*(NA|N/A|N\.A\.?)\s*$", re.IGNORECASE)
# Columns to the right of the marks that hold totals / computed blocks.
STOP_RE = re.compile(r"INTERNAL|TOTAL|ATTAIN|RESULT|%|PERCENT", re.IGNORECASE)
TERMINAL_RE = re.compile(r"TERMINAL|END\s*SEM|EXTERNAL|\bESE\b|SEMESTER", re.IGNORECASE)

MAX_LISTED_ISSUES = 40


def col_letter(idx: int) -> str:
    """0-based column index -> Excel letters (0 -> A)."""
    s = ""
    idx += 1
    while idx:
        idx, r = divmod(idx - 1, 26)
        s = chr(65 + r) + s
    return s


def cell_ref(row: int, col: int) -> str:
    return f"{col_letter(col)}{row + 1}"


@dataclass
class Question:
    col: int  # 0-based column index
    letter: str
    component: str
    co: int | None  # None = not tagged to a CO (e.g. assignment)
    max: float | None


@dataclass
class Issue:
    level: str  # "error" | "warning" | "info"
    message: str
    cell: str | None = None


@dataclass
class ParsedSheet:
    sheet: str
    sheet_names: list[str]
    component_row: int | None  # 0-based
    co_row: int
    max_row: int
    reg_col: int | None
    name_col: int | None
    questions: list[Question]
    regs: list[str]
    names: list[str]
    rows: list[int]  # 0-based sheet row of each student
    marks: np.ndarray  # students x questions, NaN where blank/absent/invalid
    absent: np.ndarray  # bool, True where the cell is blank or marked absent
    issues: list[Issue] = field(default_factory=list)
    ignored: list[dict] = field(default_factory=list)
    terminal_questions: list[Question] = field(default_factory=list)
    terminal_marks: np.ndarray | None = None  # students x terminal columns
    terminal_absent: np.ndarray | None = None
    sheet_ep: dict[int, float] = field(default_factory=dict)  # EP/ELA table in the sheet
    sheet_ela: dict[int, float] = field(default_factory=dict)
    removed: np.ndarray | None = None  # bool per student: has NA placeholders

    @property
    def detected_cos(self) -> list[int]:
        return sorted({q.co for q in self.questions if q.co is not None})


class SheetFormatError(ValueError):
    pass


def _to_float(v) -> float | None:
    if isinstance(v, bool):
        return None
    if isinstance(v, (int, float)):
        return float(v)
    if isinstance(v, str):
        try:
            return float(v.strip())
        except ValueError:
            return None
    return None


def _text(v) -> str:
    if v is None:
        return ""
    if isinstance(v, float) and v.is_integer():
        return str(int(v))
    return str(v).strip()


def _find_co_row(grid: list[list], limit: int = 40) -> int | None:
    best, best_count = None, 1
    for r, row in enumerate(grid[:limit]):
        count = sum(1 for v in row if isinstance(v, str) and CO_RE.match(v))
        if count > best_count:
            best, best_count = r, count
    return best


def _terminal_columns(grid, comp_row, co_row, max_row, width) -> list[Question]:
    """Terminal block: one total column, or one column per CO."""
    if comp_row is None:
        return []
    start = next((c for c in range(width)
                  if TERMINAL_RE.search(_text(grid[comp_row][c]))), None)
    if start is None:
        return []
    label = _text(grid[comp_row][start])
    out: list[Question] = []
    for c in range(start, width):
        if c > start and _text(grid[comp_row][c]):
            break
        mx = _to_float(grid[max_row][c])
        co_m = CO_RE.match(_text(grid[co_row][c]))
        if mx is None and not co_m:
            break
        out.append(Question(c, col_letter(c), label, int(co_m.group(1)) if co_m else None,
                            mx if mx and mx > 0 else None))
    return out


def _find_targets(grid, start: int) -> tuple[dict[int, float], dict[int, float]]:
    """Read the small EP / ELA table below the student rows, if the sheet has one."""
    for r in range(start, len(grid)):
        labels = {_text(v).upper(): c for c, v in enumerate(grid[r])}
        if "EP" not in labels or "ELA" not in labels:
            continue
        ep_c, ela_c = labels["EP"], labels["ELA"]
        ep, ela = {}, {}
        for row in grid[r + 1:r + 13]:
            m = next((CO_RE.match(_text(v)) for v in row[:ep_c] if CO_RE.match(_text(v))), None)
            if not m:
                continue
            k = int(m.group(1))
            if (x := _to_float(row[ep_c])) is not None:
                ep[k] = x
            if (x := _to_float(row[ela_c])) is not None:
                ela[k] = x
        return ep, ela
    return {}, {}


def _load_grids_openpyxl(data: bytes) -> tuple[list[str], dict[str, list[list]]]:
    from openpyxl import load_workbook

    try:
        wb = load_workbook(io.BytesIO(data), read_only=True, data_only=True)
    except Exception as exc:  # noqa: BLE001 - openpyxl raises several types
        raise SheetFormatError(f"Could not open the file as an Excel workbook ({exc}).") from exc
    grids = {}
    for ws in wb.worksheets:
        ws.reset_dimensions()  # some files store a wrong sheet size
        grids[ws.title] = [list(r) for r in ws.iter_rows(min_row=1, min_col=1, values_only=True)]
    names = wb.sheetnames
    wb.close()
    return names, grids


def load_workbook_grids(data: bytes) -> tuple[list[str], dict[str, list[list]]]:
    if CalamineWorkbook is None:
        return _load_grids_openpyxl(data)
    try:
        wb = CalamineWorkbook.from_filelike(io.BytesIO(data))
    except Exception as exc:  # noqa: BLE001 - calamine raises several types
        raise SheetFormatError(f"Could not open the file as an Excel workbook ({exc}).") from exc
    grids = {}
    for name in wb.sheet_names:
        try:
            grids[name] = wb.get_sheet_by_name(name).to_python(skip_empty_area=False)
        except Exception:  # noqa: BLE001 - chart sheets etc.
            continue
    return wb.sheet_names, grids


def pick_sheet(grids: dict[str, list[list]]) -> str:
    for name, grid in grids.items():
        if _find_co_row(grid) is not None:
            return name
    for name, grid in grids.items():
        if _find_max_row(_pad(grid))[0] is not None:
            return name
    raise SheetFormatError(
        "No marks were found. The sheet needs a row of max marks above the student rows."
    )


# ---------------------------------------------------------------------------
# Generic layout: no CO row. Works from the data itself, not from fixed titles.
# ---------------------------------------------------------------------------

# A CO written anywhere in a header cell: "CO1", "CO 2", "CO3-100", "C04".
CO_ANY_RE = re.compile(r"\bC\s*[O0]\s*[-_.]?\s*(\d{1,2})(?!\d)", re.IGNORECASE)
REG_HEAD_RE = re.compile(r"ROLL|REG|APLN|APPLN|ADMISSION|ENROL|USN|STUDENT\s*ID", re.IGNORECASE)
NAME_HEAD_RE = re.compile(r"\bNAME\b", re.IGNORECASE)
ABS_HEAD_RE = re.compile(r"^IS\s*ABS|ABSENT", re.IGNORECASE)
INELIGIBLE_HEAD_RE = re.compile(r"ELIGIB|DETAIN|DEBAR|WITHHELD", re.IGNORECASE)
SKIP_HEAD_RE = re.compile(r"TOTAL|%|PERCENT|ATTAIN|RESULT|CONVERT|GRADE|AVERAGE|\bAVG\b|SECTION",
                          re.IGNORECASE)
COMPONENT_RE = re.compile(r"^\s*(CAT|CIA|TEST|ASSIGN|A\s*\d|QUIZ|SEMINAR|TERMINAL|END\s*SEM|ESE)",
                          re.IGNORECASE)
ID_RE = re.compile(r"^(?=.*\d)[A-Z0-9/-]{6,}$", re.IGNORECASE)  # register / roll numbers
NO_RE = re.compile(r"^\s*(|0|N|NO|FALSE|-)\s*$", re.IGNORECASE)


def _pad(grid: list[list]) -> list[list]:
    width = max((len(r) for r in grid), default=0)
    return [list(r) + [""] * (width - len(r)) for r in grid]


def _find_max_row(grid: list[list], limit: int = 40) -> tuple[int | None, list[int]]:
    """The max-marks row: a row whose numbers sit above columns of marks that never exceed them.

    Chosen by data, not by titles, so any heading text works. The row with the most such
    columns wins (earliest on ties); a question-number row like 1, 2, 3 loses because
    marks below it go higher than its numbers.
    """
    found = []
    for r in range(min(limit, len(grid) - 1)):
        below = grid[r + 1:r + 31]
        # A student row (it has a register number) may not exceed anything below it.
        student_like = any(ID_RE.match(_text(v)) for v in grid[r][:4])
        slack = 0 if student_like else None
        cols = []
        for c, v in enumerate(grid[r]):
            mx = _to_float(v)
            if mx is None or mx <= 0:
                continue
            nums = [f for f in (_to_float(row[c]) for row in below) if f is not None]
            if len(nums) < max(1, len(below) // 3):
                continue
            # Allow a few typing errors above max; those are reported later.
            allowed = slack if slack is not None else max(1, len(nums) // 10)
            if sum(1 for f in nums if f > mx) <= allowed and max(nums) > 0:
                cols.append(c)
        if cols:
            found.append((student_like, r, cols))
    # A heading row beats any student row; then the most columns, then the earliest.
    pool = [f for f in found if not f[0]] or found
    if not pool:
        return None, []
    _, best, best_cols = max(pool, key=lambda f: (len(f[2]), -f[1]))
    return best, best_cols


def _truthy(v) -> bool:
    return not NO_RE.match(_text(v))


def parse_generic(grid: list[list], sheet: str, sheet_names: list[str],
                  component: str = "") -> ParsedSheet:
    grid = _pad(grid)
    max_row, cols = _find_max_row(grid)
    if max_row is None:
        raise SheetFormatError(
            f"Sheet '{sheet}': no max-marks row was found (a row of maximum marks "
            "above the student rows)."
        )

    def head(c: int) -> list[str]:
        return [_text(grid[r][c]) for r in range(max_row) if _text(grid[r][c])]

    issues: list[Issue] = []
    ignored: list[dict] = []

    # Leave out totals / converted columns, unless they are the only marks (a terminal total).
    marks_cols = [c for c in cols if not any(SKIP_HEAD_RE.search(h) for h in head(c))]
    for c in cols:
        if c not in marks_cols and marks_cols:
            ignored.append({"from": col_letter(c), "label": " / ".join(head(c)),
                            "reason": "Total or computed column - not read as marks"})
    if not marks_cols:
        marks_cols = cols

    # Component labels inside the sheet (merged header cells are carried right).
    comp_row = None
    for r in range(max_row):
        if sum(1 for c in marks_cols if COMPONENT_RE.match(_text(grid[r][c]))) >= 1:
            comp_row = r
            break

    questions: list[Question] = []
    current = ""
    no_co = []
    for c in marks_cols:
        if comp_row is not None:
            # carry the last label seen to the left (merged cells)
            for cc in range(c, -1, -1):
                t = _text(grid[comp_row][cc])
                if t:
                    current = t
                    break
        label = current if comp_row is not None else (component or "Marks")
        co = None
        for h in head(c):
            m = CO_ANY_RE.search(h)
            if m:
                co = int(m.group(1))
                break
        if co is None:
            no_co.append(col_letter(c))
        mx = _to_float(grid[max_row][c])
        questions.append(Question(c, col_letter(c), label, co, mx))
    if no_co:
        issues.append(Issue("info", "No CO given in the file for column(s) "
                                    + ", ".join(no_co) + ". Pick the CO for each question below."))

    # Columns by heading (any wording), with a fallback to the data itself.
    first_q = marks_cols[0]
    labels = {c: " ".join(head(c)) for c in range(len(grid[0]) if grid else 0)}
    reg_col = next((c for c in range(first_q) if REG_HEAD_RE.search(labels[c])), None)
    name_col = next((c for c in range(first_q) if NAME_HEAD_RE.search(labels[c])
                     and not REG_HEAD_RE.search(labels[c])), None)
    abs_col = next((c for c in labels if ABS_HEAD_RE.search(labels[c])), None)
    inel_col = next((c for c in labels if INELIGIBLE_HEAD_RE.search(labels[c])), None)
    data_start = max_row + 1
    sample = grid[data_start:data_start + 10]
    if reg_col is None or name_col is None:
        left = [c for c in range(first_q) if c not in (abs_col, inel_col)
                and any(_text(r[c]) for r in sample)]
        if reg_col is None and left:
            reg_col = left[0]
        if name_col is None:
            name_col = next((c for c in left if c != reg_col
                             and any(_text(r[c]) and _to_float(r[c]) is None for r in sample)), None)

    regs, names, rows, mark_rows, absent_rows, removed_rows = [], [], [], [], [], []
    absent_students, ineligible = [], []
    over_max = invalid = 0
    for r in range(data_start, len(grid)):
        row = grid[r]
        reg = _text(row[reg_col]) if reg_col is not None else ""
        name = _text(row[name_col]) if name_col is not None else ""
        cells = [row[q.col] for q in questions]
        if not reg and not name and all(_text(v) == "" for v in cells):
            break
        is_abs = abs_col is not None and _truthy(row[abs_col])
        is_inel = inel_col is not None and _truthy(row[inel_col])
        vals, absent = [], []
        for q, v in zip(questions, cells):
            t = _text(v)
            if is_abs or t == "" or ABSENT_RE.match(t):
                vals.append(np.nan)
                absent.append(True)
                continue
            f = _to_float(v)
            absent.append(False)
            if f is None:
                invalid += 1
                if invalid <= MAX_LISTED_ISSUES:
                    issues.append(Issue("error", f"Not a number: '{t}'", cell_ref(r, q.col)))
                vals.append(np.nan)
                continue
            if f < 0:
                issues.append(Issue("error", f"Negative mark {f:g}", cell_ref(r, q.col)))
            elif q.max is not None and f > q.max:
                over_max += 1
                if over_max <= MAX_LISTED_ISSUES:
                    issues.append(Issue("error", f"Mark {f:g} is above max {q.max:g}", cell_ref(r, q.col)))
            vals.append(f)
        regs.append(reg or str(len(regs) + 1))
        names.append(name)
        rows.append(r)
        mark_rows.append(vals)
        absent_rows.append(absent)
        removed_rows.append(is_inel or any(REMOVED_RE.match(_text(v)) for v in cells))
        if is_abs:
            absent_students.append(name or reg)
        if is_inel:
            ineligible.append(name or reg)

    if not rows:
        raise SheetFormatError(f"Sheet '{sheet}': no student rows below the max-marks row.")
    if over_max > MAX_LISTED_ISSUES:
        issues.append(Issue("error", f"{over_max - MAX_LISTED_ISSUES} more marks above max not listed"))
    if invalid > MAX_LISTED_ISSUES:
        issues.append(Issue("error", f"{invalid - MAX_LISTED_ISSUES} more non-numeric cells not listed"))
    if absent_students:
        issues.append(Issue("info", "Marked absent (counted as 0): " + ", ".join(absent_students)))
    if ineligible:
        issues.append(Issue("info", "Marked ineligible, removed from the class: " + ", ".join(ineligible)))

    marks = np.array(mark_rows, dtype=float)
    absent_arr = np.array(absent_rows, dtype=bool)
    removed = np.array(removed_rows, dtype=bool)
    blank = int((absent_arr[~removed].any(axis=1)).sum()) - len(absent_students)
    if blank > 0:
        issues.append(Issue("warning", f"{blank} student(s) have blank or AB marks (counted as 0)"))
    seen: dict[str, int] = {}
    for reg, r in zip(regs, rows):
        if reg in seen:
            issues.append(Issue("warning", f"Duplicate Reg No {reg} (rows {seen[reg] + 1} and {r + 1})"))
        else:
            seen[reg] = r

    is_terminal = lambda q: bool(TERMINAL_RE.search(q.component))  # noqa: E731
    ca = [i for i, q in enumerate(questions) if not is_terminal(q)]
    te = [i for i, q in enumerate(questions) if is_terminal(q)]
    term_marks = marks[:, te] if te else None
    term_absent = absent_arr[:, te] if te else None
    return ParsedSheet(
        sheet=sheet, sheet_names=sheet_names, component_row=comp_row, co_row=-1,
        max_row=max_row, reg_col=reg_col, name_col=name_col,
        questions=[questions[i] for i in ca], regs=regs, names=names, rows=rows,
        marks=marks[:, ca], absent=absent_arr[:, ca], issues=issues, ignored=ignored,
        terminal_questions=[questions[i] for i in te], terminal_marks=term_marks,
        terminal_absent=term_absent, removed=removed,
    )


def parse_workbook(data: bytes, sheet: str | None = None, component: str = "") -> ParsedSheet:
    """Read one sheet. Sheets with a CO header row use the department layout;
    any other sheet (e.g. a CAMU 'Mark Upload' export) is read by finding the
    max-marks row instead. `component` names the marks when the sheet has no
    component labels of its own (CAT1, A2, Terminal ...)."""
    sheet_names, grids = load_workbook_grids(data)
    if not grids:
        raise SheetFormatError("The workbook has no readable sheets.")
    if sheet is None:
        sheet = pick_sheet(grids)
    if sheet not in grids:
        raise SheetFormatError(f"Sheet '{sheet}' not found.")
    grid = grids[sheet]
    if _find_co_row(grid) is not None:
        return parse_grid(grid, sheet, sheet_names)
    return parse_generic(grid, sheet, sheet_names, component)


def parse_grid(grid: list[list], sheet: str, sheet_names: list[str]) -> ParsedSheet:
    width = max((len(r) for r in grid), default=0)
    grid = [list(r) + [""] * (width - len(r)) for r in grid]

    co_row = _find_co_row(grid)
    if co_row is None:
        raise SheetFormatError(
            f"Sheet '{sheet}' has no CO header row (cells like CO1, CO2 ...)."
        )
    max_row = co_row + 1
    if max_row >= len(grid):
        raise SheetFormatError("The max-marks row below the CO row is missing.")
    comp_row = co_row - 1 if co_row > 0 else None

    issues: list[Issue] = []
    ignored: list[dict] = []
    questions: list[Question] = []

    # --- question columns -------------------------------------------------
    def comp_label(c: int) -> str:
        return _text(grid[comp_row][c]) if comp_row is not None else ""

    def is_question_like(c: int) -> bool:
        co_txt = _text(grid[co_row][c])
        return bool(CO_RE.match(co_txt)) or (
            _to_float(grid[max_row][c]) is not None and comp_label(c) != ""
        )

    start = next((c for c in range(width) if is_question_like(c)), None)
    if start is None:
        raise SheetFormatError("No question columns were found next to the CO row.")

    seen_components: list[str] = []
    current = ""
    empty_run = 0
    for c in range(start, width):
        raw_comp = comp_label(c)
        co_txt = _text(grid[co_row][c])
        mx = _to_float(grid[max_row][c])
        co_m = CO_RE.match(co_txt)

        if raw_comp:
            if STOP_RE.search(raw_comp):
                ignored.append({"from": col_letter(c), "label": raw_comp,
                                "reason": "Computed block - not read as marks"})
                break
            if TERMINAL_RE.search(raw_comp):
                current = raw_comp  # read separately below
                continue
            if raw_comp.upper() in (s.upper() for s in seen_components):
                # Same component label again => a per-CO summary block starts.
                ignored.append({"from": col_letter(c), "label": raw_comp,
                                "reason": "Repeated block (likely per-CO sums) - not read as marks"})
                break
            seen_components.append(raw_comp)
            current = raw_comp

        if TERMINAL_RE.search(current):
            continue

        if not co_m and mx is None:
            empty_run += 1
            if empty_run >= 2:
                break
            continue
        empty_run = 0

        co = int(co_m.group(1)) if co_m else None
        if co_m and "0" == co_txt.replace(" ", "").upper()[1]:
            issues.append(Issue("info", f"Read '{co_txt}' as CO{co}", cell_ref(co_row, c)))
        if co_txt and not co_m:
            issues.append(Issue("warning", f"Unrecognised CO label '{co_txt}'", cell_ref(co_row, c)))
        if mx is None:
            issues.append(Issue("error", "Max marks missing for this question", cell_ref(max_row, c)))
        elif mx <= 0:
            issues.append(Issue("error", "Max marks must be greater than 0", cell_ref(max_row, c)))
            mx = None
        questions.append(Question(c, col_letter(c), current or "Marks", co, mx))

    if not questions:
        raise SheetFormatError("No question columns were found.")

    # --- Reg No / Name columns ----------------------------------------------
    first_q = questions[0].col
    data_start = max_row + 1
    sample_rows = grid[data_start:data_start + 10]
    left_cols = [c for c in range(first_q)
                 if any(_text(r[c]) for r in sample_rows)]
    reg_col = left_cols[0] if left_cols else None
    name_col = None
    for c in left_cols[1:]:
        if any(_text(r[c]) and _to_float(r[c]) is None for r in sample_rows):
            name_col = c
            break

    # --- student rows ---------------------------------------------------------
    regs, names, rows = [], [], []
    mark_rows, absent_rows, term_rows, term_absent_rows, removed_rows = [], [], [], [], []
    qcols = [q.col for q in questions]
    terminal = _terminal_columns(grid, comp_row, co_row, max_row, width)
    for q in terminal:
        if q.max is None:
            issues.append(Issue("error", "Terminal max marks missing", cell_ref(max_row, q.col)))
    over_max = invalid = 0

    def read(q: Question, v, r: int) -> tuple[float, bool]:
        nonlocal over_max, invalid
        t = _text(v)
        if t == "" or ABSENT_RE.match(t):
            return np.nan, True
        f = _to_float(v)
        if f is None:
            invalid += 1
            if invalid <= MAX_LISTED_ISSUES:
                issues.append(Issue("error", f"Not a number: '{t}'", cell_ref(r, q.col)))
            return np.nan, False
        if f < 0:
            issues.append(Issue("error", f"Negative mark {f:g}", cell_ref(r, q.col)))
        elif q.max is not None and f > q.max:
            over_max += 1
            if over_max <= MAX_LISTED_ISSUES:
                issues.append(Issue("error", f"Mark {f:g} is above max {q.max:g}", cell_ref(r, q.col)))
        return f, False

    for r in range(data_start, len(grid)):
        row = grid[r]
        reg = _text(row[reg_col]) if reg_col is not None else ""
        name = _text(row[name_col]) if name_col is not None else ""
        cells = [row[c] for c in qcols]
        if not reg and not name and all(_text(v) == "" for v in cells):
            break  # first empty row ends the student list
        pairs = [read(q, v, r) for q, v in zip(questions, cells)]
        term_pairs = [read(q, row[q.col], r) for q in terminal]
        regs.append(reg or str(len(regs) + 1))
        names.append(name)
        rows.append(r)
        mark_rows.append([p[0] for p in pairs])
        absent_rows.append([p[1] for p in pairs])
        term_rows.append([p[0] for p in term_pairs])
        term_absent_rows.append([p[1] for p in term_pairs])
        removed_rows.append(any(REMOVED_RE.match(_text(v))
                                for v in cells + [row[q.col] for q in terminal]))

    if not rows:
        raise SheetFormatError("No student rows were found below the max-marks row.")
    if over_max > MAX_LISTED_ISSUES:
        issues.append(Issue("error", f"{over_max - MAX_LISTED_ISSUES} more marks above max not listed"))
    if invalid > MAX_LISTED_ISSUES:
        issues.append(Issue("error", f"{invalid - MAX_LISTED_ISSUES} more non-numeric cells not listed"))

    marks = np.array(mark_rows, dtype=float)
    absent_arr = np.array(absent_rows, dtype=bool)
    removed = np.array(removed_rows, dtype=bool)
    if removed.any():
        who = ", ".join(f"{names[i] or regs[i]} (row {rows[i] + 1})" for i in np.flatnonzero(removed))
        issues.append(Issue("info", f"Removed from class (NA), not counted: {who}"))

    blank_count = int(absent_arr[~removed].sum())
    if blank_count:
        affected = int(absent_arr[~removed].any(axis=1).sum())
        issues.append(Issue("warning", f"{blank_count} blank or absent (AB) cells across "
                                       f"{affected} student(s)"))

    term_marks = term_absent = None
    if terminal:
        term_marks = np.array(term_rows, dtype=float)
        term_absent = np.array(term_absent_rows, dtype=bool)
        missing = np.flatnonzero(term_absent.any(axis=1) & ~removed)
        if len(missing):
            shown = ", ".join(f"{names[i] or regs[i]} (row {rows[i] + 1})" for i in missing[:5])
            more = f" and {len(missing) - 5} more" if len(missing) > 5 else ""
            issues.append(Issue("warning", f"No terminal mark for {len(missing)} student(s): {shown}{more}"))

    seen: dict[str, int] = {}
    for reg, r in zip(regs, rows):
        if reg in seen:
            issues.append(Issue("warning", f"Duplicate Reg No {reg} (rows {seen[reg] + 1} and {r + 1})",
                                cell_ref(r, reg_col or 0)))
        else:
            seen[reg] = r

    untagged = [q.letter for q in questions if q.co is None]
    if untagged:
        issues.append(Issue("info", "Columns without a CO tag (choose how they count): "
                                    + ", ".join(untagged)))

    sheet_ep, sheet_ela = _find_targets(grid, rows[-1] + 1)

    return ParsedSheet(
        sheet=sheet, sheet_names=sheet_names, component_row=comp_row, co_row=co_row,
        max_row=max_row, reg_col=reg_col, name_col=name_col, questions=questions,
        regs=regs, names=names, rows=rows, marks=marks, absent=absent_arr,
        issues=issues, ignored=ignored, terminal_questions=terminal,
        terminal_marks=term_marks, terminal_absent=term_absent,
        sheet_ep=sheet_ep, sheet_ela=sheet_ela, removed=removed,
    )
