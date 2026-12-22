#!/usr/bin/env python3
"""
dv_metadata.py — Dataverse metadata as code
===========================================

Reads a model described in ``*.dv.metadata.yaml`` files::

    dataverse/metadata/
    ├── _meta.dv.metadata.yaml          # publisher, solution, locale
    ├── choices.dv.metadata.yaml        # global Choices
    └── tables/<key>.dv.metadata.yaml   # one table per file

and reconciles it with a Dataverse **dev** environment, Terraform style:

    doctor              check tooling, az session, dev guard, solution
    validate <path>     offline structural + semantic validation
    plan <model-dir>    read-only diff: create / update / blocked / unmanaged
    apply <model-dir> --plan-file <f>
                        execute exactly the saved plan (aborts if stale)

Never deletes anything. Components present on the server but absent from the
model are reported as "unmanaged" and left untouched.

Authentication: Azure CLI token (``az login``). Target: the dev environment given
by ``--env-url/--stage/--tenant``, else the ``DATAVERSE_URL/ENVIRONMENT_STAGE/TENANT_ID``
environment variables, else ``<repo-root>/.env.dev``. The script refuses to run
unless the target is declared as stage ``dev`` and holds the target solution as
unmanaged.

Exit codes:
    0  success; plan: the plan is computed, whatever it holds
    1  error, validation failure, guard failure, or refused apply
    With plan --detailed-exitcode (CI): 0 no changes, 1 blocked changes, 2 pending changes.

Do not edit this script per project — edit the model files.
"""
from __future__ import annotations

import argparse
import base64
import datetime as _dt
import email.utils
import hashlib
import importlib.util
import json
import math
import os
import re
import shlex
import shutil
import subprocess
import sys
import time
import traceback
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

try:
    import yaml
except ImportError:  # reported by doctor / validate
    yaml = None

try:
    import jsonschema
except ImportError:
    jsonschema = None

SKILL_DIR = Path(__file__).resolve().parent.parent
SCHEMAS_DIR = SKILL_DIR / "references" / "schemas"
REQUIREMENTS = Path(__file__).resolve().parent / "requirements.txt"

EXT = ".dv.metadata.yaml"
META_FILE = "_meta" + EXT
CHOICES_FILE = "choices" + EXT
TABLES_DIR = "tables"
PLAN_DIR = ".dv-metadata"
PLAN_VERSION = 2
API_VERSION = "v9.2"
# Associates a created/updated solution component with a solution. The documented
# name is MSCRM.SolutionUniqueName — an unknown header (e.g. MSCRM.SolutionName) is
# silently ignored by Dataverse and the component lands outside the solution.
SOLUTION_HEADER = "MSCRM.SolutionUniqueName"
CUSTOM_CHOICE_MIN = 100000000

LOCALE_LCID = {"en": 1033, "fr": 1036, "es": 3082, "de": 1031, "it": 1040, "pt": 2070, "nl": 1043}
BOOL_LABELS = {
    "en": ("Yes", "No"), "fr": ("Oui", "Non"), "es": ("Sí", "No"), "de": ("Ja", "Nein"),
    "it": ("Sì", "No"), "pt": ("Sim", "Não"), "nl": ("Ja", "Nee"),
}

STRING_TYPES = {"text", "email", "url", "phone", "autonumber"}
NUMERIC_TYPES = {"integer", "decimal", "money"}
CHOICE_TYPES = {"choice", "multichoice"}
# Formula columns (Power Fx, SourceType 3): the column type is the formula's result type.
FORMULA_RESULT_TYPES = {"decimal", "integer", "text", "boolean", "datetime", "date", "choice"}
FORMULA_FORBIDDEN = ("primary", "default", "required", "required_level", "format", "target",
                     "cascade", "max_size_kb", "primary_image", "true_label", "false_label")
SOURCE_FORMULA = 3
SOURCE_NAMES = {1: "calculated", 2: "rollup", 3: "formula"}

# Model type -> Web API metadata type
ODATA_TYPE = {
    "text": "StringAttributeMetadata", "email": "StringAttributeMetadata",
    "url": "StringAttributeMetadata", "phone": "StringAttributeMetadata",
    "autonumber": "StringAttributeMetadata", "multiline": "MemoAttributeMetadata",
    "integer": "IntegerAttributeMetadata", "decimal": "DecimalAttributeMetadata",
    "money": "MoneyAttributeMetadata", "boolean": "BooleanAttributeMetadata",
    "date": "DateTimeAttributeMetadata", "datetime": "DateTimeAttributeMetadata",
    "choice": "PicklistAttributeMetadata", "multichoice": "MultiSelectPicklistAttributeMetadata",
    "lookup": "LookupAttributeMetadata", "file": "FileAttributeMetadata",
    "image": "ImageAttributeMetadata",
}
TYPED_SELECT = {
    "StringAttributeMetadata": "MaxLength,FormatName",
    "MemoAttributeMetadata": "MaxLength",
    "IntegerAttributeMetadata": "MinValue,MaxValue",
    "DecimalAttributeMetadata": "MinValue,MaxValue,Precision",
    "MoneyAttributeMetadata": "MinValue,MaxValue,Precision,PrecisionSource",
    "BooleanAttributeMetadata": "DefaultValue",
    "DateTimeAttributeMetadata": "Format,DateTimeBehavior",
    "PicklistAttributeMetadata": "DefaultFormValue",
    "MultiSelectPicklistAttributeMetadata": "DefaultFormValue",
    "LookupAttributeMetadata": "Targets",
    "FileAttributeMetadata": "MaxSizeInKB",
    "ImageAttributeMetadata": "MaxSizeInKB,IsPrimaryImage",
}
TYPED_EXPAND = {
    "BooleanAttributeMetadata": "OptionSet",
    "PicklistAttributeMetadata": "GlobalOptionSet($select=Name)",
    "MultiSelectPicklistAttributeMetadata": "GlobalOptionSet($select=Name)",
}

REQ_TO_API = {"none": "None", "recommended": "Recommended", "required": "ApplicationRequired"}
REQ_FROM_API = {"None": "none", "Recommended": "recommended",
                "ApplicationRequired": "required", "SystemRequired": "system"}
# Relationship behavior — the actions the maker portal exposes. Merge and RollupView are
# created as NoCascade and never touched on update (Archive is left to the server default).
CASCADE_ACTIONS = ("delete", "assign", "share", "unshare", "reparent")
CASCADE_API_KEY = {a: a.capitalize() for a in CASCADE_ACTIONS}
CASCADE_VALUE_TO_API = {"none": "NoCascade", "all": "Cascade", "active": "Active",
                        "userowned": "UserOwned", "removelink": "RemoveLink", "restrict": "Restrict"}
CASCADE_VALUE_FROM_API = {v: k for k, v in CASCADE_VALUE_TO_API.items()}
CASCADE_PRESETS = {
    "parental": {"delete": "all", "assign": "all", "share": "all", "unshare": "all", "reparent": "all"},
    "referential": {"delete": "removelink", "assign": "none", "share": "none", "unshare": "none",
                    "reparent": "none"},
    "restrict": {"delete": "restrict", "assign": "none", "share": "none", "unshare": "none",
                 "reparent": "none"},
}
ON_DELETE_MIGRATION = {"restrict": "cascade: restrict", "removelink": "cascade: referential",
                       "cascade": "cascade: {delete: all}"}
BEHAVIOR_TO_API = {"userlocal": "UserLocal", "dateonly": "DateOnly",
                   "timezoneindependent": "TimeZoneIndependent"}
BEHAVIOR_FROM_API = {v: k for k, v in BEHAVIOR_TO_API.items()}
PRECISION_SOURCE_TO_API = {"fixed": 0, "pricing": 1, "currency": 2}
PRECISION_SOURCE_FROM_API = {v: k for k, v in PRECISION_SOURCE_TO_API.items()}
BOOL_OPTION_VALUE = {"true_label": 1, "false_label": 0}
LCID_BOOL_LABELS = {LOCALE_LCID[k]: v for k, v in BOOL_LABELS.items()}
# Localizable fields: a string (base language) or a map {LCID: text}.
LABEL_FIELDS = ("label", "label_plural", "description", "true_label", "false_label")
STRING_FORMAT_TO_API = {"text": "Text", "email": "Email", "url": "Url", "phone": "Phone",
                        "autonumber": "Text"}
STRING_FORMAT_FROM_API = {"Text": "text", "Email": "email", "Url": "url", "Phone": "phone"}
TYPE_FROM_API = {
    "MemoType": "multiline", "IntegerType": "integer", "DecimalType": "decimal",
    "MoneyType": "money", "BooleanType": "boolean", "PicklistType": "choice",
    "MultiSelectPicklistType": "multichoice", "LookupType": "lookup",
    "FileType": "file", "ImageType": "image",
}

# Phase order used to sort plan actions.
PHASE = {"choice": 0, "option": 1, "table": 2, "column": 3, "lookup": 4, "formula": 5, "key": 6}


class GuardError(Exception):
    """Raised when the dev-only guard refuses to run."""


class ApiError(Exception):
    def __init__(self, status, code, message, path):
        super().__init__(f"{status} {code or ''} {path}: {message}".strip())
        self.status = status
        self.code = code
        self.message = message


# --------------------------------------------------------------------------- #
# Output
# --------------------------------------------------------------------------- #
_TTY = sys.stdout.isatty() and os.environ.get("NO_COLOR") is None


def _c(code, text):
    return f"\033[{code}m{text}\033[0m" if _TTY else text


def green(t): return _c("92", t)
def yellow(t): return _c("93", t)
def red(t): return _c("91", t)
def grey(t): return _c("90", t)
def bold(t): return _c("1", t)


# --------------------------------------------------------------------------- #
# Model loading
# --------------------------------------------------------------------------- #
def _require_yaml():
    if yaml is None:
        raise SystemExit(f"ERROR: PyYAML is not installed — pip install -r {REQUIREMENTS}")


def load_yaml(path: Path):
    _require_yaml()
    with open(path, "r", encoding="utf-8") as f:
        return yaml.safe_load(f)


def find_model_dir(start: Path):
    """Return the folder holding _meta.dv.metadata.yaml for a dir or file path."""
    p = start.resolve()
    if p.is_file():
        p = p.parent
    for candidate in [p, *p.parents][:4]:
        if (candidate / META_FILE).is_file():
            return candidate
    return None


def table_files(model_dir: Path):
    tdir = model_dir / TABLES_DIR
    return sorted(tdir.glob("*" + EXT)) if tdir.is_dir() else []


def file_key(path: Path):
    return path.name[: -len(EXT)]


def load_model(model_dir: Path):
    meta = load_yaml(model_dir / META_FILE) or {}
    choices = {}
    cpath = model_dir / CHOICES_FILE
    if cpath.is_file():
        choices = (load_yaml(cpath) or {}).get("choices") or {}
    tables = []
    for tf in table_files(model_dir):
        data = load_yaml(tf)
        if isinstance(data, dict):
            tables.append(data)
    localize_model(meta, choices, tables)
    return meta, choices, tables


def used_languages(model):
    """Every LCID the model writes: base, declared languages, and keys used in labels."""
    langs = set(model_languages(model["meta"]))

    def scan(d):
        for f in LABEL_FIELDS:
            if isinstance(d.get(f), dict):
                langs.update(d[f])

    for spec in model["choices"].values():
        scan(spec)
        for o in spec.get("options") or []:
            scan(o)
    for t in model["tables"]:
        scan(t)
        for col in (t.get("columns") or {}).values():
            scan(col or {})
        for k in t.get("keys") or []:
            scan(k)
    return langs


def prefixes(meta):
    """Publisher prefix, and the schema-name prefix that scopes '? unmanaged' reporting."""
    pub = meta.get("publisher") or {}
    prefix = (pub.get("prefix") or "").lower()
    scope = (pub.get("scope") or "").lower() or f"{prefix}_"
    return prefix, scope


def model_lcid(meta):
    return LOCALE_LCID.get((meta.get("locale") or "en").lower(), 1033)


def model_languages(meta):
    """Base LCID first, then the extra languages declared in _meta."""
    base = model_lcid(meta)
    return [base] + [int(l) for l in meta.get("languages") or [] if int(l) != base]


def loc(value, base):
    """Localizable value → {LCID: text}. A plain string is the base language."""
    if value is None:
        return None
    if isinstance(value, dict):
        return {int(k): str(v) for k, v in value.items()}
    return {base: str(value)}


def base_text(value, base):
    """Base-language text of a localizable value (for naming rules and display)."""
    texts = loc(value, base) or {}
    return texts.get(base) or next(iter(texts.values()), "")


def label_change(have, want, base):
    """[before, after] restricted to the declared languages that differ, or None."""
    have, want = loc(have, base) or {}, loc(want, base) or {}
    diff = {l: t for l, t in want.items() if have.get(l) != t}
    if not diff:
        return None
    return [{l: have.get(l) for l in diff}, diff]


