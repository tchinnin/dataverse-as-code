"""Random inputs and what the Python tool makes of them, as JSON lines on stdout.

    python3 corpus.py <seed> <count>

corpus.ts replays every line with the TypeScript code. Same seed, same lines.
"""
import contextlib
import copy
import difflib
import io
import json
import os
import random
import re
import shutil
import sys
import tempfile
from pathlib import Path

import yaml

SKILLS = Path(__file__).resolve().parents[3] / "plugins" / "dataverse-metadata-as-code" / "skills"
sys.path.insert(0, str(SKILLS / "dvac-metadata-solution" / "scripts"))
import dv_metadata_solution as solution  # noqa: E402

dv = solution.dvm
SAMPLES = SKILLS / "dvac-metadata" / "references" / "samples"
RNG = random.Random(int(sys.argv[1]))
COUNT = int(sys.argv[2])


def attempt(fn, *args):
    try:
        return {"ok": fn(*args)}
    except Exception as e:  # noqa: BLE001 - the error is the expected result
        return {"error": str(e), "kind": type(e).__name__}


# --------------------------------------------------------------------------- #
# YAML, JSON, repr
# --------------------------------------------------------------------------- #
TEXTS = [f.read_text(encoding="utf-8") for f in sorted(SKILLS.parents[1].rglob("*.yaml"))] + [
    "a: 0777\nb: 0x1F\nc: 1:30\nd: 1_000\ne: 1.0\nf: 1e3\ng: 1.5e+3\nh: .5\ni: -.inf\nj: 08\nk: 0b11\nl: +12\n",
    "a: yes\nb: No\nc: on\nd: 'on'\ne: ~\nf: null\ng:\nh: 2024-01-31\ni: 2024-01-31T10:20:30Z\n"
    "j: 2001-12-14 21:59:43.10 -5\nk: y\nl: =\nm: 12345678901234567890\nn: 190:20:30.15\n",
    "- &x {a: 1, b: [1,2,'q']}\n- *x\n- <<: *x\n  b: 3\n- [a: b, c]\n- {? x : y, z}\n- !!str 12\n- !!int '7'\n- !foo bar\n",
    "s: |\n  line1\n   line2\n\n  l3\nt: >-\n  fold\n  more\n\n  x\nu: |+2\n    k\n\nv: \"a\\tb\\x41\\u00e9 \\\n"
    "   cont\"\nw: 'it''s\n  folded'\n",
    "%YAML 1.1\n%TAG ! tag:x,2000:\n---\na: 1\n...\n---\nb\n",
    "? a\n: - b\n  -\n    - c\n? [x, y]\n: z\n",
    "1033: A\n'1036': B\n1.0: x\n1: y\ntrue: z\n",
]
TOKENS = [":", "- ", "\n", " ", "  ", '"', "'", "#", "{", "}", "[", "]", ",", "&a", "*a", "!", "|", ">", "%", "@", "`",
          "?", "0", "1", "_", "yes", "é", "\u2028", "\x85", "\t", "---", "...", "<<: ", "\\", "😀", ".", "=", "~",
          "\x01", "\ufeff"]
PIECES = ["a", "b", " ", "  ", "\n", ":", ": ", "#", " #", "-", "- ", '"', "'", "\\", "é", "\t", "\u2028", "\x85", "\xa0",
          "😀", "\ufeff", "\x07", "1", "0", "yes", "null", "2024-01-01", "word ", "lorem ipsum ", "{", "}", ",", "[", "?",
          "|", ">", "%", "@", "`", "!", "&", "*", "=", "<<", "~", ".", "\r", "---", "..."]
SCALARS = [1, 0, -5, 1.0, 1.5, 1e20, 1e-7, 123456789012345678901, True, False, None, float("inf"), 0.1, 1e16, -0.0,
           3.14159e-5, 123456.789]


def edited_yaml():
    text = RNG.choice(TEXTS)
    for _ in range(RNG.choice([0, 1, 1, 2, 3])):
        if RNG.random() < .3 and len(text) > 200:
            at = RNG.randrange(len(text) - 100)
            text = text[at:at + RNG.randint(20, 300)]
        at = RNG.randint(0, len(text))
        text = text[:at] + RNG.choice(TOKENS) + text[at + RNG.choice([0, 0, 1, 2, 5]):]
    return text


def text():
    return "".join(RNG.choice(PIECES) for _ in range(RNG.choice([0, 1, 1, 2, 3, 5, 8, 40])))


def value(depth=0):
    kind = RNG.random()
    if depth > 3 or kind < .5:
        return text()
    if kind < .6:
        return RNG.choice(SCALARS)
    if kind < .8:
        return [value(depth + 1) for _ in range(RNG.randint(0, 4))]
    return {text(): value(depth + 1) for _ in range(RNG.randint(0, 4))}


def yaml_case():
    source = edited_yaml()
    return {"case": "yaml", "text": source, "result": attempt(lambda: repr(yaml.safe_load(source)))}


