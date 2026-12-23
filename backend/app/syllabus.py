"""Read course details from a TCE syllabus PDF.

The browser extracts the PDF's text with pdf.js and passes, for every page, a
list of text pieces with their position: [text, x, y, width, height] (y grows
upwards, as in PDF). This module puts the pieces back into words and lines and
reads, for every course in the PDF:

  - code, name, category, L / T / P / credit
  - course type (Theory, TCP, Practical, Audit)
  - CO table: TCE proficiency scale, Expected Proficiency %, Expected Attainment Level %
  - Assessment Pattern: % of each component (CAT1, Assignment 1, ...) per CO
  - Course Designers (names only)
  - semester and CA / terminal marks, when the PDF has the department's
    'Courses of study' and 'Scheme of examinations' pages (the full book)

A single-course PDF and the full department book both work.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field

CODE_RE = re.compile(r"^\d{2}[A-Z]{2,4}[A-Z0-9]{2,3}$")
CO_RE = re.compile(r"^CO\s*(\d{1,2})$", re.I)
INT_RE = re.compile(r"^\d{1,3}$")
NUM_RE = re.compile(r"^\d{1,3}(\.\d+)?$")
SEMESTERS = ["FIRST", "SECOND", "THIRD", "FOURTH", "FIFTH", "SIXTH", "SEVENTH", "EIGHTH"]


@dataclass
class Tok:
    text: str
    x: float
    x2: float
    y: float

    @property
    def mid(self) -> float:
        return (self.x + self.x2) / 2


@dataclass
class Course:
    code: str
    name: str = ""
    category: str = ""
    ltpc: list[float | None] = field(default_factory=lambda: [None, None, None, None])
    course_type: str = ""
    semester: str = ""
    ca_weight: int | None = None
    cos: list[dict] = field(default_factory=list)
    pattern: dict[str, dict[str, float]] = field(default_factory=dict)
    designers: list[str] = field(default_factory=list)
    page: int = 0
    notes: list[str] = field(default_factory=list)


# ---------------------------------------------------------------- text layout
def _tokens(items: list) -> list[Tok]:
    """Join pieces that touch into words; keep a gap as a word break."""
    raw = sorted((it for it in items if str(it[0]).strip()), key=lambda it: (-round(it[2]), it[1]))
    out: list[Tok] = []
    for text, x, y, w, *_ in raw:
        text = str(text)
        if out and abs(out[-1].y - y) < 1.5 and -1.5 <= x - out[-1].x2 < 1.2 and not text.startswith(" "):
            out[-1].text += text
            out[-1].x2 = x + w
            continue
        for part, (px, pw) in _split(text, x, w):
            out.append(Tok(part, px, px + pw, y))
    return out


def _split(text: str, x: float, w: float):
    """A piece with spaces becomes several words; positions are spread by length."""
    parts = text.split()
    if len(parts) <= 1:
        return [(text.strip(), (x, w))]
    per = w / max(len(text), 1)
    res, pos = [], 0
    for p in parts:
        i = text.index(p, pos)
        res.append((p, (x + i * per, len(p) * per)))
        pos = i + len(p)
    return res


def _lines(toks: list[Tok], tol: float = 3.5) -> list[list[Tok]]:
    lines: list[list[Tok]] = []
    for t in sorted(toks, key=lambda t: -t.y):
        if lines and abs(lines[-1][0].y - t.y) <= tol:
            lines[-1].append(t)
        else:
            lines.append([t])
    return [sorted(line, key=lambda t: t.x) for line in lines]


def _text(line: list[Tok]) -> str:
    return " ".join(t.text for t in line)


def _num(s: str) -> float | None:
    s = s.strip().rstrip("%")
    return float(s) if NUM_RE.match(s) else None


# ---------------------------------------------------------------- one course
_TO_DIGIT = str.maketrans("OoIlSBZ", "0011582")
_TO_LETTER = str.maketrans("01582746", "OISBZTAG")


_SEMESTERS = ["First", "Second", "Third", "Fourth", "Fifth", "Sixth", "Seventh", "Eighth"]


def _repair_code(text: str) -> str | None:
    """Text recognition mixes up look-alike characters (22IT260 -> 221T260, 2217260). Put them back by the code's shape:
    two digits, two letters, then three letters or digits."""
    if re.fullmatch(r"\d\dT\d{3}", text):  # the I of IT dropped: 22T330
        return text[:2] + "I" + text[2:]
    if len(text) != 7 or CODE_RE.match(text) or not any(ch.isdigit() for ch in text[:2]):
        return None
    fixed = text[:2].translate(_TO_DIGIT) + text[2:4].replace("l", "I").upper().translate(_TO_LETTER) + text[4:].upper()
    return fixed if CODE_RE.match(fixed) else None


def _title(page: list[Tok], lines: list[list[Tok]]) -> Course | None:
    """The boxed title: code, name, 'Category L T P Credit' and the values below."""
    cat = next((t for t in page if t.text.lower().startswith("catego")), None)  # OCR may split "Category"
    if cat is None:
        return None
    near = [t for t in page if abs(t.y - cat.y) < 45 and t.x < cat.x]
    codes = [t for t in near if CODE_RE.match(t.text) or _repair_code(t.text)]
    if not codes:
        return None
    code = min(codes, key=lambda t: abs(t.y - cat.y))
    c = Course(re.sub(r"O$", "0", _repair_code(code.text) or code.text))  # codes end in a digit: 22ITPC0
    name = [t for t in page if code.x2 < t.x < cat.x - 4 and abs(t.y - code.y) < 30 and not re.match(r"(?i)catego|gory$", t.text)]
    c.name = re.sub(r"\s+,", ",", " ".join(_text(ln) for ln in _lines(name)))
    c.name = re.sub(r"\s+", " ", re.sub(r"[|©\[\]_]+", " ", c.name)).strip(" .,:;")  # box borders read as characters
    below = [[t for t in ln if t.x >= cat.x - 15] for ln in lines if 4 < cat.y - ln[0].y < 40]
    below = [ln for ln in below if ln]
    if below:
        vals = below[0]
        cat_vals = [t for t in vals if not re.match(r"^\d+(\.\d+)?$|(?i:gory)$", t.text)]
        c.category = re.sub(r"[^A-Za-z]", "", "".join(t.text for t in cat_vals)).upper()
        nums = [t for t in vals if re.match(r"^\d+(\.\d+)?$", t.text)]
        # L, T, P, Credit headers (L is sometimes missing from the text): take the last four numbers.
        if len(nums) >= 4:
            c.ltpc = [float(t.text) for t in nums[-4:]]
        elif len(digits := "".join(t.text for t in nums)) == 4 and digits.isdigit():  # scan glued "1 0" into "10"
            c.ltpc = [float(d) for d in digits]
    return c


def _nearest(labels: list[tuple[int, float]], y: float, limit: float) -> int | None:
    best = min(labels, key=lambda kv: abs(kv[1] - y), default=None)
    return best[0] if best and abs(best[1] - y) <= limit else None


def _row_above(labels: list[tuple[int, float]], y: float, slack: float = 8, span: float = 70) -> int | None:
    """The CO row a cell belongs to: the nearest label at or above it (cells may sit a few points higher)."""
    above = [kv for kv in labels if kv[1] >= y - slack and kv[1] - y <= span]
    return min(above, key=lambda kv: kv[1])[0] if above else None


def _co_table(lines: list[list[Tok]], c: Course, state: dict) -> None:
    """CO rows under the 'Expected Proficiency / Expected Attainment Level' heads.

    A CO statement can wrap over several lines and the TPS / EP / ELA cells may sit
    a little above or below the 'COn' label, so every value goes to the nearest label.
    """
    head = None
    for i, ln in enumerate(lines):
        exp = [t for t in ln if t.text.lower().startswith("expected")]
        if len(exp) >= 2:
            nxt = " ".join(_text(l2) for l2 in lines[i + 1:i + 3]).lower()
            if "proficien" in nxt and "attainm" in nxt:
                state["ep_x"], state["ela_x"] = exp[0].x, exp[1].x
                head = i + 3
                break
    if "ep_x" not in state or state.get("done"):
        return
    ep_x, ela_x = state["ep_x"], state["ela_x"]
    mid = (ep_x + ela_x) / 2
    body: list[list[Tok]] = []
    for ln in lines[head or 0:]:
        s = _text(ln).lower()
        if body and (s.startswith(("mapping", "assessment", "s- strong", "s-strong", "preamble"))
                     or "programme outcome" in s):
            state["done"] = True
            break
        body.append(ln)
    labels = [(int(CO_RE.match(ln[0].text).group(1)), ln[0].y) for ln in body
              if CO_RE.match(ln[0].text) and ln[0].x < ep_x - 150]
    if not labels:
        return
    found: dict[int, dict] = {co: {"co": co, "tps": None, "ep": None, "ela": None, "ep_grade": None, "_d": {}}
                              for co, _ in labels}
    for ln in body:
        for t in ln:
            co = _row_above(labels, t.y)
            if co is None:
                continue
            d = found[co]
            dist = abs(dict(labels)[co] - t.y)
            if m := re.match(r"^TPS\s*(\d)$", t.text, re.I):
                key, val = "tps", int(m.group(1))
            elif (v := _num(t.text)) is not None and ep_x - 35 <= t.x < mid:
                key, val = "ep", v
            elif (v := _num(t.text)) is not None and mid <= t.x < ela_x + 90:
                key, val = "ela", v
            elif re.match(r"^[A-E]$", t.text) and ep_x - 35 <= t.x < mid:
                key, val = "ep_grade", t.text  # some syllabi give EP as a grade, not a %
            else:
                continue
            if d[key] is None or dist < d["_d"][key]:
                d[key], d["_d"][key] = val, dist
    have = {d["co"] for d in c.cos}
    for co, _ in labels:
        d = found[co]
        d.pop("_d")
        if co not in have and (d["ep"] is not None or d["ela"] is not None or d["ep_grade"]):
            c.cos.append(d)
            have.add(co)


def _component(text: str) -> str:
    t = text.upper()
    if "TERMINAL" in t:
        return "Terminal"
    if re.search(r"RECORD|MODEL|\bLAB", t):
        return "Lab"
    if m := re.search(r"(?:CAT|TEST)\s*-?\s*([12])", t):
        return f"CAT{m.group(1)}"
    if m := re.search(r"ASSIGN\w*\s*-?\s*([12])", t):
        return f"A{m.group(1)}"
    if re.search(r"ASSIGN", t):
        return "A"
    return re.sub(r"\s+", " ", text.strip())[:30]


def _counts_up(s: str) -> bool:
    """'12', '456123': digits 1-6 where each is one more than the last or starts again at 1."""
    return len(s) > 1 and set(s) <= set("123456") and all(int(b) in (int(a) + 1, 1) for a, b in zip(s, s[1:]))


def _tps_digits(ln: list[Tok]) -> list[Tok]:
    """A scanned TPS row can come out glued ('456123') or with one misread digit ('1 2 8'). Split glued digits into
    one token each and fix a lone misread digit when the rest of the row counts up. Text PDFs are unchanged."""
    if any(t.text in ("10", "11") for t in ln):  # the PO header row (1 … 12), never a TPS row
        return ln
    out: list[Tok] = []
    for t in ln:
        if _counts_up(t.text):
            per = (t.x2 - t.x) / len(t.text)
            out += [Tok(ch, t.x + k * per, t.x + (k + 1) * per, t.y) for k, ch in enumerate(t.text)]
        else:
            out.append(t)
    digits = [t for t in out if re.fullmatch(r"\d", t.text)]
    if len(digits) < 6 or digits[0].text != "1":
        return out
    expect, bad = [], 0
    for k, t in enumerate(digits):
        n = int(t.text)
        want = n if n == 1 or k == 0 else int(expect[-1]) + 1
        bad += n != want
        expect.append(str(want))
    if 0 < bad <= len(digits) // 6:
        for t, e in zip(digits, expect):
            t.text = e
    return out


def _pattern(lines: list[list[Tok]], c: Course) -> bool:
    """Assessment pattern: a 'TPS' row of 1..n under each component, then one row per CO."""
    small = lambda t: INT_RE.match(t.text) and 1 <= int(t.text) <= 6  # noqa: E731
    for i, ln in enumerate(lines):
        ln = _tps_digits(ln)
        # Scans read each cell on its own, so one TPS row can come out as two lines a few points apart.
        nxt = lines[i + 1] if i + 1 < len(lines) else []
        if nxt and 0 < ln[0].y - nxt[0].y < 9 and sum(map(bool, map(small, nxt))) >= max(3, len(nxt) - 1):
            ln = sorted(ln + nxt, key=lambda t: t.x)
        ints = [t for t in ln if small(t)]
        if len(ints) < 4 or len(ints) < len(ln) - 3:
            continue
        runs: list[list[Tok]] = []  # 1, 2, 3 ... then back to 1: one run per component
        for t in ints:
            if not runs or int(t.text) <= int(runs[-1][-1].text):
                runs.append([t])
            else:
                runs[-1].append(t)
        if len(runs) < 2 or any(int(r[0].text) != 1 for r in runs):
            continue
        cuts = [(runs[k][-1].x2 + runs[k + 1][0].x) / 2 for k in range(len(runs) - 1)]
        lo0 = runs[0][0].x - 25
        bounds = list(zip([lo0, *cuts], [*cuts, 10_000]))
        top = ln[0].y
        header = [t for l2 in lines[max(0, i - 10):i] for t in l2 if 0 < t.y - top < 60]
        names = []
        for lo, hi in bounds:
            ws = [t for t in header if lo <= t.mid < hi]
            names.append(_component(" ".join(t.text for t in sorted(ws, key=lambda t: (-t.y, t.x)))))
        body: list[list[Tok]] = []
        for l2 in lines[i + 1:i + 40]:
            s = _text(l2)
            if s.upper().startswith("TOTAL"):
                break
            if body and not CO_RE.match(l2[0].text) and re.match(r"^[A-Za-z*]{3,}", s) \
                    and l2[0].x < lo0:
                break
            body.append(l2)
        labels = [(int(CO_RE.match(l2[0].text).group(1)), l2[0].y) for l2 in body if CO_RE.match(l2[0].text)]
        if not labels:
            continue
        result: dict[str, dict[str, float]] = {}
        for l2 in body:
            for t in l2:
                v = _num(t.text)
                if v is None or t.x < lo0:
                    continue
                co = _nearest(labels, t.y, 6)
                if co is None:
                    continue
                for (lo, hi), n in zip(bounds, names):
                    if lo <= t.mid < hi:
                        result.setdefault(n, {})
                        result[n][str(co)] = result[n].get(str(co), 0) + v
        for n, per_co in result.items():
            tot = sum(per_co.values())
            if 99 <= tot <= 101 and n in ("CAT1", "CAT2", "A1", "A2", "Terminal", "Lab"):
                c.pattern[n] = per_co
            else:
                c.notes.append(f"Assessment pattern column '{n}' adds up to {tot:g}, not 100 – not used.")
        return True
    return False


def _designers(lines: list[list[Tok]], start: int) -> list[str]:
    out: list[str] = []
    for ln in lines[start:]:
        s = _text(ln)
        # "1. Dr. X, Professor, ..."; scans often lose the "1." and some books never number them
        if re.match(r"^\d{1,2}\s*(\.|\s)|(Dr|Mr|Ms|Mrs)\.", s) or re.search(r"@|(?i:prof)", s):
            name = re.sub(r"^[\d.\s]*", "", s).split(",")[0].strip()
            name = re.sub(r"\s+\S+@\S+$", "", name).strip()
            name = re.sub(r"(?<=[a-z]) (?=[a-z]{1,2}\b)", "", name)  # OCR splits words: "Senthilkum ar"
            if name and not re.search(r"@|(?i:prof)", name) and name not in out:
                out.append(name)
        elif out and (CODE_RE.match(ln[0].text) or s.lower().startswith(("category", "course"))):
            break
    return out


def _course_type(c: Course, listed: str) -> str:
    if listed:
        return listed
    if c.category.upper() in ("AC", "MC") or c.category.upper().startswith("AUDIT"):
        return "audit"
    L, _, P, _ = c.ltpc
    if L is None or P is None:
        return ""
    if P == 0:
        return "theory"
    if L == 0:
        return "practical"
    return "tcp"


# ---------------------------------------------------------------- whole document
def _listing(pages_lines: list[list[list[Tok]]]):
    """'Courses of study' and 'Scheme of examinations' pages of the full book."""
    sem: dict[str, str] = {}
    kind: dict[str, str] = {}
    weight: dict[str, int] = {}
    for lines in pages_lines:
        full = " ".join(_text(ln) for ln in lines).upper()
        if "COURSES OF STUDY" not in full and "SCHEME OF EXAMINATION" not in full:
            continue
        current_sem, current_kind = "", ""
        for ln in lines:
            s = _text(ln).upper().strip()
            if m := re.match(r"^(%s)\s+SEMESTER" % "|".join(SEMESTERS), s):
                current_sem = m.group(1).title()
            if re.match(r"^THEORY CUM PRACTICAL", s):
                current_kind = "tcp"
            elif re.match(r"^THEORY\b", s):
                current_kind = "theory"
            elif re.match(r"^PRACTICAL", s):
                current_kind = "practical"
            elif re.match(r"^AUDIT", s):
                current_kind = "audit"
            for k, t in enumerate(ln):
                if not CODE_RE.match(t.text):
                    continue
                if current_sem:
                    sem.setdefault(t.text, current_sem)
                if current_kind:
                    kind.setdefault(t.text, current_kind)
                if "SCHEME OF EXAMINATION" in full:
                    nums = [int(x.text) for x in ln[k + 1:] if INT_RE.match(x.text)]
                    for j in range(len(nums) - 2):
                        if nums[j] + nums[j + 1] == 100 and nums[j + 2] == 100 and nums[j] > 0:
                            weight[t.text] = nums[j]
                            break
    return sem, kind, weight


def parse_syllabus(pages: list[list]) -> dict:
    page_toks = [_tokens(p) for p in pages]
    page_lines = [_lines(t) for t in page_toks]
    sem, kind, weight = _listing(page_lines)

    courses: list[Course] = []
    state: dict = {}
    pattern_done = False
    for pi, (toks, lines) in enumerate(zip(page_toks, page_lines)):
        title = _title(toks, lines)
        if title is not None:
            title.page = pi + 1
            courses.append(title)
            state = {}
            pattern_done = False
        if not courses:
            continue
        c = courses[-1]
        _co_table(lines, c, state)
        if not pattern_done and any("assessment pattern" in _text(ln).lower() for ln in lines) or (
                not pattern_done and c.cos and not c.pattern):
            pattern_done = _pattern(lines, c)
        for li, ln in enumerate(lines):
            if re.match(r"\W*(course )?designers?\b", _text(ln).lower()):
                c.designers = _designers(lines, li + 1)

    out = []
    for c in courses:
        c.cos.sort(key=lambda d: d["co"])
        # Not listed (a single-course PDF): the code's first digit is the semester (22IT260 -> Second)
        m = re.match(r"\d\d[A-Z]{2}([1-8])\d\d$", c.code)
        c.semester = sem.get(c.code) or (_SEMESTERS[int(m[1]) - 1] if m else "")
        c.course_type = _course_type(c, kind.get(c.code, ""))
        c.ca_weight = weight.get(c.code)
        if not c.cos:
            c.notes.append("Course outcome table (EP / ELA) not found.")
        elif any(d["ep_grade"] for d in c.cos):
            c.notes.append("EP is given as a grade (" + ", ".join(sorted({d["ep_grade"] for d in c.cos if d["ep_grade"]}))
                           + ") in the PDF, not a % – enter EP yourself.")
        if c.cos and any((d["ep"] is None and not d["ep_grade"]) or d["ela"] is None for d in c.cos):
            c.notes.append("Some COs have no EP or ELA in the PDF.")
        if not c.pattern:
            c.notes.append("Assessment pattern not found.")
        if not c.designers:
            c.notes.append("Course designers not found.")
        out.append({
            "code": c.code, "name": c.name, "category": c.category,
            "ltpc": c.ltpc, "course_type": c.course_type, "semester": c.semester,
            "ca_weight": c.ca_weight, "cos": c.cos, "pattern": c.pattern,
            "designers": c.designers, "page": c.page, "notes": c.notes,
        })
    return {"pages": len(pages), "courses": out}