def localize_model(meta, choices, tables):
    """Normalise every localizable field of a loaded model to {LCID: text}."""
    base = model_lcid(meta)

    def norm(d):
        for f in LABEL_FIELDS:
            if f in d and d[f] is not None:
                d[f] = loc(d[f], base)

    for spec in choices.values():
        norm(spec)
        for o in spec.get("options") or []:
            norm(o)
    for t in tables:
        norm(t)
        for col in (t.get("columns") or {}).values():
            norm(col or {})
        for k in t.get("keys") or []:
            norm(k)


# --------------------------------------------------------------------------- #
# Validation (offline)
# --------------------------------------------------------------------------- #
class Report:
    def __init__(self):
        self.errors = []
        self.warnings = []

    def error(self, where, msg):
        self.errors.append(f"[{where}] {msg}")

    def warn(self, where, msg):
        self.warnings.append(f"[{where}] {msg}")


def _json_keys(data):
    """YAML allows integer keys (LCIDs); JSON Schema only knows string keys."""
    if isinstance(data, dict):
        return {str(k): _json_keys(v) for k, v in data.items()}
    if isinstance(data, list):
        return [_json_keys(v) for v in data]
    return data


def _structural(report, data, schema_name, where):
    if jsonschema is None:
        report.warn(where, "jsonschema not installed — structural validation skipped")
        return
    with open(SCHEMAS_DIR / schema_name, "r", encoding="utf-8") as f:
        schema = json.load(f)
    validator = jsonschema.Draft7Validator(schema)
    data = _json_keys(data)
    for e in sorted(validator.iter_errors(data), key=lambda e: list(e.absolute_path)):
        field = " > ".join(str(p) for p in e.absolute_path) or "(root)"
        report.error(where, f"{e.message} (at {field})")


def _fx_tokens(text):
    """Power Fx text → [(kind, value)] with kind 'str' (literal), 'name' (identifier), 'ws', 'other'.
    Best effort: "…" strings ("" escapes), '…' quoted names and // /* */ comments are opaque."""
    tokens, i, n = [], 0, len(text or "")
    text = text or ""
    while i < n:
        c = text[i]
        if c in "\"'":
            j = i + 1
            while j < n:
                if text[j] == c:
                    if j + 1 < n and text[j + 1] == c:
                        j += 2
                        continue
                    break
                j += 1
            tokens.append(("str" if c == '"' else "quoted", text[i:j + 1]))
            i = j + 1
        elif text.startswith("//", i) or text.startswith("/*", i):
            end = text.find("\n", i) if text[i + 1] == "/" else text.find("*/", i)
            end = n if end < 0 else end + (0 if text[i + 1] == "/" else 2)
            tokens.append(("ws", " "))
            i = end
        elif c.isspace():
            j = i
            while j < n and text[j].isspace():
                j += 1
            tokens.append(("ws", " "))
            i = j
        elif c.isalpha() or c == "_":
            j = i
            while j < n and (text[j].isalnum() or text[j] == "_"):
                j += 1
            tokens.append(("name", text[i:j]))
            i = j
        else:
            tokens.append(("other", c))
            i += 1
    return tokens


def normalise_formula(text):
    """Formula as compared by the plan: leading '=' dropped, whitespace and newlines
    collapsed to one space outside string literals, comments kept out of the comparison."""
    parts = []
    for kind, value in _fx_tokens(text):
        if kind != "ws" or (parts and parts[-1] != " "):
            parts.append(value)
    out = "".join(parts).strip()
    return out[1:].strip() if out.startswith("=") else out


def formula_refs(text):
    """Identifiers a formula reads on its own row: names that don't follow a '.'
    (a name after '.' is a column of a related table, reached through a lookup)."""
    refs, prev = [], None
    for kind, value in _fx_tokens(text):
        if kind == "ws":
            continue
        if kind == "name" and prev != ".":
            refs.append(value)
        prev = value if kind == "other" else kind
    return refs


def formula_order(columns):
    """Column names with formulas placed after the formulas they read. Raises ValueError on a cycle."""
    lower = {c.lower(): c for c in columns}
    deps = {}
    for cname, col in columns.items():
        col = col or {}
        if col.get("type") == "formula":
            deps[cname] = {lower[r.lower()] for r in formula_refs(col.get("formula"))
                           if r.lower() in lower and r.lower() != cname.lower()
                           and (columns[lower[r.lower()]] or {}).get("type") == "formula"}
    ordered, state = [], {}

    def visit(c, path):
        if state.get(c) == "done":
            return
        if state.get(c) == "visiting":
            raise ValueError(" → ".join(path + [c]))
        state[c] = "visiting"
        for d in sorted(deps.get(c, ()), key=list(columns).index):
            visit(d, path + [c])
        state[c] = "done"
        ordered.append(c)

    for c in columns:
        visit(c, [])
    return ordered


def effective_type(col):
    """The type whose attributes and payload apply: result_type for a formula column."""
    return col.get("result_type") if col.get("type") == "formula" else col.get("type")


APPLICABLE = {
    "max_length": STRING_TYPES | {"multiline"},
    "min": NUMERIC_TYPES, "max": NUMERIC_TYPES, "precision": {"decimal", "money"},
    "behavior": {"datetime"}, "display": {"datetime"}, "format": {"autonumber"},
    "precision_source": {"money"}, "true_label": {"boolean"}, "false_label": {"boolean"},
    "primary_image": {"image"},
    "max_size_kb": {"file", "image"}, "default": {"boolean", "choice"},
    "choice": CHOICE_TYPES, "target": {"lookup"}, "cascade": {"lookup"},
}


def validate_model(model_dir: Path) -> Report:
    r = Report()
    try:
        _check_model(model_dir, r)
    except (AttributeError, KeyError, TypeError, ValueError) as e:
        if not r.errors or isinstance(e, UnicodeError):
            raise
        # A value of the wrong type, already reported by the structural validation.
    return r


def _check_model(model_dir: Path, r: Report):
    meta_path = model_dir / META_FILE
    meta = load_yaml(meta_path)
    if not isinstance(meta, dict):
        r.error(META_FILE, "root must be a YAML mapping")
        return
    _structural(r, meta, "meta.schema.json", META_FILE)
    prefix, scope = prefixes(meta)
    if not prefix:
        return
    if not scope.startswith(prefix + "_"):
        r.error(META_FILE, f"publisher.scope must start with '{prefix}_'")
    base = model_lcid(meta)
    langs = set(model_languages(meta))

    def check_loc(where, field, value, missing):
        """Base language required in a map; missing translations are collected (warning)."""
        if value is None:
            return
        try:
            texts = loc(value, base)
        except (TypeError, ValueError):
            return  # structural validation reports it
        if base not in texts:
            r.error(where, f"'{field}' must include the base language {base}")
        for l in sorted(set(texts) - langs):
            r.warn(where, f"'{field}' uses language {l}, which is not in _meta languages")
        absent = langs - set(texts)
        if absent:
            missing.append(f"{field} [{', '.join(str(l) for l in sorted(absent))}]")

    def report_missing(where, missing):
        if missing:
            r.warn(where, "missing translations: " + "; ".join(missing))

    for f in sorted(model_dir.glob("*" + EXT)):
        if f.name not in (META_FILE, CHOICES_FILE):
            r.warn(f.name, f"unexpected file — only {META_FILE}, {CHOICES_FILE} and {TABLES_DIR}/*{EXT} are read")

    # ── Choices ──────────────────────────────────────────────────────────────
    choice_values = {}
    cpath = model_dir / CHOICES_FILE
    if cpath.is_file():
        cdata = load_yaml(cpath)
        if not isinstance(cdata, dict):
            r.error(CHOICES_FILE, "root must be a YAML mapping")
            cdata = {}
        _structural(r, cdata, "choices.schema.json", CHOICES_FILE)
        for ckey, spec in (cdata.get("choices") or {}).items():
            where = f"{CHOICES_FILE}:{ckey}"
            spec = spec or {}
            missing = []
            check_loc(where, "label", spec.get("label"), missing)
            check_loc(where, "description", spec.get("description"), missing)
            for opt in spec.get("options") or []:
                check_loc(where, f"option {opt.get('value')}", opt.get("label"), missing)
            report_missing(where, missing)
            if ckey.lower() in choice_values:
                r.error(where, "duplicate global Choice (names are case-insensitive)")
            if not ckey.lower().startswith(prefix + "_"):
                r.error(where, f"global Choice must start with the publisher prefix '{prefix}_'")
            values, labels = set(), set()
            for opt in spec.get("options") or []:
                v = opt.get("value")
                if not isinstance(v, int):
                    continue
                if v in values:
                    r.error(where, f"duplicate option value {v}")
                values.add(v)
                if v < CUSTOM_CHOICE_MIN:
                    r.warn(where, f"option value {v} < {CUSTOM_CHOICE_MIN} — custom values start at {CUSTOM_CHOICE_MIN}")
                lab = base_text(opt.get("label"), base).lower()
                if lab in labels:
                    r.warn(where, f"duplicate option label '{base_text(opt.get('label'), base)}'")
                labels.add(lab)
            choice_values[ckey.lower()] = values

    # ── Tables ───────────────────────────────────────────────────────────────
    loaded = []
    seen_tables = set()
    for tf in table_files(model_dir):
        where = f"{TABLES_DIR}/{tf.name}"
        data = load_yaml(tf)
        if not isinstance(data, dict):
            r.error(where, "root must be a YAML mapping")
            continue
        _structural(r, data, "table.schema.json", where)
        key = data.get("key") or ""
        if key != file_key(tf):
            r.error(where, f"'key: {key}' must equal the file name ('{file_key(tf)}{EXT}')")
        if key.lower() in seen_tables:
            r.error(where, f"duplicate table '{key}' (names are case-insensitive)")
        seen_tables.add(key.lower())
        if key and not key.lower().startswith(prefix + "_"):
            r.error(where, f"table must start with the publisher prefix '{prefix}_'")
        loaded.append((where, data))

    for where, t in loaded:
        columns = t.get("columns") or {}
        missing = []
        for f in ("label", "label_plural", "description"):
            check_loc(where, f, t.get(f), missing)
        for cname, col in columns.items():
            for f in ("label", "description", "true_label", "false_label"):
                check_loc(where, f"{cname}.{f}", (col or {}).get(f), missing)
        for k in t.get("keys") or []:
            check_loc(where, f"{k.get('schema_name')}.label", k.get("label"), missing)
        report_missing(where, missing)
        if t.get("ownership") == "org":
            r.warn(where, "ownership: org — requires explicit double confirmation from the user (irreversible)")

        primaries = [c for c, cd in columns.items() if (cd or {}).get("primary")]
        if len(primaries) != 1:
            r.error(where, f"exactly one column must have 'primary: true' (found {len(primaries)})")

        lowered, parentals, primary_images = set(), [], []
        for cname, col in columns.items():
            col = col or {}
            cw = f"{where}:{cname}"
            low = cname.lower()
            ctype = col.get("type") or ""
            if low in lowered:
                r.error(cw, "duplicate column (names are case-insensitive)")
            lowered.add(low)
            if not low.startswith(prefix + "_"):
                r.error(cw, f"column must start with the publisher prefix '{prefix}_'")

            if ctype == "formula":
                rtype = col.get("result_type")
                if not str(col.get("formula") or "").strip():
                    r.error(cw, "a formula column needs a non-empty 'formula'")
                if not rtype:
                    r.error(cw, "a formula column needs 'result_type'")
                elif rtype not in FORMULA_RESULT_TYPES:
                    r.error(cw, f"result_type '{rtype}' is not supported for a formula column "
                                f"({', '.join(sorted(FORMULA_RESULT_TYPES))})")
                for attr in FORMULA_FORBIDDEN:
                    if attr in col:
                        r.error(cw, f"'{attr}' does not apply to a formula column (Dataverse computes the value)")
                for ref in dict.fromkeys(formula_refs(col.get("formula"))):
                    if not ref.lower().startswith(prefix + "_"):
                        continue  # Power Fx function, operator keyword or system column
                    if ref.lower() == low:
                        r.error(cw, f"the formula references its own column '{ref}'")
                    elif ref.lower() not in {c.lower() for c in columns}:
                        r.error(cw, f"the formula references '{ref}', which is not a column of the table")
                    elif ref != ref.lower():
                        r.error(cw, f"the formula must use logical names (lowercase) — write '{ref.lower()}'")
            elif "result_type" in col or "formula" in col:
                r.error(cw, "'result_type' and 'formula' apply only to type 'formula'")
            etype = effective_type(col) or ""
            for attr, types in APPLICABLE.items():
                if attr in col and etype and etype not in types:
                    r.error(cw, f"'{attr}' does not apply to type '{etype}'")
            if col.get("required") is not None and col.get("required_level"):
                r.error(cw, "use either 'required' or 'required_level', not both")
            if col.get("primary") and ctype not in ("text", "autonumber"):
                r.error(cw, "primary column must be of type text or autonumber")
            if col.get("primary") and ctype == "autonumber" and (col.get("required") or col.get("required_level") == "required"):
                r.warn(cw, "an AutoNumber primary column should be optional — the value is generated")
            if etype == "text" and col.get("max_length", 0) > 4000:
                r.error(cw, "text max_length cannot exceed 4000 — use multiline")
            if ctype == "money":
                if "precision" in col and col.get("precision_source", "currency") != "fixed":
                    r.error(cw, "'precision' is ignored unless 'precision_source: fixed'")
                if col.get("precision", 0) > 4:
                    r.error(cw, "money precision cannot exceed 4")
            if col.get("primary_image"):
                primary_images.append(cname)
            if ctype == "datetime" and col.get("behavior") == "dateonly":
                r.warn(cw, "datetime with behavior dateonly — use type: date")

            if etype in CHOICE_TYPES:
                ref = (col.get("choice") or "").lower()
                if ref and ref not in choice_values:
                    r.error(cw, f"'choice: {col.get('choice')}' is not defined in {CHOICES_FILE}")
                elif ref and "default" in col and col["default"] not in choice_values[ref]:
                    r.error(cw, f"default {col['default']} is not an option of {col.get('choice')}")
            if "on_delete" in col:
                hint = ON_DELETE_MIGRATION.get(str(col["on_delete"]).lower(), "cascade: <preset or mapping>")
                r.error(cw, f"'on_delete' was replaced by 'cascade' — use '{hint}'")
            if ctype == "lookup" and col.get("cascade"):
                try:
                    casc = expand_cascade(col["cascade"])
                except (KeyError, TypeError, ValueError):
                    casc = None  # structural validation reports it
                if casc and is_parental(casc):
                    parentals.append(cname)
                    if casc["delete"] == "all":
                        r.warn(cw, "cascade delete wipes child rows — requires explicit confirmation from the user")
                if casc and t.get("ownership") == "org" and any(
                        casc[a] in ("active", "userowned") for a in CASCADE_ACTIONS):
                    r.warn(cw, "cascade active/userowned depends on child row ownership — no effect on an org-owned table")
            if ctype == "lookup":
                target = (col.get("target") or "").lower()
                if target.startswith(prefix + "_") and target not in seen_tables:
                    r.error(cw, f"'target: {col.get('target')}' is not a table of the model")

        try:
            formula_order(columns)
        except ValueError as e:
            r.error(where, f"formula columns depend on each other in a cycle: {e}")

        if len(primary_images) > 1:
            r.error(where, f"a table can have only one primary image — found {', '.join(primary_images)}")
        if len(parentals) > 1:
            r.error(where, "a table can have only one parental relationship (any action cascading all/active/"
                           f"userowned) — found {', '.join(parentals)}")

        for i, k in enumerate(t.get("keys") or []):
            kw = f"{where}:keys[{i}]"
            for kc in k.get("columns") or []:
                if kc.lower() not in lowered:
                    r.error(kw, f"key column '{kc}' is not a column of the table")


