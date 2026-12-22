"""Random inputs and what the Python tool makes of them, as JSON lines on stdout.

    python3 corpus.py <seed> <count>

corpus.ts replays every line with the TypeScript code. Same seed, same lines.
"""
import contextlib
import copy
import datetime
import difflib
import importlib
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

PLUGINS = Path(__file__).resolve().parents[3] / "plugins"
RNG = random.Random(int(sys.argv[1]))
COUNT = int(sys.argv[2])


def read_tree(folder):
    return {p.relative_to(folder).as_posix(): p.read_text(encoding="utf-8") for p in sorted(folder.rglob("*")) if p.is_file()}


class Domain:
    """The Python tools of a plugin, their samples, and what the random changes put in them."""

    def __init__(self, name, model, doc_command, name_filter, values, keys, contents, extra_tags=(), validate="validate_model",
                 folder_option="--model"):
        self.validate, self.folder_option = validate, folder_option
        skill = PLUGINS / f"dataverse-{name}-as-code" / "skills" / f"dvac-{name}"
        for suffix in ("-solution", "-docs"):
            sys.path.insert(0, str(skill.with_name(skill.name + suffix) / "scripts"))
        self.name = name
        script = "plugin" if name == "plugins" else name
        self.solution = self.docs = None  # rows aren't in a solution
        if doc_command:
            self.solution = importlib.import_module(f"dv_{script}_solution")
            self.docs = importlib.import_module(f"dv_{script}_docs")
            self.tool = getattr(self.solution, model)
        else:
            sys.path.insert(0, str(skill / "scripts"))
            self.tool = importlib.import_module(model)
        self.doc_command, self.name_filter = doc_command, name_filter
        self.values, self.keys, self.contents, self.extra_tags = values, keys, contents, extra_tags
        self.samples = read_tree(skill / "references" / "samples")
        self.xml = self.solution and read_tree(skill.with_name(f"dvac-{name}-solution") / "tests" / "fixtures" / "prfx_crm_Core")


METADATA = Domain(
    "metadata", "dvm", "erd", ["--tables", "prfx_crm_order"],
    values=[None, "", "x", "prfx_x", "prfx_crm_Order", "prfx_crm_Customer", "OTHER_x", "user", "org", "elastic", 0, 1, -1, 5,
        4001, 100000000, 100000009, 1.0, 2.5, 99999999999999999999, True, False, [], ["prfx_amount"], ["prfx_x", "prfx_x"],
        {}, {"1033": "A"}, {1033: "A", 1036: "B"}, {1036: "B"}, {"en": "A"}, "text", "email", "autonumber", "multiline",
        "integer", "decimal", "money", "boolean", "date", "datetime", "choice", "multichoice", "lookup", "file", "image",
        "formula", "parental", "restrict", "referential", {"delete": "all"}, {"delete": "restrict", "share": "active"},
        {"delete": "none"}, {"share": "all"}, "dateonly", "userlocal", "fixed", "currency", "recommended", "required",
        "prfx_amount * 2", "prfx_AmountWithTax + prfx_nope", "prfx_crm_choice_Industry", "#FFFFFF", "red", "fr", "zz",
        [1033, 1036], [1036], "é" * 3, "1.0", "A{SEQNUM:4}", {"prfx_New": {"label": "New", "type": "text"}},
        [{"value": 1, "label": "a"}, {"value": 1, "label": "A"}], {"label": "L"}],
    keys=["label", "label_plural", "description", "type", "result_type", "formula", "required", "required_level", "primary",
        "default", "min", "max", "precision", "precision_source", "max_length", "format", "choice", "target", "cascade",
        "behavior", "display", "auditing", "searchable", "true_label", "false_label", "max_size_kb", "primary_image",
        "on_delete", "ownership", "table_type", "key", "keys", "columns", "options", "color", "value", "choices", "locale",
        "languages", "publisher", "prefix", "scope", "solution", "version", "extra", 12, "prfx_Extra", "schema_name"],
    contents=["", "0", "1", "2", "3", "-1", "7", "100000001", "nvarchar", "ntext", "int", "decimal", "money", "bit", "datetime",
        "picklist", "multiselectpicklist", "lookup", "file", "image", "owner", "text", "email", "date", "textarea",
        "duration", "none", "required", "systemrequired", "recommended", "OrgOwned", "Elastic", "0.5", "2147483647",
        "prfx_crm_choice_Industry", "prfx_crm_Order", "Account", "prfx_Other", "Restrict", "Cascade", "Active",
        "PrimaryName|ValidForForm", "PrimaryImage|ValidForAdvancedFind", " x ", "=prfx_amount * 3", "a &amp; b"],
    extra_tags=["Behavior", "Format", "SourceType", "IsAuditEnabled", "Accuracy", "AccuracySource", "MaxLength", "MaxValue",
        "MinValue", "AppDefaultValue", "OptionSetName", "AutoNumberFormat", "IsActivity", "TableType", "DisplayMask"])