def value_case():
    # Through JSON first: both sides start from the same text.
    source = json.dumps(value(), ensure_ascii=False)
    v = json.loads(source)
    options = dict(sort_keys=False, allow_unicode=True, width=120)
    return {"case": "value", "text": source, "repr": repr(v), "yaml": yaml.dump(v, Dumper=yaml.SafeDumper, **options),
            "handwritten": yaml.dump(v, Dumper=solution._dumper(yaml), **options),
            "json": json.dumps(v, indent=2, ensure_ascii=False), "sorted": json.dumps(v, sort_keys=True, ensure_ascii=False),
            "ascii": json.dumps(v)}


# --------------------------------------------------------------------------- #
# Diffs and formulas
# --------------------------------------------------------------------------- #
def diff_case():
    size = RNG.choice([0, 1, 5, 20, 20, 60, 260])
    before = [RNG.choice("abcdefgh") * RNG.randint(1, 2) for _ in range(size)]
    after = list(before)
    for _ in range(RNG.randint(0, 6)):
        at = RNG.randint(0, len(after))
        after[at:at + RNG.randint(0, 3)] = [RNG.choice("abcdefghxyz") for _ in range(RNG.randint(0, 3))]
    lines = list(difflib.unified_diff(before, after, lineterm="", n=2))[2:]
    return {"case": "diff", "before": before, "after": after, "lines": lines}


FORMULA = ["If(", ")", "prfx_a", "prfx_B", "'q r'", '"s  ""t"', " ", "\n", "  ", "// c\n", "/* d */", ".", "=", "*", "1.2",
           "é", "x1", "²", '"', "'", ">", "\t", "/", ",", "٣", "_z", "\u3000", "//", "/*"]


def formula_case():
    source = "".join(RNG.choice(FORMULA) for _ in range(RNG.randint(0, 12)))
    return {"case": "formula", "text": source, "normal": dv.normalise_formula(source), "refs": dv.formula_refs(source)}


# --------------------------------------------------------------------------- #
# Validation of a changed model
# --------------------------------------------------------------------------- #
FILES = sorted(p.relative_to(SAMPLES).as_posix() for p in SAMPLES.rglob("*.yaml"))
VALUES = [None, "", "x", "prfx_x", "prfx_crm_Order", "prfx_crm_Customer", "OTHER_x", "user", "org", "elastic", 0, 1, -1, 5,
          4001, 100000000, 100000009, 1.0, 2.5, 99999999999999999999, True, False, [], ["prfx_amount"], ["prfx_x", "prfx_x"],
          {}, {"1033": "A"}, {1033: "A", 1036: "B"}, {1036: "B"}, {"en": "A"}, "text", "email", "autonumber", "multiline",
          "integer", "decimal", "money", "boolean", "date", "datetime", "choice", "multichoice", "lookup", "file", "image",
          "formula", "parental", "restrict", "referential", {"delete": "all"}, {"delete": "restrict", "share": "active"},
          {"delete": "none"}, {"share": "all"}, "dateonly", "userlocal", "fixed", "currency", "recommended", "required",
          "prfx_amount * 2", "prfx_AmountWithTax + prfx_nope", "prfx_crm_choice_Industry", "#FFFFFF", "red", "fr", "zz",
          [1033, 1036], [1036], "é" * 3, "1.0", "A{SEQNUM:4}", {"prfx_New": {"label": "New", "type": "text"}},
          [{"value": 1, "label": "a"}, {"value": 1, "label": "A"}], {"label": "L"}]
KEYS = ["label", "label_plural", "description", "type", "result_type", "formula", "required", "required_level", "primary",
        "default", "min", "max", "precision", "precision_source", "max_length", "format", "choice", "target", "cascade",
        "behavior", "display", "auditing", "searchable", "true_label", "false_label", "max_size_kb", "primary_image",
        "on_delete", "ownership", "table_type", "key", "keys", "columns", "options", "color", "value", "choices", "locale",
        "languages", "publisher", "prefix", "scope", "solution", "version", "extra", 12, "prfx_Extra", "schema_name"]


def containers(node):
    found = [node] if isinstance(node, (dict, list)) and node else []
    for child in (node.values() if isinstance(node, dict) else node if isinstance(node, list) else []):
        found += containers(child)
    return found


def change(doc):
    found = containers(doc)
    if not found:
        return
    node, new = RNG.choice(found), copy.deepcopy(RNG.choice(VALUES))
    if isinstance(node, list):
        at = RNG.randrange(len(node))
        if RNG.random() < .3:
            del node[at]
        else:
            node[at] = new
    else:
        kind = RNG.random()
        if kind < .25:
            del node[RNG.choice(list(node))]
        elif kind < .5:
            node[RNG.choice(list(node))] = new
        else:
            node[RNG.choice(KEYS)] = new


def model_case(folder):
    files = {}
    changed = [RNG.choice(FILES) for _ in range(RNG.choice([1, 1, 2]))]
    for name in FILES:
        source = (SAMPLES / name).read_text(encoding="utf-8")
        if name in changed:
            doc = yaml.safe_load(source)
            for _ in range(RNG.choice([1, 1, 2, 3])):
                change(doc)
            source = yaml.dump(doc, sort_keys=False, allow_unicode=True)
        files[name] = source
        (folder / name).write_text(source, encoding="utf-8")

    def validate():
        report = dv.validate_model(folder)
        return {"errors": report.errors, "warnings": report.warnings}
    return {"case": "model", "files": files, "result": attempt(validate)}