def validate_path(path: Path) -> Report:
    model_dir = find_model_dir(path)
    if model_dir is not None:
        return validate_model(model_dir)
    r = Report()
    data = load_yaml(path)
    name = path.name
    if not isinstance(data, dict):
        r.error(name, "root must be a YAML mapping")
        return r
    if "choices" in data:
        _structural(r, data, "choices.schema.json", name)
    elif "key" in data:
        _structural(r, data, "table.schema.json", name)
    elif "publisher" in data:
        _structural(r, data, "meta.schema.json", name)
    else:
        r.error(name, "unrecognised file (not _meta, choices nor table)")
    r.warn(name, f"no {META_FILE} found above this file — cross-file checks skipped")
    return r


# --------------------------------------------------------------------------- #
# Dev-only guard
# --------------------------------------------------------------------------- #
ENV_KEYS = ("DATAVERSE_URL", "ENVIRONMENT_STAGE", "TENANT_ID")
ENV_HELP = ("provide the dev environment with --env-url <url> --stage dev [--tenant <id>], "
            "or the DATAVERSE_URL / ENVIRONMENT_STAGE=dev / TENANT_ID environment variables, "
            "or a <repo-root>/.env.dev file with the same keys")


def find_repo_root(start: Path) -> Path:
    """Nearest folder holding .env.dev or .git; the current directory otherwise."""
    p = start.resolve()
    for candidate in [p, *p.parents]:
        if (candidate / ".env.dev").is_file() or (candidate / ".git").exists():
            return candidate
    return Path.cwd().resolve()


def read_dotenv(path: Path):
    values = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        k = k.strip()
        if k.startswith("export "):
            k = k[7:].strip()
        v = v.strip()
        if " #" in v:
            v = v.split(" #", 1)[0].strip()
        values[k] = v.strip("'\"")
    return values


def _norm_url(u):
    return (u or "").strip().lower().rstrip("/")


def add_env_args(parser):
    g = parser.add_argument_group("dev environment (overrides environment variables and .env.dev)")
    g.add_argument("--env-url", help="Dataverse URL of the dev environment")
    g.add_argument("--stage", help="declared stage of that environment — must be 'dev'")
    g.add_argument("--tenant", help="Entra tenant id used for the az token")


def env_inputs(args):
    return {"url": getattr(args, "env_url", None), "stage": getattr(args, "stage", None),
            "tenant": getattr(args, "tenant", None)}


def _env_source(repo_root: Path, url=None, stage=None, tenant=None):
    """The first source that names a URL wins; URL and stage never mix sources."""
    if url or stage:
        return "command-line flags", {"DATAVERSE_URL": url, "ENVIRONMENT_STAGE": stage, "TENANT_ID": tenant}
    if os.environ.get("DATAVERSE_URL") or os.environ.get("ENVIRONMENT_STAGE"):
        return "environment variables", {k: os.environ.get(k) for k in ENV_KEYS}
    env_path = repo_root / ".env.dev"
    if env_path.is_file():
        return str(env_path), read_dotenv(env_path)
    raise GuardError("no dev environment given → ask the user for the dev environment URL and tenant, then " + ENV_HELP)


def dev_environment(repo_root: Path, url=None, stage=None, tenant=None):
    """Local half of the guard: one source, declared stage=dev, URL distinct from uat/prod."""
    source, env = _env_source(repo_root, url, stage, tenant)
    if (env.get("ENVIRONMENT_STAGE") or "").lower() != "dev":
        raise GuardError(f"the target must be declared as stage 'dev' (found "
                         f"'{env.get('ENVIRONMENT_STAGE') or ''}' in {source}) — refusing to run")
    url = _norm_url(env.get("DATAVERSE_URL"))
    if not url.startswith("https://"):
        raise GuardError(f"DATAVERSE_URL=https://<org>.crm<n>.dynamics.com is missing in {source}")
    for other in (".env.uat", ".env.prod"):
        op = repo_root / other
        if op.is_file() and _norm_url(read_dotenv(op).get("DATAVERSE_URL")) == url:
            raise GuardError(f"the dev URL from {source} is the same as in {other} — refusing to run")
    return {"url": url, "tenant": tenant or env.get("TENANT_ID") or None, "source": source}


# --------------------------------------------------------------------------- #
# Azure CLI auth + Web API client
# --------------------------------------------------------------------------- #
def az_path():
    return shutil.which("az") or shutil.which("az.cmd")


def az_json(args):
    exe = az_path()
    if not exe:
        raise GuardError("Azure CLI (az) not found — install it, then run: az login")
    proc = subprocess.run([exe, *args, "-o", "json"], capture_output=True, text=True)
    if proc.returncode != 0:
        raise GuardError("az " + " ".join(args) + " failed: " + (proc.stderr.strip() or proc.stdout.strip())
                         + "\n  → check 'az account list' for a session in the right tenant before running: az login"
                         + (" --tenant <TENANT_ID>" if "--tenant" in args else ""))
    return json.loads(proc.stdout or "null")


def _az_session(account):
    user = (account.get("user") or {}).get("name") or "?"
    return f"{user} (tenant {account.get('tenantId')}, subscription {account.get('name') or account.get('id')})"


def az_token(resource, tenant=None):
    """Access token for resource, and the az session it came from.

    Without a tenant, the active az account is used. With one, an az session that
    already exists in that tenant is reused: the active account when it belongs to
    the tenant, else the accounts of 'az account list' in that tenant (each signed-in
    user and tenant is listed there), else --tenant. A new 'az login' is only needed
    when none of them gives a token."""
    base = ["account", "get-access-token", "--resource", resource]
    if not tenant:
        data = az_json(base)
        return data, "active az account"
    t = tenant.lower()
    try:
        accounts = az_json(["account", "list", "--all"]) or []
    except GuardError:
        accounts = []
    same = [a for a in accounts if (a.get("tenantId") or "").lower() == t]
    same.sort(key=lambda a: (not a.get("isDefault"), a.get("state", "Enabled") != "Enabled"))
    attempts, users = [], set()
    for a in same:
        user = ((a.get("user") or {}).get("name") or "").lower()
        if a.get("isDefault"):
            attempts.append((base + ["--tenant", tenant], _az_session(a)))
        elif user not in users and a.get("id"):
            attempts.append((base + ["--subscription", a["id"]], _az_session(a)))
        users.add(user)
    if not any(a.get("isDefault") for a in same):
        attempts.append((base + ["--tenant", tenant], f"active az user, tenant {tenant}"))
    errors = []
    for args, session in attempts:
        try:
            return az_json(args), session
        except GuardError as e:
            errors.append(str(e).split("\n")[0])
    found = (f"{len(same)} account(s) of 'az account list' in tenant {tenant} gave no token"
             if same else f"no account of 'az account list' is in tenant {tenant}")
    raise GuardError("no usable az session for tenant " + tenant + ": " + found
                     + "".join("\n    " + e for e in errors)
                     + f"\n  → run: az login --tenant {tenant}")


def _debug(method, path, status, started):
    """DV_METADATA_DEBUG=1 prints every Web API call with its duration (stderr)."""
    if os.environ.get("DV_METADATA_DEBUG"):
        print(f"    [{(time.monotonic() - started) * 1000:7.0f} ms] {status} {method} {path[:160]}",
              file=sys.stderr, flush=True)


def retry_after(value):
    """Seconds asked by a Retry-After header, given in seconds or as a date. 0: nothing usable."""
    text = (value or "").strip()
    if re.fullmatch(r"[0-9]+(\.[0-9]+)?", text):
        return math.ceil(float(text))
    try:
        date = email.utils.parsedate_to_datetime(text)
    except (TypeError, ValueError):
        return 0
    if date.tzinfo is None:
        date = date.replace(tzinfo=_dt.timezone.utc)
    return max(0, math.ceil((date - _dt.datetime.now(_dt.timezone.utc)).total_seconds()))