SECURITY = Domain(
    "security", "dvs", "doc", ["--roles", "order CLERK,nobody"],
    values=[None, "", "x", " x", "user", "business_unit", "parent_child", "organization", "none", "everyone", "Global", 0, 1, -1,
            1.5, True, False, [], ["user"], {}, {"read": "user"}, {"read": "none", "append_to": "parent_child"}, {"update": "user"},
            {"prvReadAccount": "user"}, {1: "user"}, {None: "user"}, {"account": {"read": "user"}}, {"account": None},
            "team_only", "direct_and_team", "Order Manager", "order CLERK", "Rôle | \"A\" #1", "a\n b", "é" * 3, "1.0", 12],
    keys=["name", "description", "member_inheritance", "tables", "privileges", "create", "read", "write", "delete", "append",
          "append_to", "assign", "share", "update", "account", "Account", "prfx_crm_order", "systemuser", "team",
          "prvReadAccount", "prvreadaccount", "prvAppendToprfx_crm_Order", "prvBulkDelete", "prvexporttoexcel", "prv", "extra",
          "version", "solution", 12, True, None],
    contents=["", "0", "1", "2", "-1", "٣", " 1 ", "Basic", "Local", "Deep", "Global", "basic", "None", "toString", "Order Clerk",
              "ORDER manager", " Order Clerk ", "Rôle \"B\"", "a &amp; b", "prvReadAccount", "prvreadprfx_crm_order",
              "prvAppendToprfx_crm_Order", "prvAppendprfx_crm_Customer", "prvAssignprfx_crm_Customer", "prvReadTeam",
              "prvBulkDelete", "prfx_crm_Order", "Account", "prfx_Other"])
PLUGINS_DOMAIN = Domain(
    "plugins", "dvp", "doc", [], validate="validate_path", folder_option="--root",
    values=[None, "", "x", " x", "prfx_X", "PRFX_x", "other_x", 0, 1, 10, -1, 1.5, 30, True, False, [], ["prfx_b", "PRFX_a"], [""], {},
            {"id": None}, {"name": "X", "nupkg": "bin/*.nupkg"}, {"name": "X", "dll": "bin/X.dll"}, "Create", "update", "Delete",
            "Associate", "SetState", "prfx_crm_RecalculateOrder", "RetrieveMultiple", "none", "account", "Account",
            "pre-validation", "pre-operation", "post-operation", "main-operation", "sync", "async", "async-only", "sync-and-async",
            "global", "entity", "entitycollection", "pre", "post", "both", "PreImage", "preimage", "string", "money",
            "entityreference", "guid", "Contoso.Crm.Plugins.OrderPreCreate", "Contoso.Crm.Plugins.PluginBase", "Nope.Class",
            "Legacy.Plugins.AccountAddressSync", "Rôle | \"A\" #1", "a\n b", "1.0", "é" * 3,
            [{"name": "I", "type": "pre"}, {"name": "i", "type": "post", "attributes": ["a"]}],
            [{"plugin": "Legacy.Plugins.AccountAddressSync", "message": "Create", "stage": "post-operation"}],
            {"Reason": {"type": "string"}, "reason": {"type": "integer"}}, {"New": None}],
    keys=["name", "id", "nupkg", "dll", "plugin", "message", "table", "stage", "mode", "rank", "filtering_attributes",
          "configuration", "description", "async_auto_delete", "enabled", "images", "type", "alias", "attributes",
          "message_property", "binding", "bound_table", "is_function", "is_private", "allowed_steps", "workflow_enabled",
          "execute_privilege", "display_name", "request", "response", "optional", "package", "assembly", "steps", "custom_apis",
          "publisher", "prefix", "solution", "version", "prfx_crm_Other", "Reason", "extra", 12, True, None],
    contents=["", "0", "1", "2", "3", "10", "20", "30", "40", "-1", " 1 ", "True", "false", "Create", "update", "account", "none",
              "prfx_b,prfx_a", " PRFX_a , ", "Contoso.Crm.Plugins.OrderPreCreate", "Nope.Class", "prfx_crm_RecalculateOrder",
              "3f1d2c4b-0000-4000-8000-000000000001", "{0B0A0001-0000-4000-8000-000000000011}", "a &amp; b", "Legacy.Plugins",
              "é \"x\"", "Target", "prfx_crm_Core", "PreImage"],
    extra_tags=["Configuration", "Description", "AsyncAutoDelete", "StateCode", "Rank", "Mode", "Stage", "FilteringAttributes"])