# --------------------------------------------------------------------------- #
# Import and compare with a changed solution
# --------------------------------------------------------------------------- #
FIXTURE = SKILLS / "dvac-metadata-solution" / "tests" / "fixtures" / "prfx_crm_Core"
XML = {p.relative_to(FIXTURE).as_posix(): p.read_text(encoding="utf-8") for p in sorted(FIXTURE.rglob("*")) if p.is_file()}
CONTENTS = ["", "0", "1", "2", "3", "-1", "7", "100000001", "nvarchar", "ntext", "int", "decimal", "money", "bit", "datetime",
            "picklist", "multiselectpicklist", "lookup", "file", "image", "owner", "text", "email", "date", "textarea",
            "duration", "none", "required", "systemrequired", "recommended", "OrgOwned", "Elastic", "0.5", "2147483647",
            "prfx_crm_choice_Industry", "prfx_crm_Order", "Account", "prfx_Other", "Restrict", "Cascade", "Active",
            "PrimaryName|ValidForForm", "PrimaryImage|ValidForAdvancedFind", " x ", "=prfx_amount * 3", "a &amp; b"]
EXTRA_TAGS = ["Behavior", "Format", "SourceType", "IsAuditEnabled", "Accuracy", "AccuracySource", "MaxLength", "MaxValue",
              "MinValue", "AppDefaultValue", "OptionSetName", "AutoNumberFormat", "IsActivity", "TableType", "DisplayMask"]


def changed_xml(source):
    kind = RNG.random()
    if kind < .5:  # the text of an element
        found = list(re.finditer(r">([^<>\n]*)</", source))
        if found:
            m = RNG.choice(found)
            return source[:m.start(1)] + RNG.choice(CONTENTS) + source[m.end(1):]
    if kind < .65:  # an attribute
        m = RNG.choice(list(re.finditer(r'="([^"]*)"', source)))
        return source[:m.start(1)] + RNG.choice(CONTENTS + ["1036", "1033", "1031"]) + source[m.end(1):]
    if kind < .85 and "<IsCustomField>" in source:  # one more field in a column
        at = RNG.choice([m.start() for m in re.finditer("<IsCustomField>", source)])
        tag = RNG.choice(EXTRA_TAGS)
        return source[:at] + f"<{tag}>{RNG.choice(CONTENTS)}</{tag}>" + source[at:]
    lines = source.split("\n")  # one line less
    del lines[RNG.randrange(len(lines))]
    return "\n".join(lines)


def run(folder, *argv):
    out, err, here = io.StringIO(), io.StringIO(), os.getcwd()
    os.chdir(folder)
    try:
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            try:
                code = solution.main(list(argv))
            except SystemExit as e:
                code = 1
                err.write(str(e.code))
    finally:
        os.chdir(here)
    return {"code": code, "out": out.getvalue().replace(str(folder), "<folder>"), "err": err.getvalue()}


def write_all(folder, files):
    for name, source in files.items():
        (folder / name).parent.mkdir(parents=True, exist_ok=True)
        (folder / name).write_text(source, encoding="utf-8")


def solution_case(folder):
    files = {f"solution/{name}": source for name, source in XML.items()}
    for _ in range(RNG.choice([1, 2, 3, 5])):
        name = RNG.choice([n for n in files if n.endswith(".xml")])
        files[name] = changed_xml(files[name])
    if RNG.random() < .7:
        for name in FILES:
            files[f"model/{name}"] = (SAMPLES / name).read_text(encoding="utf-8")
        if RNG.random() < .7:
            name = "model/" + RNG.choice(FILES)
            doc = yaml.safe_load(files[name])
            change(doc)
            files[name] = yaml.dump(doc, sort_keys=False, allow_unicode=True)
    tables = RNG.choice([[], [], [], ["--tables", "prfx_crm_order"]])
    commands = [[name, "solution", "--model", "model", *tables, *more]
                for name, more in (("compare", []), ("import", []), ("import", ["--write"]), ("compare", ["--detailed-exitcode"]))]
    shutil.rmtree(folder, ignore_errors=True)
    write_all(folder, files)
    runs = [attempt(run, folder, *argv) for argv in commands]
    after = {p.relative_to(folder).as_posix(): p.read_text(encoding="utf-8")
             for p in sorted((folder / "model").rglob("*")) if p.is_file()} if (folder / "model").is_dir() else {}
    return {"case": "solution", "files": files, "commands": commands, "runs": runs, "after": after}


def main():
    sys.stdout.reconfigure(encoding="utf-8", newline="\n")
    temporary = Path(tempfile.mkdtemp()).resolve()
    folder = temporary / "model"
    (folder / "tables").mkdir(parents=True)
    try:
        for _ in range(COUNT):
            for case in (yaml_case(), value_case(), diff_case(), formula_case(), model_case(folder),
                         solution_case(temporary / "solution")):
                print(json.dumps(case))
    finally:
        shutil.rmtree(temporary)


main()