class SameOriginRedirects(urllib.request.HTTPRedirectHandler):
    """Follows the redirect of a GET on the same origin only: the token never goes to another host."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        old, new = urllib.parse.urlsplit(req.full_url), urllib.parse.urlsplit(newurl)
        if req.get_method() != "GET" or (old.scheme, old.netloc.lower()) != (new.scheme, new.netloc.lower()):
            return None
        return super().redirect_request(req, fp, code, msg, headers, newurl)


class Api:
    def __init__(self, env, strong=False):
        # strong=True adds "Consistency: Strong" to every request: reads bypass the
        # metadata cache and see changes made just before (apply + post-apply check).
        self.strong = strong
        self.url = env["url"]
        self.tenant = env["tenant"]
        self.base = f"{self.url}/api/data/{API_VERSION}"
        self._token = None
        self._expires = 0.0
        self.az_session = None
        urllib.request.install_opener(urllib.request.build_opener(SameOriginRedirects))

    def token(self):
        if self._token and time.time() < self._expires - 120:
            return self._token
        data, self.az_session = az_token(self.url, self.tenant)
        self._token = data["accessToken"]
        exp = data.get("expires_on")
        self._expires = float(exp) if exp else time.time() + 1800
        return self._token

    def _headers(self, extra=None):
        h = {
            "Authorization": f"Bearer {self.token()}",
            "Accept": "application/json",
            "Content-Type": "application/json; charset=utf-8",
            "OData-MaxVersion": "4.0",
            "OData-Version": "4.0",
            "User-Agent": "dvac-metadata",
        }
        if self.strong:
            h["Consistency"] = "Strong"
        h.update(extra or {})
        return h

    def _url(self, path):
        if path.startswith("http"):
            return path
        if "?" in path:
            p, q = path.split("?", 1)
            path = p + "?" + urllib.parse.quote(q, safe="=&$(),'/;")
        return f"{self.base}/{path}"

    def request(self, method, path, body=None, headers=None, return_id=False, fatal=()):
        """Send a Web API request. With return_id, return the MetadataId/GUID from the
        OData-EntityId response header instead of the body (no read-after-write).
        Error codes in fatal fail at once, even when they are usually transient."""
        data = json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else None
        for attempt in range(6):
            req = urllib.request.Request(self._url(path), data=data, method=method,
                                         headers=self._headers(headers))
            started = time.monotonic()
            try:
                with urllib.request.urlopen(req, timeout=180) as resp:
                    raw = resp.read().decode("utf-8")
                    _debug(method, path, resp.status, started)
                    if return_id:
                        entity = resp.headers.get("OData-EntityId") or ""
                        return entity.rsplit("(", 1)[-1].rstrip(")") if "(" in entity else None
                    return json.loads(raw) if raw else {}
            except urllib.error.HTTPError as e:
                raw = e.read().decode("utf-8", "replace")
                _debug(method, path, e.code, started)
                code, msg = None, raw
                try:
                    err = json.loads(raw).get("error", {})
                    code, msg = err.get("code"), err.get("message", raw)
                except ValueError:
                    pass
                low = (msg or "").lower()
                # "Not found" (404, e.g. 0x80060888) is an answer, never a transient error:
                # retrying it would stall every plan on components that don't exist yet.
                transient = e.code != 404 and (code or "").lower() not in fatal and (
                    e.code == 429
                    or code in ("0x80072560", "0x80040216", "0x80060891")
                    or ("another" in low and ("customization" in low or "running" in low))
                )
                if transient and attempt < 5:
                    wait = retry_after(e.headers.get("Retry-After")) or 10 * (attempt + 1)
                    print(grey(f"    … transient error {code or e.code}, retrying in {wait}s"), flush=True)
                    time.sleep(wait)
                    continue
                raise ApiError(e.code, code, msg, path) from None
        raise ApiError(0, None, "retries exhausted", path)

    def get(self, path):
        return self.request("GET", path)

    def get_all(self, path):
        items, data = [], self.get(path)
        while True:
            items.extend(data.get("value", []))
            nxt = data.get("@odata.nextLink")
            if not nxt:
                return items
            data = self.get(nxt)

    def get_or_none(self, path):
        try:
            return self.get(path)
        except ApiError as e:
            if e.status == 404:
                return None
            raise


def check_solution(api, solution):
    """Server half of the guard: the solution exists and is unmanaged."""
    rows = api.get_all("solutions?$select=solutionid,uniquename,ismanaged"
                       f"&$filter=uniquename eq '{solution}'")
    if not rows:
        raise GuardError(f"solution '{solution}' not found in {api.url} — create it first "
                         f"(official skill: dataverse:dv-solution)")
    if rows[0].get("ismanaged"):
        raise GuardError(f"solution '{solution}' is MANAGED in {api.url} — this is not a dev "
                         f"environment. Metadata changes are only allowed on an unmanaged dev solution.")
    return rows[0]["solutionid"]


# --------------------------------------------------------------------------- #
# Agent-facing runtime: dependencies, account, status footer
# --------------------------------------------------------------------------- #
DEPENDENCIES = ("yaml", "jsonschema")


def venv_dir(requirements: Path) -> Path:
    """Cached venv keyed by the requirement lines (comments ignored): tools with the same
    dependencies share one venv."""
    reqs = sorted(line.strip() for line in requirements.read_text(encoding="utf-8").splitlines()
                  if line.strip() and not line.strip().startswith("#"))
    digest = hashlib.sha256("\n".join(reqs).encode()).hexdigest()[:12]
    if os.name == "nt":
        base = Path(os.environ.get("LOCALAPPDATA") or Path.home() / "AppData" / "Local")
    else:
        base = Path(os.environ.get("XDG_CACHE_HOME") or Path.home() / ".cache")
    return base / "dataverse-as-code" / f"venv-{digest}"


def venv_python(venv: Path) -> Path:
    return venv / ("Scripts/python.exe" if os.name == "nt" else "bin/python")


def ensure_deps(requirements: Path):
    """Re-run this command in a cached venv when PyYAML or jsonschema is missing.
    The venv is created on the first run (uv when available, else venv + pip)."""
    missing = [m for m in DEPENDENCIES if importlib.util.find_spec(m) is None]
    if not missing or os.environ.get("DVAC_BOOTSTRAPPED"):
        return
    venv = venv_dir(requirements)
    py = venv_python(venv)
    if not py.is_file():
        print(f"dataverse-as-code: installing {', '.join(missing)} into {venv} (first run only)",
              file=sys.stderr, flush=True)
        uv = shutil.which("uv")
        steps = ([[uv, "venv", "--quiet", "--python", sys.executable, str(venv)],
                  [uv, "pip", "install", "--quiet", "--python", str(py), "-r", str(requirements)]] if uv else
                 [[sys.executable, "-m", "venv", str(venv)],
                  [str(py), "-m", "pip", "install", "--quiet", "-r", str(requirements)]])
        for step in steps:
            proc = subprocess.run(step, capture_output=True, text=True)
            if proc.returncode != 0:
                shutil.rmtree(venv, ignore_errors=True)
                print_status("error", reason="could not install the Python dependencies: "
                             + (proc.stderr.strip() or proc.stdout.strip())[-400:],
                             fix=f"{sys.executable} -m pip install -r {requirements}")
                raise SystemExit(1)
    env = dict(os.environ, DVAC_BOOTSTRAPPED="1")
    argv = [str(py), str(Path(sys.argv[0]).resolve()), *sys.argv[1:]]
    sys.stdout.flush()
    if os.name == "nt":
        raise SystemExit(subprocess.run(argv, env=env).returncode)
    os.execve(str(py), argv, env)


def token_account(token):
    """'user (tenant id)' read from the access token — no extra az call."""
    try:
        payload = token.split(".")[1]
        claims = json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))
    except (AttributeError, IndexError, ValueError):
        return "?"
    user = (claims.get("upn") or claims.get("unique_name") or claims.get("preferred_username")
            or claims.get("appid") or "?")
    return f"{user} (tenant {claims.get('tid', '?')})"


def command_line(script, *args):
    """The exact command to run a tool script, for the NEXT line."""
    parts = ["python" if os.name == "nt" else "python3", str(Path(script).resolve()), *map(str, args)]
    return subprocess.list2cmdline(parts) if os.name == "nt" else " ".join(shlex.quote(p) for p in parts)


def print_status(status, reason=None, fix=None, plan_file=None, confirmations=None, next_cmd=None):
    """Fixed footer that agents copy as is: STATUS first, then what to do next."""
    lines = ["", f"STATUS: {status}"]
    if reason:
        lines.append(f"REASON: {reason}")
    if fix:
        lines.append(f"FIX: {fix}")
    if plan_file:
        lines.append(f"PLAN FILE: {plan_file}")
    if confirmations is not None:
        lines += ["DOUBLE CONFIRMATION:" + ("" if confirmations else " none")]
        lines += [f"  - {c}" for c in confirmations]
    if next_cmd:
        lines.append(f"NEXT (only after the user confirms): {next_cmd}")
    print("\n".join(lines), flush=True)


def error_text(exc):
    """What went wrong, in words: the message of an expected error, a description of any other."""
    if isinstance(exc, SystemExit):
        return str(exc.code)
    if isinstance(exc, (GuardError, ApiError, RuntimeError, urllib.error.URLError)):
        return str(exc)
    if yaml is not None and isinstance(exc, yaml.YAMLError):
        return f"invalid YAML: {exc}"
    if isinstance(exc, UnicodeDecodeError):
        return "a file is not UTF-8 text"
    if isinstance(exc, FileNotFoundError) and exc.filename:
        return f"file not found: {exc.filename}"
    if isinstance(exc, OSError):
        return f"cannot read or write {exc.filename}" if exc.filename else f"the connection failed: {exc}"
    return (f"unexpected {type(exc).__name__}: {exc} "
            "→ set DV_METADATA_DEBUG=1 to see where it comes from, and report it as a bug of the tool")


def print_error(exc):
    """STATUS: error footer for a refusal or a failure; the fix follows the '→' of the message."""
    msg = error_text(exc).strip()
    if msg.startswith("ERROR: "):
        msg = msg[7:]
    reason, _, fix = msg.partition("→")
    if not fix:
        fix = {GuardError: "change what the reason names, then re-run plan — never work around the guard",
               ApiError: "see 'Common Dataverse errors' in references/plan-apply.md, then re-run plan",
               urllib.error.URLError: "check the environment URL with the user and the network, then re-run plan",
               }.get(type(exc), "fix what the reason names, then re-run plan")
    print_status("error", reason=" ".join(reason.split()), fix=" ".join(fix.replace("run:", "").split()))


def read_plan(path):
    """The saved plan of an apply."""
    try:
        saved = json.loads(Path(path).read_text(encoding="utf-8"))
    except FileNotFoundError:
        raise SystemExit(f"ERROR: no plan file at {path} → run plan first") from None
    except (OSError, ValueError):
        saved = None
    if not isinstance(saved, dict):
        raise SystemExit(f"ERROR: {path} is not a plan file → run plan again")
    return saved


def utf8_streams():
    """Windows encodes piped text in a legacy code page, which has no ✓ nor →."""
    for stream in (sys.stdin, sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8")


def run_command(command, args, footer=True):
    """Run a sub-command. Any failure is a message and exit code 1, never a traceback: a STATUS
    footer, or a line on stderr for the commands without a footer."""
    utf8_streams()
    try:
        return command(args)
    except (Exception, SystemExit) as e:
        if isinstance(e, SystemExit) and not isinstance(e.code, str):
            raise
        if os.environ.get("DV_METADATA_DEBUG"):
            traceback.print_exc()
        if footer:
            print_error(e)
        else:
            print(e.code if isinstance(e, SystemExit) else f"ERROR: {error_text(e)}", file=sys.stderr)
        return 1


# --------------------------------------------------------------------------- #
# Server state (normalised to the model vocabulary)
# --------------------------------------------------------------------------- #
def labels_of(label_obj):
    """Label → {LCID: text} for every language present on the server."""
    if not isinstance(label_obj, dict):
        return {}
    return {l["LanguageCode"]: l["Label"] for l in label_obj.get("LocalizedLabels") or []
            if l.get("Label") is not None and l.get("LanguageCode") is not None}


def _managed_bool(prop):
    return bool((prop or {}).get("Value")) if isinstance(prop, dict) else None


def normalise_column(attr, typed, lcid):
    tname = ((attr.get("AttributeTypeName") or {}).get("Value")) or attr.get("AttributeType") or ""
    col = {
        "label": labels_of(attr.get("DisplayName")),
        "description": labels_of(attr.get("Description")),
        "required_level": REQ_FROM_API.get((attr.get("RequiredLevel") or {}).get("Value"), "none"),
        "auditing": _managed_bool(attr.get("IsAuditEnabled")),
        "searchable": _managed_bool(attr.get("IsValidForAdvancedFind")),
        "metadata_id": attr.get("MetadataId"),
    }
    t = typed or {}
    if tname == "StringType":
        if attr.get("AutoNumberFormat"):
            col["type"] = "autonumber"
            col["format"] = attr.get("AutoNumberFormat")
        else:
            fmt = (t.get("FormatName") or {}).get("Value", "Text")
            col["type"] = STRING_FORMAT_FROM_API.get(fmt, f"string:{fmt}")
        col["max_length"] = t.get("MaxLength")
    elif tname == "DateTimeType":
        behavior = BEHAVIOR_FROM_API.get((t.get("DateTimeBehavior") or {}).get("Value"), "userlocal")
        col["type"] = "date" if behavior == "dateonly" else "datetime"
        col["behavior"] = behavior
        col["display"] = "date" if t.get("Format") == "DateOnly" else "datetime"
    else:
        col["type"] = TYPE_FROM_API.get(tname, tname.replace("Type", "").lower() or "unknown")
    if col["type"] == "multiline":
        col["max_length"] = t.get("MaxLength")
    if col["type"] in NUMERIC_TYPES:
        col["min"], col["max"] = t.get("MinValue"), t.get("MaxValue")
        if col["type"] != "integer":
            col["precision"] = t.get("Precision")
        if col["type"] == "money":
            col["precision_source"] = PRECISION_SOURCE_FROM_API.get(t.get("PrecisionSource"))
    if col["type"] == "boolean":
        col["default"] = t.get("DefaultValue")
        opts = t.get("OptionSet") or {}
        col["true_label"] = labels_of((opts.get("TrueOption") or {}).get("Label"))
        col["false_label"] = labels_of((opts.get("FalseOption") or {}).get("Label"))
    if col["type"] in CHOICE_TYPES:
        col["choice"] = ((t.get("GlobalOptionSet") or {}).get("Name") or "").lower() or None
        if col["type"] == "choice":
            col["default"] = t.get("DefaultFormValue")
    if col["type"] == "lookup":
        targets = t.get("Targets") or []
        col["target"] = targets[0].lower() if len(targets) == 1 else ",".join(sorted(targets))
    if col["type"] in ("file", "image"):
        col["max_size_kb"] = t.get("MaxSizeInKB")
    if col["type"] == "image":
        col["primary_image"] = bool(t.get("IsPrimaryImage"))
    if attr.get("SourceType") == SOURCE_FORMULA:
        # Dataverse computes the value: no requirement level, the type is the result type.
        col.pop("required_level", None)
        col.pop("default", None)
        col["result_type"], col["type"] = col["type"], "formula"
        col["formula"] = normalise_formula(t.get("FormulaDefinition"))
    return col


def read_server(api, meta, choices, tables):
    lcid = model_lcid(meta)
    prefix, scope = prefixes(meta)
    solution = meta["publisher"]["solution"]
    state = {"solution_id": check_solution(api, solution), "components": set(),
             "choices": {}, "tables": {}, "scope_choices": [], "scope_tables": []}

    for row in api.get_all("solutioncomponents?$select=objectid,componenttype"
                           f"&$filter=_solutionid_value eq {state['solution_id']} "
                           "and (componenttype eq 1 or componenttype eq 9)"):
        state["components"].add(row["objectid"].lower())

    # Global Choices
    wanted = {c.lower() for c in choices}
    for row in api.get_all("GlobalOptionSetDefinitions?$select=Name,MetadataId"):
        name = (row.get("Name") or "").lower()
        if name.startswith(scope):
            state["scope_choices"].append(name)
        if name in wanted or name.startswith(scope):
            full = api.get(f"GlobalOptionSetDefinitions({row['MetadataId']})")
            state["choices"][name] = {
                "metadata_id": row["MetadataId"],
                "label": labels_of(full.get("DisplayName")),
                "description": labels_of(full.get("Description")),
                "options": {o["Value"]: {"label": labels_of(o.get("Label"))}
                            for o in full.get("Options") or []},
            }

    # Tables
    custom = api.get_all("EntityDefinitions?$select=LogicalName,MetadataId"
                         "&$filter=IsCustomEntity eq true")
    existing = {row["LogicalName"].lower(): row["MetadataId"] for row in custom}
    state["scope_tables"] = sorted(n for n in existing if n.startswith(scope))
    for t in tables:
        logical = t["key"].lower()
        # Every custom table was listed above, so a missing in-scope name simply doesn't
        # exist yet. Only an out-of-scope name (e.g. a system table) needs a direct check.
        if logical in existing:
            exists = True
        elif logical.startswith(prefix + "_"):
            exists = False
        else:
            exists = api.get_or_none(
                f"EntityDefinitions(LogicalName='{logical}')?$select=MetadataId") is not None
        if not exists:
            continue
        state["tables"][logical] = read_table(api, logical, t, lcid, prefix)
    return state


def read_table(api, logical, model_table, lcid, prefix):
    base = f"EntityDefinitions(LogicalName='{logical}')"
    e = api.get(base + "?$select=MetadataId,LogicalName,DisplayName,DisplayCollectionName,"
                       "Description,OwnershipType,IsActivity,TableType,IsAuditEnabled,PrimaryNameAttribute")
    ownership = {"UserOwned": "user", "TeamOwned": "user",
                 "OrganizationOwned": "org"}.get(e.get("OwnershipType"), str(e.get("OwnershipType")).lower())
    ttype = "activity" if e.get("IsActivity") else (e.get("TableType") or "Standard").lower()
    table = {
        "metadata_id": e["MetadataId"],
        "label": labels_of(e.get("DisplayName")),
        "label_plural": labels_of(e.get("DisplayCollectionName")),
        "description": labels_of(e.get("Description")),
        "ownership": ownership,
        "table_type": ttype,
        "auditing": _managed_bool(e.get("IsAuditEnabled")),
        "primary": (e.get("PrimaryNameAttribute") or "").lower(),
        "columns": {}, "unmanaged_columns": [], "keys": {},
    }
    attrs = api.get_all(base + "/Attributes?$select=LogicalName,MetadataId,AttributeType,"
                               "AttributeTypeName,DisplayName,Description,RequiredLevel,IsAuditEnabled,"
                               "IsValidForAdvancedFind,IsCustomAttribute,AttributeOf,AutoNumberFormat,SourceType")
    model_cols = {c.lower(): spec for c, spec in (model_table.get("columns") or {}).items()}
    present = {a["LogicalName"].lower(): a for a in attrs}

    needed, formula_types = {}, set()
    for name in model_cols:
        if name not in present:
            continue
        tname = ((present[name].get("AttributeTypeName") or {}).get("Value")) or ""
        odata = {"StringType": "StringAttributeMetadata", "MemoType": "MemoAttributeMetadata",
                 "IntegerType": "IntegerAttributeMetadata", "DecimalType": "DecimalAttributeMetadata",
                 "MoneyType": "MoneyAttributeMetadata", "BooleanType": "BooleanAttributeMetadata",
                 "DateTimeType": "DateTimeAttributeMetadata", "PicklistType": "PicklistAttributeMetadata",
                 "MultiSelectPicklistType": "MultiSelectPicklistAttributeMetadata",
                 "LookupType": "LookupAttributeMetadata", "FileType": "FileAttributeMetadata",
                 "ImageType": "ImageAttributeMetadata"}.get(tname)
        if odata:
            needed.setdefault(odata, set()).add(name)
            if present[name].get("SourceType") == SOURCE_FORMULA:
                formula_types.add(odata)
    typed = {}
    for odata, names in needed.items():
        q = f"{base}/Attributes/Microsoft.Dynamics.CRM.{odata}?$select=LogicalName,{TYPED_SELECT[odata]}"
        if odata in formula_types:
            q += ",FormulaDefinition"
        if odata in TYPED_EXPAND:
            q += f"&$expand={TYPED_EXPAND[odata]}"
        for row in api.get_all(q):
            if row["LogicalName"].lower() in names:
                typed[row["LogicalName"].lower()] = row

    rels = api.get_all(base + "/ManyToOneRelationships?$select=SchemaName,ReferencingAttribute,"
                              "ReferencedEntity,CascadeConfiguration,MetadataId")
    rel_by_attr = {(r.get("ReferencingAttribute") or "").lower(): r for r in rels}

    for name, a in present.items():
        if name in model_cols:
            col = normalise_column(a, typed.get(name), lcid)
            if col["type"] == "lookup" and name in rel_by_attr:
                rel = rel_by_attr[name]
                col["cascade"] = cascade_from_api(rel.get("CascadeConfiguration"))
                col["relationship"] = rel.get("SchemaName")
            table["columns"][name] = col
        elif (a.get("IsCustomAttribute") and not a.get("AttributeOf")
              and name.startswith(prefix + "_") and name != table["primary"]):
            tname = ((a.get("AttributeTypeName") or {}).get("Value")) or a.get("AttributeType")
            source = SOURCE_NAMES.get(a.get("SourceType"))
            table["unmanaged_columns"].append({"name": name, "type": f"{source} {tname}" if source else tname})

    for k in api.get_all(base + "/Keys?$select=SchemaName,LogicalName,KeyAttributes,MetadataId"):
        table["keys"][(k.get("SchemaName") or k.get("LogicalName")).lower()] = {
            "columns": sorted(c.lower() for c in k.get("KeyAttributes") or []),
        }
    return table


# --------------------------------------------------------------------------- #
# Diff (pure — no I/O)
# --------------------------------------------------------------------------- #
def _req_level(col):
    if col.get("required_level"):
        return col["required_level"]
    return "required" if col.get("required") else "none"


def _same(a, b):
    if isinstance(a, (int, float)) and isinstance(b, (int, float)) and not isinstance(a, bool):
        return abs(float(a) - float(b)) <= 1e-9 * max(1.0, abs(float(a)), abs(float(b)))
    return a == b


def expand_cascade(spec):
    """Preset name or custom mapping → the five managed actions (omitted actions = none)."""
    if isinstance(spec, str):
        return dict(CASCADE_PRESETS[spec])
    if not isinstance(spec, dict) or "delete" not in spec:
        raise ValueError("a cascade mapping needs at least 'delete'")
    return {a: spec.get(a, "none") for a in CASCADE_ACTIONS}


def cascade_label(casc):
    """Expanded cascade → preset name when it matches one, otherwise a compact mapping."""
    for name, preset in CASCADE_PRESETS.items():
        if casc == preset:
            return name
    return "{" + ", ".join(f"{a}: {v}" for a, v in casc.items() if a == "delete" or v != "none") + "}"


def is_parental(casc):
    """Dataverse allows a single parental relationship per child table."""
    return casc["delete"] == "all" or any(casc[a] != "none" for a in CASCADE_ACTIONS if a != "delete")


def cascade_from_api(conf):
    conf = conf or {}
    return {a: CASCADE_VALUE_FROM_API.get(conf.get(k), str(conf.get(k)).lower())
            for a, k in CASCADE_API_KEY.items()}


def cascade_to_api(casc):
    conf = {"Merge": "NoCascade", "RollupView": "NoCascade"}
    conf.update({CASCADE_API_KEY[a]: CASCADE_VALUE_TO_API[v] for a, v in casc.items()})
    return conf


def desired_column(col):
    """Model column → dict of the fields this tool manages for it."""
    if col["type"] == "formula":
        rtype = col["result_type"]
        if rtype == "datetime" and col.get("behavior") == "dateonly":
            rtype = "date"
        # Dataverse computes the value: no requirement level, no default.
        d = {"type": "formula", "result_type": rtype, "formula": normalise_formula(col["formula"]),
             "label": col["label"]}
        for f in ("description", "auditing", "searchable", "max_length", "min", "max", "precision"):
            if f in col:
                d[f] = col[f]
        if rtype == "datetime":
            for f in ("behavior", "display"):
                if f in col:
                    d[f] = col[f]
        if rtype == "choice":
            d["choice"] = col["choice"].lower()
        return d
    ctype = col["type"]
    if ctype == "datetime" and col.get("behavior") == "dateonly":
        ctype = "date"
    d = {"type": ctype, "label": col["label"], "required_level": _req_level(col)}
    for f in ("description", "auditing", "searchable", "max_length", "min", "max",
              "precision", "precision_source", "format", "default", "max_size_kb",
              "true_label", "false_label", "primary_image"):
        if f in col:
            d[f] = col[f]
    if ctype == "datetime":
        for f in ("behavior", "display"):
            if f in col:
                d[f] = col[f]
    if ctype in CHOICE_TYPES:
        d["choice"] = col["choice"].lower()
    if ctype == "lookup":
        d["target"] = col["target"].lower()
        d["cascade"] = expand_cascade(col["cascade"])
    return d


# Fields whose change cannot be applied in place.
IMMUTABLE_COLUMN = {
    "type": "column type cannot be changed in place (needs a new column + data migration)",
    "result_type": "the result type of a formula column cannot be changed in place",
    "choice": "the global Choice bound to a column cannot be changed in place",
    "target": "a lookup target cannot be changed in place",
    "max_size_kb": "file/image max size cannot be changed after creation",
}


def column_kind(spec):
    return {"lookup": "lookup", "formula": "formula"}.get(spec["type"], "column")


def create_detail(spec):
    if spec["type"] == "lookup":
        return f"→ {spec['target']} (cascade {cascade_label(expand_cascade(spec['cascade']))})"
    if spec["type"] == "formula":
        fx = normalise_formula(spec["formula"])
        return f"{spec['result_type']} = {fx if len(fx) <= 60 else fx[:57] + '...'}"
    return spec["type"]


def diff(model, server):
    """Compare the model with the normalised server state.

    Returns {"actions": [...], "blocked": [...], "unmanaged": [...]}. Pure function —
    unit-testable with hand-built dicts.
    """
    meta, choices, tables = model["meta"], model["choices"], model["tables"]
    base = model_lcid(meta)
    components = server.get("components", set())
    actions, blocked, unmanaged = [], [], []

    def act(op, kind, name, table=None, **extra):
        a = {"op": op, "kind": kind, "name": name}
        if table:
            a["table"] = table
        a.update(extra)
        actions.append(a)

    # ── Global Choices ───────────────────────────────────────────────────────
    model_choice_names = set()
    for cname, spec in choices.items():
        low = cname.lower()
        model_choice_names.add(low)
        srv = server["choices"].get(low)
        if srv is None:
            act("create", "choice", cname, detail=f"{len(spec['options'])} options")
            continue
        changes = {f: ch for f in ("label", "description") if f in spec
                   for ch in [label_change(srv[f], spec[f], base)] if ch}
        if changes:
            act("update", "choice", cname, changes=changes)
        if srv.get("metadata_id") and srv["metadata_id"].lower() not in components:
            act("update", "choice", cname, changes={"solution": ["absent", "present"]},
                solution_component=9)
        model_values = set()
        for opt in spec["options"]:
            v = opt["value"]
            model_values.add(v)
            so = srv["options"].get(v)
            if so is None:
                act("create", "option", f"{cname}:{v}", choice=cname, value=v, label=loc(opt["label"], base),
                    detail=f"\"{base_text(opt['label'], base)}\"")
            elif label_change(so["label"], opt["label"], base):
                act("update", "option", f"{cname}:{v}", choice=cname, value=v,
                    changes={"label": label_change(so["label"], opt["label"], base)})
        for v in sorted(set(srv["options"]) - model_values):
            unmanaged.append({"kind": "option", "name": f"{cname}:{v}",
                              "detail": base_text(srv["options"][v]["label"], base)})
    for name in server.get("scope_choices", []):
        if name not in model_choice_names:
            unmanaged.append({"kind": "choice", "name": name})

    # ── Tables / columns / lookups / keys ────────────────────────────────────
    model_table_names = set()
    for t in tables:
        key = t["key"]
        low = key.lower()
        model_table_names.add(low)
        cols = t.get("columns") or {}
        primary = next(c for c, s in cols.items() if (s or {}).get("primary"))
        srv = server["tables"].get(low)
        if srv is None:
            act("create", "table", key, detail=f"primary {primary}: {cols[primary]['type']}")
            for cname in formula_order(cols):  # a formula after the formulas it reads
                if cname == primary:
                    continue
                act("create", column_kind(cols[cname]), cname, table=key, detail=create_detail(cols[cname]))
            for k in t.get("keys") or []:
                act("create", "key", k["schema_name"], table=key, detail="(" + ", ".join(k["columns"]) + ")")
            continue

        # immutable table properties
        for field, want in (("ownership", t.get("ownership", "user")),
                            ("table_type", t.get("table_type", "standard"))):
            if srv[field] != want:
                blocked.append({"kind": "table", "name": key, "field": field, "server": srv[field],
                                "model": want, "reason": f"table {field} cannot be changed after creation"})
        if srv["primary"] != primary.lower():
            blocked.append({"kind": "table", "name": key, "field": "primary", "server": srv["primary"],
                            "model": primary.lower(), "reason": "the primary name column cannot be changed"})
        changes = {f: ch for f in ("label", "label_plural", "description") if f in t
                   for ch in [label_change(srv[f], t[f], base)] if ch}
        want_audit = bool(t.get("auditing", False))
        if srv["auditing"] is not None and srv["auditing"] != want_audit:
            changes["auditing"] = [srv["auditing"], want_audit]
        if changes:
            act("update", "table", key, changes=changes)
        if srv.get("metadata_id") and srv["metadata_id"].lower() not in components:
            act("update", "table", key, changes={"solution": ["absent", "present"]},
                solution_component=1)

        for cname in formula_order(cols):
            spec = cols[cname]
            want = desired_column(spec)
            have = srv["columns"].get(cname.lower())
            kind = column_kind(spec)
            if have is None:
                act("create", kind, cname, table=key, detail=create_detail(spec))
                continue
            col_changes, col_blocked = {}, False
            for field, reason in IMMUTABLE_COLUMN.items():
                if field == "result_type" and have.get("type") != want["type"]:
                    continue  # the type change is already blocked
                if field in want and not _same(have.get(field), want[field]):
                    blocked.append({"kind": kind, "name": f"{key}.{cname}", "field": field,
                                    "server": have.get(field), "model": want[field], "reason": reason})
                    col_blocked = True
            if col_blocked:
                continue
            if "behavior" in want and have.get("behavior") != want["behavior"]:
                if have.get("behavior") == "userlocal":
                    col_changes["behavior"] = [have.get("behavior"), want["behavior"]]
                else:
                    blocked.append({"kind": kind, "name": f"{key}.{cname}", "field": "behavior",
                                    "server": have.get("behavior"), "model": want["behavior"],
                                    "reason": "DateTime behavior can only change once, from userlocal"})
            for field in ("formula", "label", "description", "required_level", "auditing", "searchable",
                          "max_length", "min", "max", "precision", "precision_source", "format",
                          "default", "display", "true_label", "false_label", "primary_image"):
                if field not in want:
                    continue
                if field == "required_level" and have.get(field) == "system":
                    continue
                if field in LABEL_FIELDS:
                    ch = label_change(have.get(field), want[field], base)
                    if ch:
                        col_changes[field] = ch
                    continue
                if not _same(have.get(field), want[field]):
                    col_changes[field] = [have.get(field), want[field]]
            if col_changes:
                act("update", "formula" if kind == "formula" else "column", cname, table=key,
                    changes=col_changes, type=want.get("result_type", want["type"]))
            if kind == "lookup":
                have_casc = have.get("cascade") or {}
                casc_changes = {f"cascade.{a}": [have_casc.get(a), want["cascade"][a]]
                                for a in CASCADE_ACTIONS if have_casc.get(a) != want["cascade"][a]}
                if casc_changes:
                    act("update", "lookup", cname, table=key, relationship=have.get("relationship"),
                        changes=casc_changes)

        for u in srv.get("unmanaged_columns", []):
            unmanaged.append({"kind": "column", "name": f"{key}.{u['name']}", "detail": u["type"]})

        model_keys = set()
        for k in t.get("keys") or []:
            klow = k["schema_name"].lower()
            model_keys.add(klow)
            sk = srv["keys"].get(klow)
            want_cols = sorted(c.lower() for c in k["columns"])
            if sk is None:
                act("create", "key", k["schema_name"], table=key, detail="(" + ", ".join(k["columns"]) + ")")
            elif sk["columns"] != want_cols:
                blocked.append({"kind": "key", "name": f"{key}.{k['schema_name']}", "field": "columns",
                                "server": sk["columns"], "model": want_cols,
                                "reason": "alternate key columns cannot be changed in place"})
        for kname in sorted(set(srv["keys"]) - model_keys):
            unmanaged.append({"kind": "key", "name": f"{key}.{kname}",
                              "detail": "(" + ", ".join(srv["keys"][kname]["columns"]) + ")"})

    for name in server.get("scope_tables", []):
        if name not in model_table_names:
            unmanaged.append({"kind": "table", "name": name})

    actions.sort(key=lambda a: PHASE[a["kind"]])  # stable: keeps model order within a phase
    return {"actions": actions, "blocked": blocked, "unmanaged": unmanaged}


# --------------------------------------------------------------------------- #
# Plan rendering
# --------------------------------------------------------------------------- #
def _fmt(v):
    if isinstance(v, dict) and v and all(str(k).isdigit() for k in v):  # label map {LCID: text}
        return ", ".join(f"{k}={_fmt(t)}" for k, t in v.items())
    return json.dumps(v, ensure_ascii=False) if not isinstance(v, str) else f'"{v}"'


def render_plan(plan):
    print(bold("Dataverse metadata plan"))
    print(f"  env      : {plan['env_url']} ({plan['env_source']})")
    print(f"  solution : {plan['solution']} (unmanaged)")
    if plan.get("az_account"):
        print(f"  az user  : {plan['az_account']}")
    acts = plan["actions"]
    if acts:
        print()
    for a in acts:
        target = f"{a['table']}.{a['name']}" if a.get("table") else a["name"]
        if a["op"] == "create":
            print(f"  {green('+ create')}  {a['kind']:<7} {target}" + (f"  {grey(a['detail'])}" if a.get("detail") else ""))
        else:
            print(f"  {yellow('~ update')}  {a['kind']:<7} {target}")
            for field, (old, new) in a.get("changes", {}).items():
                print(f"              {field}: {_fmt(old)} → {_fmt(new)}")
    if plan["blocked"]:
        print("\n" + red("Blocked — never applied; align the model with the server or change it manually:"))
        for b in plan["blocked"]:
            print(f"  {red('!')} {b['kind']:<7} {b['name']}  {b['field']}: {_fmt(b['server'])} → {_fmt(b['model'])}")
            print(grey(f"              {b['reason']}"))
    if plan["unmanaged"]:
        print("\n" + grey("Unmanaged — on the server but not in the model (reported only, never deleted):"))
        for u in plan["unmanaged"]:
            print(f"  ? {u['kind']:<7} {u['name']}" + (f"  {grey(str(u['detail']))}" if u.get("detail") else ""))
    creates = sum(1 for a in acts if a["op"] == "create")
    updates = len(acts) - creates
    print(f"\nSummary: {creates} to create, {updates} to update, "
          f"{len(plan['blocked'])} blocked, {len(plan['unmanaged'])} unmanaged.")
    if not acts and not plan["blocked"]:
        print(green("No changes — the environment matches the model."))


def _model_hash(model_dir: Path):
    h = hashlib.sha256()
    for f in [model_dir / META_FILE, model_dir / CHOICES_FILE, *table_files(model_dir)]:
        if f.is_file():
            h.update(f.name.encode())
            h.update(f.read_bytes())
    return h.hexdigest()


def _canonical(plan):
    # As read back from the plan file: a JSON key is text, and sorts differently from a number (LCIDs).
    plan = json.loads(json.dumps(plan, default=str))
    return json.dumps({"env_url": plan["env_url"], "solution": plan["solution"],
                       "actions": plan["actions"], "blocked": plan["blocked"]},
                      sort_keys=True, ensure_ascii=False, default=str)


# --------------------------------------------------------------------------- #
# Commands
# --------------------------------------------------------------------------- #
def _validated_model(model_arg):
    model_dir = find_model_dir(Path(model_arg))
    if model_dir is None:
        raise SystemExit(f"ERROR: no {META_FILE} found at or above {model_arg}")
    report = validate_model(model_dir)
    if report.errors:
        for e in report.errors:
            print(red("  ✗ ") + e, file=sys.stderr)
        raise SystemExit(f"ERROR: the model is invalid ({len(report.errors)} error(s)) — run validate and fix it first")
    meta, choices, tables = load_model(model_dir)
    return model_dir, {"meta": meta, "choices": choices, "tables": tables}


def double_confirmation(actions, model):
    """Changes the user must confirm twice: permanent ownership, cascade deletes."""
    tables = {t["key"].lower(): t for t in model["tables"]}
    out = []
    for a in actions:
        if a["kind"] == "table" and a["op"] == "create" and tables[a["name"].lower()].get("ownership") == "org":
            out.append(f"create organization-owned table {a['name']} (ownership is permanent)")
        if a["kind"] == "lookup" and (a["op"] == "create" or "cascade.delete" in a.get("changes", {})):
            spec = tables[a["table"].lower()]["columns"][a["name"]]
            if expand_cascade(spec.get("cascade", "referential"))["delete"] == "all":
                out.append(f"lookup {a['table']}.{a['name']} deletes child rows with the parent (cascade delete)")
    return out


def compute_plan(model_arg, strong=False, env_args=None, api=None):
    model_dir, model = _validated_model(model_arg)
    env = dev_environment(find_repo_root(model_dir), **(env_args or {}))
    if api is None:
        api = Api(env, strong=strong)
    api.strong = strong
    state = read_server(api, model["meta"], model["choices"], model["tables"])
    result = diff(model, state)
    result["blocked"] += language_blocks(model, provisioned_languages(api))
    plan = {
        "plan_version": PLAN_VERSION,
        "created": _dt.datetime.now(_dt.timezone.utc).isoformat(timespec="seconds"),
        "env_url": env["url"], "env_source": env["source"],
        "az_account": token_account(api.token()),
        "solution": model["meta"]["publisher"]["solution"],
        "model_dir": str(model_dir), "model_hash": _model_hash(model_dir),
        **result,
    }
    plan["double_confirmation"] = double_confirmation(plan["actions"], model)
    return model_dir, model, env, api, plan


def provisioned_languages(api):
    resp = api.get("RetrieveProvisionedLanguages()") or {}
    return {int(l) for l in resp.get("RetrieveProvisionedLanguages") or []}


def language_blocks(model, provisioned):
    """Labels in a language the environment doesn't have are rejected — block before apply."""
    return [{"kind": "language", "name": str(l), "field": "provisioned", "server": "absent", "model": "used",
             "reason": "language not provisioned in the environment — an admin must enable it first"}
            for l in sorted(used_languages(model) - provisioned)]