DATA = Domain(
    "data", "dv_data", None, [], validate="validate_root",
    values=[None, "", "x", " x", "all", "none", "delete", "deactivate", "prfx_origin eq 1", 0, 1, -1, 1.0, 1.5, True, False, [], {}, [1, 2],
            [1, "a"], ["sync"], ["sync", "flows", "sync"], ["other"], "prfx_code", ["prfx_code"], ["prfx_code", "prfx_name"],
            ["prfx_code", "prfx_code"], [None], "EU", "eu", "SUPPORT_EMAIL", datetime.date(2024, 1, 31),
            datetime.datetime(2024, 1, 31, 8, 0, 0, 5000), datetime.datetime(2024, 1, 31, 8, tzinfo=datetime.timezone.utc),
            {"ref": "prfx_region"}, {"ref": "prfx_region", "key": {"prfx_code": "EU"}}, {"ref": "prfx_region", "key": {"prfx_code": "ZZ"}},
            {"ref": "prfx_region", "key": {"prfx_name": "Europe"}}, {"ref": "team", "match": {"name": None}}, {"ref": "team", "match": {}},
            {"ref": "Team", "key": {"a": 1}, "match": {"a": 1}}, {"ref": "prfx_region", "key": {"prfx_code": ["EU"]}},
            "00000000-0000-0000-0000-000000000001", "{00000000-0000-0000-0000-000000000001}", "a\n b", "é" * 3, "Ünï", "1.0",
            [{"prfx_code": "EU"}, {"prfx_code": "eu", "prfx_name": 1}], [{"prfx_code": 1}, {"prfx_code": "1"}, {"prfx_code": 1.0}]],
    keys=["table", "key", "rows", "deletion", "delete_filter", "bypass", "ref", "match", "prfx_code", "prfx_name", "prfx_Code",
          "prfx_regionid", "prfx_regionid@odata.bind", "ownerid", "statecode", "statuscode", "prfx_regionid ", "extra", 12, True, None],
    contents=[])
DOMAINS = [METADATA, SECURITY, PLUGINS_DOMAIN, DATA]


def with_projects(samples):
    """The files of a plug-in are next to its project, whose sources name the classes."""
    files = {}
    for name, source in samples.items():
        project = name.split(".dv.")[0]
        files[f"src/{project}/{name}"] = source
        files[f"src/{project}/{project}.csproj"] = "<Project/>\n"
        classes = dict.fromkeys(re.findall(rf"plugin: {re.escape(project)}\.(\w+)", source))
        files[f"src/{project}/Plugins.cs"] = "using System; // class Unused : IPlugin {}\n" + f"namespace {project}\n{{\n" + \
            "    public abstract class PluginBase : IPlugin { }\n" + \
            "".join(f"    public sealed class {c} : PluginBase\n    {{\n    }}\n" for c in classes) + "}\n"
    return files


PLUGINS_DOMAIN.samples = with_projects(PLUGINS_DOMAIN.samples)


def attempt(fn, *args):
    try:
        return {"ok": fn(*args)}
    except Exception as e:  # noqa: BLE001 - the error is the expected result
        return {"error": str(e), "kind": type(e).__name__}


