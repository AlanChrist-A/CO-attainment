"""Entry point when the calculation runs in the browser (Pyodide on Netlify)."""

from __future__ import annotations

import json

from pydantic import ValidationError
from pyodide.ffi import to_js

from .engine import Settings, compute
from .parser import SheetFormatError, parse_workbook
from .serialize import analysis_json, result_json, theory_analysis_json
from .syllabus import parse_syllabus
from .theory import FileIn, build_workbook, merge_files
from .writer import build_output


def _guard(fn):
    try:
        return fn()
    except ValidationError as exc:
        return json.dumps({"error": f"Invalid settings: {exc.errors()[0]['msg']}"})
    except (SheetFormatError, ValueError) as exc:
        return json.dumps({"error": str(exc)})


def call(kind: str, buffer, sheet: str, settings_json: str = "{}"):
    """TCP: one workbook. Returns a JSON string, or a Uint8Array for an Excel export."""
    data = bytes(buffer.to_py())

    def run():
        parsed = parse_workbook(data, sheet or None)
        if kind == "analyze":
            return json.dumps(analysis_json(parsed))
        settings = Settings(**json.loads(settings_json or "{}"))
        result = compute(parsed, settings)
        if kind == "compute":
            return json.dumps(result_json(parsed, settings, result))
        return to_js(build_output(data, parsed, settings, result))

    return _guard(run)


def call_theory(kind: str, buffers, files_json: str, settings_json: str = "{}"):
    """Theory: one or more files (CAT1, CAT2, A1, A2, Terminal, or one combined workbook)."""
    meta = json.loads(files_json or "[]")
    blobs = [bytes(b.to_py()) for b in buffers]

    def run():
        files = [FileIn(m["name"], d, m.get("sheet", ""), m.get("component", ""))
                 for m, d in zip(meta, blobs)]
        merged = merge_files(files)
        if kind == "analyze":
            return json.dumps(theory_analysis_json(merged))
        settings = Settings(**json.loads(settings_json or "{}"))
        result = compute(merged.parsed, settings)
        if kind == "compute":
            return json.dumps(result_json(merged.parsed, settings, result))
        book = build_workbook(files, merged, settings)
        return to_js(build_output(book, merged.parsed, settings, result))

    return _guard(run)


def call_syllabus(pages_json: str):
    """Syllabus PDF: text pieces with positions, per page (extracted by pdf.js)."""
    return _guard(lambda: json.dumps(parse_syllabus(json.loads(pages_json))))