def plan_status(plan):
    if plan["blocked"]:
        return "blocked"
    return "changes-pending" if plan["actions"] else "no-changes"


def plan_exit_code(plan, detailed=False):
    """0 once the plan is computed; with --detailed-exitcode (CI): 1 blocked, 2 pending."""
    if not detailed:
        return 0
    return {"blocked": 1, "changes-pending": 2, "no-changes": 0}[plan_status(plan)]


def cmd_validate(args):
    report = validate_path(Path(args.path))
    for w in report.warnings:
        print(yellow("  ⚠ ") + w)
    for e in report.errors:
        print(red("  ✗ ") + e)
    if report.errors:
        print(red(f"\nInvalid — {len(report.errors)} error(s), {len(report.warnings)} warning(s)."))
        return 1
    print(green(f"Valid — {len(report.warnings)} warning(s)."))
    return 0


def cmd_plan(args):
    model_dir, _model, _env, _api, plan = compute_plan(args.model, env_args=env_inputs(args))
    out = Path(args.out) if args.out else find_repo_root(model_dir) / PLAN_DIR / "plan.json"
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(plan, indent=2, ensure_ascii=False, default=str), encoding="utf-8")
    if args.json:
        print(json.dumps({**plan, "plan_file": str(out)}, indent=2, ensure_ascii=False, default=str))
    else:
        render_plan(plan)
        status = plan_status(plan)
        print_status(status, plan_file=out.resolve(), confirmations=plan["double_confirmation"],
                     fix="change the model so nothing is blocked, then re-run plan" if status == "blocked" else None,
                     next_cmd=command_line(__file__, "apply", model_dir, "--plan-file", out.resolve(),
                                           *env_flags(args)) if status == "changes-pending" else None)
    return plan_exit_code(plan, args.detailed_exitcode)