# --------------------------------------------------------------------------- #
# YAML, JSON, repr
# --------------------------------------------------------------------------- #
TEXTS = [f.read_text(encoding="utf-8") for f in sorted(PLUGINS.rglob("*.yaml"))] + [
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
            "handwritten": yaml.dump(v, Dumper=METADATA.solution._dumper(yaml), **options),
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
    return {"case": "formula", "text": source, "normal": METADATA.tool.normalise_formula(source),
            "refs": METADATA.tool.formula_refs(source)}


def containers(node):
    found = [node] if isinstance(node, (dict, list)) and node else []
    for child in (node.values() if isinstance(node, dict) else node if isinstance(node, list) else []):
        found += containers(child)
    return found


def change(doc, domain):
    found = containers(doc)
    if not found:
        return
    node, new = RNG.choice(found), copy.deepcopy(RNG.choice(domain.values))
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
            node[RNG.choice(domain.keys)] = new


CODE = ["class ", "class A", " : ", "IPlugin", "PluginBase", ", ", "<T>", "{", "}", "\n", " ", "//", "/*", "*/", "namespace B;", "where T : ",
        "Contoso.", "é", ".", "namespace ", "\ufeff", "\u00a0", "\"", "partial class OrderPreCreate {"]


def changed_text(source, tokens):
    at = RNG.randint(0, len(source))
    return source[:at] + RNG.choice(tokens) + source[at + RNG.choice([0, 0, 1, 5, 20]):]


def changed_file(name, source, domain, times=1):
    if name.endswith(".yaml"):
        return changed_yaml(source, domain, times)
    for _ in range(times):
        source = changed_text(source, CODE)
    return source


def changed_yaml(source, domain, times=1):
    doc = yaml.safe_load(source)
    for _ in range(times):
        change(doc, domain)
    return yaml.dump(doc, sort_keys=False, allow_unicode=True)


def model_case(domain, folder):
    names = list(domain.samples)
    changed = [RNG.choice(names) for _ in range(RNG.choice([1, 1, 2]))]
    files = {name: changed_file(name, source, domain, RNG.choice([1, 1, 2, 3])) if name in changed else source
             for name, source in domain.samples.items()}
    shutil.rmtree(folder, ignore_errors=True)
    write_all(folder, files)

    def validate():
        report = getattr(domain.tool, domain.validate)(folder)
        return {"errors": report.errors, "warnings": report.warnings}
    return {"case": "model", "domain": domain.name, "files": files, "result": attempt(validate)}


# --------------------------------------------------------------------------- #
# Import, compare and documentation with a changed solution
# --------------------------------------------------------------------------- #
def changed_xml(source, contents, extra_tags):
    kind = RNG.random()
    if kind < .5:  # the text of an element
        found = list(re.finditer(r">([^<>\n]*)</", source))
        if found:
            m = RNG.choice(found)
            return source[:m.start(1)] + RNG.choice(contents) + source[m.end(1):]
    if kind < .65:  # an attribute
        m = RNG.choice(list(re.finditer(r'="([^"]*)"', source)))
        return source[:m.start(1)] + RNG.choice(contents + ["1036", "1033", "1031"]) + source[m.end(1):]
    if kind < .85 and extra_tags and "<IsCustomField>" in source:  # one more field in a column
        at = RNG.choice([m.start() for m in re.finditer("<IsCustomField>", source)])
        tag = RNG.choice(extra_tags)
        return source[:at] + f"<{tag}>{RNG.choice(contents)}</{tag}>" + source[at:]
    lines = source.split("\n")  # one line less
    del lines[RNG.randrange(len(lines))]
    return "\n".join(lines)


def run(domain, folder, *argv):
    out, err, here = io.StringIO(), io.StringIO(), os.getcwd()
    os.chdir(folder)
    try:
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            try:
                tool = domain.docs if argv[0] == domain.doc_command else domain.solution
                code = tool.main(list(argv))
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


def solution_case(domain, folder):
    files = {f"solution/{name}": source for name, source in domain.xml.items()}
    for _ in range(RNG.choice([1, 2, 3, 5])):
        name = RNG.choice([n for n in files if n.endswith(".xml")])
        # Every step has a name; without one, the Python tool stops with a KeyError.
        files[name] = changed_xml(files[name], domain.contents, domain.extra_tags).replace('Step Name=""', 'Step Name="x"')
    if RNG.random() < .7:
        files.update({f"model/{name}": source for name, source in domain.samples.items()})
        if RNG.random() < .7:
            name = "model/" + RNG.choice(list(domain.samples))
            files[name] = changed_file(name, files[name], domain)
    names = RNG.choice([[], [], [], domain.name_filter])
    commands = [[name, "solution", domain.folder_option, "model", *names, *more]
                for name, more in (("compare", []), ("import", []), ("import", ["--write"]), ("compare", ["--detailed-exitcode"]))]
    commands.append([domain.doc_command, "model"])
    shutil.rmtree(folder, ignore_errors=True)
    write_all(folder, files)
    runs = [attempt(run, domain, folder, *argv) for argv in commands]
    after = {f"model/{name}": source for name, source in read_tree(folder / "model").items()}
    return {"case": "solution", "domain": domain.name, "files": files, "commands": commands, "runs": runs, "after": after}


def main():
    sys.stdout.reconfigure(encoding="utf-8", newline="\n")
    folder = Path(tempfile.mkdtemp()).resolve()
    try:
        for _ in range(COUNT):
            cases = [yaml_case(), value_case(), diff_case(), formula_case()]
            for domain in DOMAINS:
                cases.append(model_case(domain, folder / "model"))
                if domain.solution:
                    cases.append(solution_case(domain, folder / "solution"))
            for case in cases:
                print(json.dumps(case))
    finally:
        shutil.rmtree(folder)


main()