def env_flags(args):
    """The environment flags of this run, repeated on the NEXT command."""
    return [x for flag, v in (("--env-url", args.env_url), ("--stage", args.stage), ("--tenant", args.tenant))
            if v for x in (flag, v)]


def cmd_doctor(args):
    ok = True

    def line(passed, label, fix=""):
        nonlocal ok
        print(("  " + green("✓") if passed else "  " + red("✗")) + f" {label}")
        if not passed:
            ok = False
            if fix:
                print(grey(f"      → {fix}"))

    print(bold("dv_metadata doctor"))
    line(sys.version_info >= (3, 9), f"Python ≥ 3.9 ({sys.version.split()[0]})", "install Python 3.9+")
    line(yaml is not None, "pyyaml installed", f"pip install -r {REQUIREMENTS}")
    line(jsonschema is not None, "jsonschema installed", f"pip install -r {REQUIREMENTS}")
    line(az_path() is not None, "Azure CLI (az) on PATH", "install the Azure CLI")
    model_dir = find_model_dir(Path(args.model)) if args.model else None
    try:
        root = find_repo_root(model_dir or Path.cwd())
        env = dev_environment(root, **env_inputs(args))
        line(True, f"dev guard: {env['source']} → {env['url']}")
    except GuardError as e:
        line(False, "dev guard", str(e))
        return 1
    try:
        account = az_json(["account", "show"])
        line(True, f"az session: {account.get('user', {}).get('name')} (tenant {account.get('tenantId')})")
        api = Api(env)
        api.token()
        if env["tenant"] and account.get("tenantId", "").lower() != env["tenant"].lower():
            print(yellow(f"      ⚠ active az tenant differs from the configured TENANT_ID — "
                         f"reusing the existing az session {api.az_session}"))
        line(True, "access token for the dev environment")
        who = api.get("WhoAmI")
        line(True, f"WhoAmI: user {who.get('UserId')}")
        if model_dir:
            meta = load_yaml(model_dir / META_FILE)
            sol = meta["publisher"]["solution"]
            check_solution(api, sol)
            line(True, f"solution '{sol}' exists and is unmanaged")
            meta_c, choices_c, tables_c = load_model(model_dir)
            needed = used_languages({"meta": meta_c, "choices": choices_c, "tables": tables_c})
            absent = sorted(needed - provisioned_languages(api))
            line(not absent, f"languages provisioned: {', '.join(str(l) for l in sorted(needed))}",
                 f"ask an admin to enable {', '.join(str(l) for l in absent)} in the environment")
    except GuardError as e:
        line(False, "Dataverse access", str(e))
    except ApiError as e:
        line(False, "Dataverse access", str(e))
    return 0 if ok else 1


# --------------------------------------------------------------------------- #
# Apply
# --------------------------------------------------------------------------- #
def make_label(value, lcid):
    """String (base language) or {LCID: text} → Label. Languages not sent are kept (MergeLabels)."""
    texts = value if isinstance(value, dict) else {lcid: value}
    return {"@odata.type": "Microsoft.Dynamics.CRM.Label",
            "LocalizedLabels": [{"@odata.type": "Microsoft.Dynamics.CRM.LocalizedLabel",
                                 "Label": t, "LanguageCode": int(l)} for l, t in texts.items()]}


def _bool_prop(value):
    return {"Value": bool(value), "CanBeChanged": True}


class Applier:
    def __init__(self, api, model):
        self.api = api
        self.meta = model["meta"]
        self.choices = {k.lower(): (k, v) for k, v in model["choices"].items()}
        self.tables = {t["key"].lower(): t for t in model["tables"]}
        self.lcid = model_lcid(self.meta)
        self.languages = model_languages(self.meta)
        self.prefix = prefixes(self.meta)[0]
        self.solution = self.meta["publisher"]["solution"]
        self.touched_tables, self.touched_choices = set(), set()
        self.created_choice_ids = {}  # name.lower() -> MetadataId from the create response

    # -- helpers --------------------------------------------------------------
    def post(self, path, body, solution=True, return_id=False):
        h = {SOLUTION_HEADER: self.solution} if solution else {}
        return self.api.request("POST", path, body, h, return_id=return_id)

    def put(self, path, body):
        body = {k: v for k, v in body.items() if not k.startswith("@odata.context")}
        return self.api.request("PUT", path, body,
                                {"MSCRM.MergeLabels": "true", SOLUTION_HEADER: self.solution})

    def add_component(self, component_id, component_type):
        self.post("AddSolutionComponent", {
            "ComponentId": component_id, "ComponentType": component_type,
            "SolutionUniqueName": self.solution, "AddRequiredComponents": False,
            "DoNotIncludeSubcomponents": False,
        }, solution=False)

    def choice_id(self, name):
        cached = self.created_choice_ids.get(name.lower())
        if cached:  # just created in this run — avoid a read-after-write 404
            return cached
        # Dataverse stores global Choice names in lowercase, and Name='…' lookups are
        # case-sensitive: always query the lowercase name.
        return self.api.get(f"GlobalOptionSetDefinitions(Name='{name.lower()}')?$select=MetadataId")["MetadataId"]

    def table_id(self, logical):
        return self.api.get(f"EntityDefinitions(LogicalName='{logical.lower()}')?$select=MetadataId")["MetadataId"]

    def column_spec(self, table, column):
        cols = self.tables[table.lower()]["columns"]
        return next(spec for name, spec in cols.items() if name.lower() == column.lower())

    # -- payloads -------------------------------------------------------------
    def attr_payload(self, name, col):
        ctype = effective_type(col)
        if ctype == "datetime" and col.get("behavior") == "dateonly":
            ctype = "date"
        p = {"@odata.type": f"Microsoft.Dynamics.CRM.{ODATA_TYPE[ctype]}",
             "SchemaName": name,
             "DisplayName": make_label(col["label"], self.lcid),
             "RequiredLevel": {"Value": REQ_TO_API[_req_level(col)]}}
        if col.get("description"):
            p["Description"] = make_label(col["description"], self.lcid)
        if "auditing" in col:
            p["IsAuditEnabled"] = _bool_prop(col["auditing"])
        if "searchable" in col:
            p["IsValidForAdvancedFind"] = _bool_prop(col["searchable"])
        if ctype in STRING_TYPES:
            p["MaxLength"] = col.get("max_length", 200 if ctype in ("text", "url") else 100)
            p["FormatName"] = {"Value": STRING_FORMAT_TO_API[ctype]}
            if ctype == "autonumber":
                p["AutoNumberFormat"] = col["format"]
        elif ctype == "multiline":
            p["MaxLength"] = col.get("max_length", 4000)
            p["Format"] = "Text"
        elif ctype == "integer":
            p["Format"] = "None"
            p["MinValue"] = int(col.get("min", -2147483648))
            p["MaxValue"] = int(col.get("max", 2147483647))
        elif ctype in ("decimal", "money"):
            p["Precision"] = col.get("precision", 2)
            p["MinValue"] = float(col.get("min", -100000000000 if ctype == "decimal" else 0))
            p["MaxValue"] = float(col.get("max", 100000000000 if ctype == "decimal" else 1000000000))
            if ctype == "money":
                p["PrecisionSource"] = PRECISION_SOURCE_TO_API[col.get("precision_source", "currency")]
        elif ctype == "boolean":
            defaults = {l: LCID_BOOL_LABELS.get(l, LCID_BOOL_LABELS[1033]) for l in self.languages}
            yes = {**{l: v[0] for l, v in defaults.items()}, **(loc(col.get("true_label"), self.lcid) or {})}
            no = {**{l: v[1] for l, v in defaults.items()}, **(loc(col.get("false_label"), self.lcid) or {})}
            p["DefaultValue"] = bool(col.get("default", False))
            p["OptionSet"] = {"@odata.type": "Microsoft.Dynamics.CRM.BooleanOptionSetMetadata",
                              "TrueOption": {"Value": 1, "Label": make_label(yes, self.lcid)},
                              "FalseOption": {"Value": 0, "Label": make_label(no, self.lcid)},
                              "IsGlobal": False}
        elif ctype in ("date", "datetime"):
            behavior = "dateonly" if ctype == "date" else col.get("behavior", "userlocal")
            date_only = behavior == "dateonly" or col.get("display") == "date"
            p["Format"] = "DateOnly" if date_only else "DateAndTime"
            p["DateTimeBehavior"] = {"Value": BEHAVIOR_TO_API[behavior]}
            p["ImeMode"] = "Inactive"
        elif ctype in CHOICE_TYPES:
            # Bind the global Choice by MetadataId.
            p["GlobalOptionSet@odata.bind"] = f"GlobalOptionSetDefinitions({self.choice_id(col['choice'])})"
            if ctype == "choice" and col.get("default") is not None:
                p["DefaultFormValue"] = int(col["default"])
        elif ctype in ("file", "image"):
            if "max_size_kb" in col:
                p["MaxSizeInKB"] = col["max_size_kb"]
            if ctype == "file" and "max_size_kb" not in col:
                p["MaxSizeInKB"] = 32768
            if ctype == "image":
                p["IsPrimaryImage"] = bool(col.get("primary_image", False))
        if col["type"] == "formula":
            # Power Fx formula column: Dataverse computes the value from FormulaDefinition.
            for k in ("RequiredLevel", "DefaultValue", "DefaultFormValue"):
                p.pop(k, None)
            p["SourceType"] = SOURCE_FORMULA
            p["FormulaDefinition"] = normalise_formula(col["formula"])
        return p

    # -- executors ------------------------------------------------------------
    def create_choice(self, a):
        name, spec = self.choices[a["name"].lower()]
        options = []
        for o in spec["options"]:
            opt = {"Value": o["value"], "Label": make_label(o["label"], self.lcid)}
            if o.get("color"):
                opt["Color"] = o["color"]
            options.append(opt)
        choice_id = self.post("GlobalOptionSetDefinitions", {
            "@odata.type": "Microsoft.Dynamics.CRM.OptionSetMetadata",
            "Name": name, "OptionSetType": "Picklist", "IsGlobal": True,
            "DisplayName": make_label(spec["label"], self.lcid),
            "Description": make_label(spec.get("description", spec["label"]), self.lcid),
            "Options": options,
        }, return_id=True)
        # The MSCRM.SolutionUniqueName header attaches the new Choice to the solution
        # (verified: rootcomponentbehavior 0) — no AddSolutionComponent needed. Keep the
        # id from the create response for column binding later in this run.
        if choice_id:
            self.created_choice_ids[name.lower()] = choice_id
        self.touched_choices.add(name)

    def update_choice(self, a):
        name, spec = self.choices[a["name"].lower()]
        if a.get("solution_component"):
            self.add_component(self.choice_id(name), 9)
            return
        mid = self.choice_id(name)
        body = self.api.get(f"GlobalOptionSetDefinitions({mid})")
        body.pop("Options", None)
        if "label" in a["changes"]:
            body["DisplayName"] = make_label(spec["label"], self.lcid)
        if "description" in a["changes"]:
            body["Description"] = make_label(spec["description"], self.lcid)
        self.put(f"GlobalOptionSetDefinitions({mid})", body)
        self.touched_choices.add(name)

    def create_option(self, a):
        self.post("InsertOptionValue", {
            "OptionSetName": a["choice"].lower(), "Value": a["value"],
            "Label": make_label(a["label"], self.lcid), "SolutionUniqueName": self.solution,
        }, solution=False)
        self.touched_choices.add(a["choice"])

    def update_option(self, a):
        self.post("UpdateOptionValue", {
            "OptionSetName": a["choice"].lower(), "Value": a["value"],
            "Label": make_label(a["changes"]["label"][1], self.lcid),
            "MergeLabels": True, "SolutionUniqueName": self.solution,
        }, solution=False)
        self.touched_choices.add(a["choice"])

    def create_table(self, a):
        t = self.tables[a["name"].lower()]
        pname, pcol = next((n, c) for n, c in t["columns"].items() if c.get("primary"))
        primary = {"@odata.type": "Microsoft.Dynamics.CRM.StringAttributeMetadata",
                   "SchemaName": pname, "DisplayName": make_label(pcol["label"], self.lcid),
                   "RequiredLevel": {"Value": REQ_TO_API[_req_level(pcol)]},
                   "MaxLength": pcol.get("max_length", 100), "FormatName": {"Value": "Text"},
                   "IsPrimaryName": True}
        if pcol["type"] == "autonumber":
            primary["AutoNumberFormat"] = pcol["format"]
        if pcol.get("description"):
            primary["Description"] = make_label(pcol["description"], self.lcid)
        ttype = t.get("table_type", "standard")
        body = {
            "@odata.type": "Microsoft.Dynamics.CRM.EntityMetadata",
            "SchemaName": t["key"],
            "DisplayName": make_label(t["label"], self.lcid),
            "DisplayCollectionName": make_label(t.get("label_plural") or {l: v + "s" for l, v in
                                                                           loc(t["label"], self.lcid).items()},
                                                self.lcid),
            "Description": make_label(t.get("description", t["label"]), self.lcid),
            "OwnershipType": "OrganizationOwned" if t.get("ownership") == "org" else "UserOwned",
            "IsActivity": ttype == "activity",
            "HasActivities": False, "HasNotes": True,
            "IsAuditEnabled": _bool_prop(t.get("auditing", False)),
            "Attributes": [primary],
        }
        if ttype == "elastic":
            body["TableType"] = "Elastic"
        # Created directly in the solution through the MSCRM.SolutionUniqueName header —
        # no read-after-write lookup needed.
        self.post("EntityDefinitions", body)
        self.touched_tables.add(t["key"].lower())

    def update_table(self, a):
        t = self.tables[a["name"].lower()]
        if a.get("solution_component"):
            self.add_component(self.table_id(t["key"]), 1)
            return
        body = self.api.get(f"EntityDefinitions(LogicalName='{t['key'].lower()}')")
        ch = a["changes"]
        if "label" in ch:
            body["DisplayName"] = make_label(t["label"], self.lcid)
        if "label_plural" in ch:
            body["DisplayCollectionName"] = make_label(t["label_plural"], self.lcid)
        if "description" in ch:
            body["Description"] = make_label(t["description"], self.lcid)
        if "auditing" in ch:
            body["IsAuditEnabled"] = {**(body.get("IsAuditEnabled") or {}), "Value": ch["auditing"][1]}
        self.put(f"EntityDefinitions({body['MetadataId']})", body)
        self.touched_tables.add(t["key"].lower())

    def create_column(self, a):
        spec = self.column_spec(a["table"], a["name"])
        self.post(f"EntityDefinitions(LogicalName='{a['table'].lower()}')/Attributes",
                  self.attr_payload(a["name"], spec))
        if spec.get("primary_image"):
            # IsPrimaryImage is ignored on create when the table already has an image column.
            self.update_column({**a, "type": "image", "changes": {"primary_image": [False, True]}})
        self.touched_tables.add(a["table"].lower())

    def update_column(self, a):
        odata = ODATA_TYPE[a["type"]]
        tbase = f"EntityDefinitions(LogicalName='{a['table'].lower()}')"
        body = self.api.get(f"{tbase}/Attributes(LogicalName='{a['name'].lower()}')/Microsoft.Dynamics.CRM.{odata}")
        body["@odata.type"] = f"Microsoft.Dynamics.CRM.{odata}"
        put_needed = False
        for field, (_old, new) in a["changes"].items():
            put_needed = put_needed or field not in BOOL_OPTION_VALUE
            if field in BOOL_OPTION_VALUE:  # option labels are not part of the column definition
                self.post("UpdateOptionValue", {
                    "EntityLogicalName": a["table"].lower(), "AttributeLogicalName": a["name"].lower(),
                    "Value": BOOL_OPTION_VALUE[field], "Label": make_label(new, self.lcid),
                    "MergeLabels": True, "SolutionUniqueName": self.solution,
                }, solution=False)
            elif field == "formula":
                body["FormulaDefinition"] = new
            elif field == "label":
                body["DisplayName"] = make_label(new, self.lcid)
            elif field == "description":
                body["Description"] = make_label(new, self.lcid)
            elif field == "required_level":
                body["RequiredLevel"] = {**(body.get("RequiredLevel") or {}), "Value": REQ_TO_API[new]}
            elif field == "auditing":
                body["IsAuditEnabled"] = {**(body.get("IsAuditEnabled") or {}), "Value": new}
            elif field == "searchable":
                body["IsValidForAdvancedFind"] = {**(body.get("IsValidForAdvancedFind") or {}), "Value": new}
            elif field == "max_length":
                body["MaxLength"] = new
            elif field == "min":
                body["MinValue"] = new
            elif field == "max":
                body["MaxValue"] = new
            elif field == "precision":
                body["Precision"] = new
            elif field == "precision_source":
                body["PrecisionSource"] = PRECISION_SOURCE_TO_API[new]
            elif field == "display":
                body["Format"] = "DateOnly" if new == "date" else "DateAndTime"
            elif field == "primary_image":
                body["IsPrimaryImage"] = True
            elif field == "format":
                body["AutoNumberFormat"] = new
            elif field == "default":
                body["DefaultValue" if a["type"] == "boolean" else "DefaultFormValue"] = new
            elif field == "behavior":
                body["DateTimeBehavior"] = {"Value": BEHAVIOR_TO_API[new]}
                if new == "dateonly":
                    body["Format"] = "DateOnly"
        if put_needed:
            self.put(f"{tbase}/Attributes({body['MetadataId']})", body)
        self.touched_tables.add(a["table"].lower())

    # Dataverse validates a formula after the write returns: re-read the column until the
    # stored definition matches the model, and fail explicitly otherwise.
    FORMULA_WAITS = (2, 4, 8, 15, 30)

    def create_formula(self, a):
        spec = self.column_spec(a["table"], a["name"])
        self.create_column(a)
        self.await_formula(a["table"], a["name"], spec)

    def update_formula(self, a):
        spec = self.column_spec(a["table"], a["name"])
        self.update_column(a)
        self.await_formula(a["table"], a["name"], spec)

    def await_formula(self, table, column, spec):
        want = normalise_formula(spec["formula"])
        odata = ODATA_TYPE[desired_column(spec)["result_type"]]
        path = (f"EntityDefinitions(LogicalName='{table.lower()}')/Attributes(LogicalName='{column.lower()}')"
                f"/Microsoft.Dynamics.CRM.{odata}?$select=LogicalName,SourceType,FormulaDefinition")
        seen = "column not readable yet"
        for wait in (0,) + self.FORMULA_WAITS:
            time.sleep(wait)
            attr = self.api.get_or_none(path)
            if attr is None:
                continue
            got = normalise_formula(attr.get("FormulaDefinition"))
            if attr.get("SourceType") == SOURCE_FORMULA and got == want:
                return
            seen = f"SourceType {attr.get('SourceType')}, FormulaDefinition \"{got}\""
        raise RuntimeError(f"formula column {table}.{column} was not accepted by Dataverse — expected "
                           f"\"{want}\", found {seen}. Check the formula (column names, result type) "
                           f"in the maker portal.")

    def create_lookup(self, a):
        spec = self.column_spec(a["table"], a["name"])
        lookup = {"@odata.type": "Microsoft.Dynamics.CRM.LookupAttributeMetadata",
                  "SchemaName": a["name"],
                  "DisplayName": make_label(spec["label"], self.lcid),
                  "RequiredLevel": {"Value": REQ_TO_API[_req_level(spec)]}}
        if spec.get("description"):
            lookup["Description"] = make_label(spec["description"], self.lcid)
        local = a["name"].split("_", 1)[1]
        rel_name = f"{a['table']}_{local}"  # deterministic, always publisher-prefixed
        self.post("RelationshipDefinitions", {
            "@odata.type": "Microsoft.Dynamics.CRM.OneToManyRelationshipMetadata",
            "SchemaName": rel_name,
            "ReferencedEntity": spec["target"].lower(),
            "ReferencingEntity": a["table"].lower(),
            "CascadeConfiguration": cascade_to_api(expand_cascade(spec["cascade"])),
            "Lookup": lookup,
        })
        self.touched_tables.add(a["table"].lower())

    def update_lookup(self, a):
        rel = a.get("relationship")
        if not rel:
            raise RuntimeError(f"relationship for {a['table']}.{a['name']} not found on the server")
        body = self.api.get(f"RelationshipDefinitions(SchemaName='{rel}')"
                            "/Microsoft.Dynamics.CRM.OneToManyRelationshipMetadata")
        body["@odata.type"] = "Microsoft.Dynamics.CRM.OneToManyRelationshipMetadata"
        for field, (_, new) in a["changes"].items():  # only cascade.<action>; Merge etc. untouched
            body["CascadeConfiguration"][CASCADE_API_KEY[field.split(".", 1)[1]]] = CASCADE_VALUE_TO_API[new]
        self.put(f"RelationshipDefinitions({body['MetadataId']})", body)
        self.touched_tables.add(a["table"].lower())

    def create_key(self, a):
        t = self.tables[a["table"].lower()]
        k = next(k for k in t.get("keys") or [] if k["schema_name"].lower() == a["name"].lower())
        # Index is built asynchronously by Dataverse.
        self.post(f"EntityDefinitions(LogicalName='{a['table'].lower()}')/Keys", {
            "SchemaName": k["schema_name"],
            "DisplayName": make_label(k.get("label", k["schema_name"]), self.lcid),
            "KeyAttributes": [c.lower() for c in k["columns"]],
        })

    def run(self, a):
        handler = getattr(self, f"{a['op']}_{a['kind']}")
        handler(a)

    def publish(self):
        if not (self.touched_tables or self.touched_choices):
            return
        xml = "<importexportxml>"
        if self.touched_tables:
            xml += "<entities>" + "".join(f"<entity>{t}</entity>" for t in sorted(self.touched_tables)) + "</entities>"
        if self.touched_choices:
            xml += "<optionsets>" + "".join(f"<optionset>{c.lower()}</optionset>"
                                            for c in sorted(self.touched_choices)) + "</optionsets>"
        xml += "</importexportxml>"
        self.post("PublishXml", {"ParameterXml": xml}, solution=False)


def cmd_apply(args):
    saved = read_plan(args.plan_file)
    if saved.get("plan_version") != PLAN_VERSION:
        print_status("stale-plan", reason="the plan file was written by another version of the tool",
                     fix="re-run plan, show the new plan to the user and get a new confirmation")
        return 1
    _model_dir, model, _env, api, fresh = compute_plan(args.model, env_args=env_inputs(args))
    if _canonical(fresh) != _canonical(saved):
        print_status("stale-plan", reason="the model or the environment changed since the plan was computed",
                     fix="re-run plan, show the new plan to the user and get a new confirmation")
        return 1
    if fresh["blocked"]:
        print_status("blocked", reason="the plan contains blocked changes",
                     fix="change the model so nothing is blocked, then re-run plan")
        return 1
    if not fresh["actions"]:
        print_status("no-changes")
        return 0

    # Every read from here on follows our own writes: bypass the metadata cache.
    api.strong = True
    applier = Applier(api, model)
    done, failure = 0, None
    print(bold(f"Applying {len(fresh['actions'])} change(s) to {fresh['env_url']} ({fresh['solution']})"))
    for a in fresh["actions"]:
        target = f"{a['table']}.{a['name']}" if a.get("table") else a["name"]
        try:
            applier.run(a)
            done += 1
            print(f"  {green('✓')} {a['op']:<6} {a['kind']:<7} {target}", flush=True)
        except (ApiError, RuntimeError, KeyError, StopIteration) as e:
            failure = e
            print(f"  {red('✗')} {a['op']:<6} {a['kind']:<7} {target}\n      {e}", flush=True)
            break
    try:
        applier.publish()
        print(f"  {green('✓')} publish")
    except ApiError as e:
        print(f"  {red('✗')} publish: {e}")
        failure = failure or e

    print(f"\n{done}/{len(fresh['actions'])} change(s) applied.")
    if failure:
        print_status("error", reason=f"stopped at the first failure: {failure}",
                     fix="see 'Common Dataverse errors' in references/plan-apply.md, fix the cause, then re-run plan")
        return 1
    _, _, _, _, after = compute_plan(args.model, strong=True, env_args=env_inputs(args), api=api)
    if after["actions"] or after["blocked"]:
        # Read with Consistency: Strong, so this is a real gap, not cache lag.
        print(red("Post-apply check FAILED — the environment still differs from the model "
                  "after apply (read with Consistency: Strong, so this is not a cache delay). "
                  "Remaining differences:"))
        render_plan(after)
        print_status("error", reason="the environment still differs from the model after apply",
                     fix="investigate the remaining differences above; do not retry blindly")
        return 1
    print(green("Post-apply plan is empty — the environment matches the model."))
    print_status("applied")
    return 0


# --------------------------------------------------------------------------- #
# Entry point
# --------------------------------------------------------------------------- #
def main(argv=None):
    ap = argparse.ArgumentParser(prog="dv_metadata.py", description=__doc__.split("\n\n")[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("doctor", help="check tooling, az session, dev guard and solution")
    p.add_argument("model", nargs="?", help="model dir (enables the solution check)")
    add_env_args(p)
    p = sub.add_parser("validate", help="offline validation of the model or one file")
    p.add_argument("path")
    p = sub.add_parser("plan", help="read-only diff against the dev environment")
    p.add_argument("model")
    p.add_argument("--out", help=f"plan file (default <repo-root>/{PLAN_DIR}/plan.json)")
    p.add_argument("--json", action="store_true", help="machine-readable output")
    p.add_argument("--detailed-exitcode", action="store_true",
                   help="CI: exit 2 when changes are pending, 1 when blocked (default: 0 once computed)")
    add_env_args(p)
    p = sub.add_parser("apply", help="execute a saved plan (aborts if stale)")
    p.add_argument("model")
    p.add_argument("--plan-file", required=True)
    add_env_args(p)
    args = ap.parse_args(argv)
    ensure_deps(REQUIREMENTS)
    return run_command({"doctor": cmd_doctor, "validate": cmd_validate,
                        "plan": cmd_plan, "apply": cmd_apply}[args.cmd], args)


if __name__ == "__main__":
    sys.exit(main())
