"""Offline tests for dv_metadata.py — validator, diff engine, dev guard, hook.

Run:  python3 -m unittest discover -s <skill>/tests -v
"""
import copy
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

SKILL = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(SKILL / "scripts"))
import dv_metadata as dv  # noqa: E402

SAMPLES = SKILL / "references" / "samples"


def load_samples():
    meta, choices, tables = dv.load_model(SAMPLES)
    return {"meta": meta, "choices": choices, "tables": tables}


def mirror_server(model):
    """Server state identical to the model (what read_server would return after apply)."""
    choices = {}
    for name, spec in model["choices"].items():
        choices[name.lower()] = {
            "metadata_id": f"c-{name}", "label": spec["label"],
            "description": spec.get("description", ""),
            "options": {o["value"]: {"label": o["label"]} for o in spec["options"]},
        }
    tables = {}
    for t in model["tables"]:
        cols = {}
        primary = ""
        for cname, spec in t["columns"].items():
            want = dv.desired_column(spec)
            have = dict(want)
            have.setdefault("description", "")
            have.setdefault("auditing", True)
            have.setdefault("searchable", True)
            if want["type"] == "lookup":
                have["relationship"] = f"{t['key']}_{cname}"
            cols[cname.lower()] = have
            if spec.get("primary"):
                primary = cname.lower()
        tables[t["key"].lower()] = {
            "metadata_id": f"t-{t['key']}", "label": t["label"],
            "label_plural": t.get("label_plural"), "description": t.get("description", ""),
            "ownership": t.get("ownership", "user"), "table_type": t.get("table_type", "standard"),
            "auditing": t.get("auditing", False), "primary": primary,
            "columns": cols, "unmanaged_columns": [],
            "keys": {k["schema_name"].lower(): {"columns": sorted(c.lower() for c in k["columns"])}
                     for k in t.get("keys") or []},
        }
    components = {c["metadata_id"].lower() for c in choices.values()} | \
                 {t["metadata_id"].lower() for t in tables.values()}
    return {"components": components, "choices": choices, "tables": tables,
            "scope_choices": list(choices), "scope_tables": list(tables)}


class TestValidate(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.model = self.tmp / "dataverse" / "metadata"
        shutil.copytree(SAMPLES, self.model)

    def tearDown(self):
        shutil.rmtree(self.tmp)

    def edit(self, rel, old, new):
        p = self.model / rel
        text = p.read_text(encoding="utf-8")
        self.assertIn(old, text)
        p.write_text(text.replace(old, new, 1), encoding="utf-8")

    def errors(self):
        return "\n".join(dv.validate_model(self.model).errors)

    def test_samples_are_valid(self):
        self.assertEqual(dv.validate_model(SAMPLES).errors, [])

    def test_wrong_table_prefix(self):
        self.edit("tables/prfx_crm_Order.dv.metadata.yaml", "key: prfx_crm_Order", "key: other_Order")
        self.assertIn("must start with the publisher prefix 'prfx_'", self.errors())

    def test_naming_conventions_are_not_enforced(self):
        """Design conventions belong to the user's best practices, not to the validator."""
        self.edit("tables/prfx_crm_Order.dv.metadata.yaml", "  prfx_HasPriority:", "  prfx_crm_SourceId:")
        report = dv.validate_model(self.model)
        self.assertEqual(report.errors, [])
        self.assertFalse(any("SourceId" in w for w in report.warnings), report.warnings)

    def test_scope_must_start_with_the_prefix(self):
        self.edit("_meta.dv.metadata.yaml", "scope: prfx_crm_", "scope: other_")
        self.assertIn("publisher.scope must start with 'prfx_'", self.errors())

    def test_missing_choice_reference(self):
        self.edit("tables/prfx_crm_Order.dv.metadata.yaml",
                  "choice: prfx_crm_choice_OrderStatus", "choice: prfx_crm_choice_Missing")
        self.assertIn("is not defined", self.errors())

    def test_two_primary_columns(self):
        self.edit("tables/prfx_crm_Order.dv.metadata.yaml", "    precision: 2", "    precision: 2\n    primary: true")
        self.assertIn("exactly one column", self.errors())

    def test_key_must_match_file_name(self):
        self.edit("tables/prfx_crm_Order.dv.metadata.yaml", "key: prfx_crm_Order", "key: prfx_crm_Orders")
        self.assertIn("must equal the file name", self.errors())

    def warnings(self):
        return "\n".join(dv.validate_model(self.model).warnings)

    def test_lookup_requires_cascade(self):
        self.edit("tables/prfx_crm_Order.dv.metadata.yaml", "    cascade: restrict", "")
        self.assertIn("'cascade' is a required property", self.errors())

    def test_on_delete_is_rejected_with_migration(self):
        self.edit("tables/prfx_crm_Order.dv.metadata.yaml", "    cascade: restrict", "    on_delete: removelink")
        self.assertIn("use 'cascade: referential'", self.errors())

    def test_custom_cascade_mapping_is_valid(self):
        self.edit("tables/prfx_crm_Order.dv.metadata.yaml", "    cascade: restrict",
                  "    cascade:\n      delete: removelink\n      share: active\n      reparent: userowned")
        self.assertEqual(self.errors(), "")

    def test_invalid_cascade_values(self):
        for body in ("      delete: none", "      delete: restrict\n      assign: removelink",
                     "      share: all", "      delete: restrict\n      merge: all"):
            with self.subTest(body=body):
                self.tearDown()
                self.setUp()
                self.edit("tables/prfx_crm_Order.dv.metadata.yaml", "    cascade: restrict",
                          "    cascade:\n" + body)
                self.assertIn("prfx_customerid", self.errors().lower())

    def test_parental_delete_warns(self):
        self.edit("tables/prfx_crm_Order.dv.metadata.yaml", "    cascade: restrict", "    cascade: parental")
        self.assertIn("cascade delete wipes child rows", self.warnings())

    def test_two_parental_relationships_are_rejected(self):
        self.edit("tables/prfx_crm_Order.dv.metadata.yaml", "    cascade: restrict",
                  "    cascade: parental\n  prfx_OwnerCustomerId:\n    label: Owner\n    type: lookup\n"
                  "    target: prfx_crm_Customer\n    description: Owner.\n"
                  "    cascade: {delete: restrict, share: active}")
        self.assertIn("only one parental relationship", self.errors())

    def test_money_precision_needs_fixed_source(self):
        self.edit("tables/prfx_crm_Order.dv.metadata.yaml", "    type: decimal", "    type: money")
        self.assertIn("'precision' is ignored unless 'precision_source: fixed'", self.errors())
        self.edit("tables/prfx_crm_Order.dv.metadata.yaml", "    precision: 2",
                  "    precision: 5\n    precision_source: fixed")
        self.assertIn("money precision cannot exceed 4", self.errors())

    def test_boolean_labels_are_valid(self):
        self.edit("tables/prfx_crm_Order.dv.metadata.yaml", "    default: false",
                  "    default: false\n    true_label: Urgent\n    false_label: Normal")
        self.assertEqual(self.errors(), "")

    def test_display_applies_to_datetime_only(self):
        self.edit("tables/prfx_crm_Order.dv.metadata.yaml", "    behavior: userlocal",
                  "    behavior: userlocal\n    display: date")
        self.assertEqual(self.errors(), "")
        self.edit("tables/prfx_crm_Order.dv.metadata.yaml", "    type: datetime\n    behavior: userlocal",
                  "    type: date")
        self.assertIn("'display' does not apply to type 'date'", self.errors())

    def test_two_primary_images_are_rejected(self):
        self.edit("tables/prfx_crm_Order.dv.metadata.yaml", "    max_size_kb: 10240",
                  "    max_size_kb: 10240\n  prfx_Photo:\n    label: Photo\n    type: image\n    primary_image: true\n"
                  "  prfx_Logo:\n    label: Logo\n    type: image\n    primary_image: true")
        self.assertIn("only one primary image", self.errors())

    def test_primary_image_false_is_rejected(self):
        self.edit("tables/prfx_crm_Order.dv.metadata.yaml", "    max_size_kb: 10240",
                  "    max_size_kb: 10240\n  prfx_Photo:\n    label: Photo\n    type: image\n    primary_image: false")
        self.assertIn("prfx_photo", self.errors().lower())

    def test_active_on_org_owned_table_warns(self):
        self.edit("tables/prfx_crm_Order.dv.metadata.yaml", "ownership: user", "ownership: org")
        self.edit("tables/prfx_crm_Order.dv.metadata.yaml", "    cascade: restrict",
                  "    cascade: {delete: restrict, share: active}")
        self.assertIn("no effect on an org-owned table", self.warnings())

    def test_attribute_not_applicable(self):
        self.edit("tables/prfx_crm_Order.dv.metadata.yaml", "    precision: 2", "    precision: 2\n    max_length: 10")
        self.assertIn("'max_length' does not apply to type 'decimal'", self.errors())


class TestDiff(unittest.TestCase):
    def setUp(self):
        self.model = load_samples()
        self.server = mirror_server(self.model)

    def test_empty_server_creates_everything(self):
        empty = {"components": set(), "choices": {}, "tables": {}, "scope_choices": [], "scope_tables": []}
        plan = dv.diff(self.model, empty)
        kinds = [a["kind"] for a in plan["actions"]]
        self.assertTrue(all(a["op"] == "create" for a in plan["actions"]))
        self.assertEqual(kinds, sorted(kinds, key=lambda k: dv.PHASE[k]))
        self.assertEqual(kinds.count("choice"), 3)
        self.assertEqual(kinds.count("table"), 2)
        self.assertIn("lookup", kinds)
        self.assertEqual(plan["blocked"], [])

    def test_identical_server_has_no_changes(self):
        plan = dv.diff(self.model, self.server)
        self.assertEqual(plan, {"actions": [], "blocked": [], "unmanaged": []})

    def test_label_change_is_an_update_with_before_after(self):
        self.server["tables"]["prfx_crm_order"]["columns"]["prfx_amount"]["label"] = "Total"
        plan = dv.diff(self.model, self.server)
        self.assertEqual(len(plan["actions"]), 1)
        a = plan["actions"][0]
        self.assertEqual((a["op"], a["kind"], a["name"]), ("update", "column", "prfx_Amount"))
        self.assertEqual(a["changes"], {"label": [{1033: "Total"}, {1033: "Amount"}]})

    def test_new_option_is_created(self):
        del self.server["choices"]["prfx_crm_choice_orderstatus"]["options"][100000003]
        plan = dv.diff(self.model, self.server)
        self.assertEqual([(a["op"], a["kind"], a["value"]) for a in plan["actions"]],
                         [("create", "option", 100000003)])

    def test_type_change_is_blocked(self):
        self.server["tables"]["prfx_crm_order"]["columns"]["prfx_amount"]["type"] = "integer"
        plan = dv.diff(self.model, self.server)
        self.assertEqual(plan["actions"], [])
        self.assertEqual(plan["blocked"][0]["field"], "type")

    def test_ownership_change_is_blocked(self):
        self.server["tables"]["prfx_crm_order"]["ownership"] = "org"
        plan = dv.diff(self.model, self.server)
        self.assertEqual(plan["blocked"][0]["field"], "ownership")

    def test_server_only_components_are_unmanaged(self):
        self.server["tables"]["prfx_crm_order"]["unmanaged_columns"].append({"name": "prfx_legacy", "type": "StringType"})
        self.server["choices"]["prfx_crm_choice_orderstatus"]["options"][100000099] = {"label": "Old"}
        self.server["scope_tables"].append("prfx_crm_legacytable")
        plan = dv.diff(self.model, self.server)
        self.assertEqual(plan["actions"], [])
        self.assertEqual(sorted(u["kind"] for u in plan["unmanaged"]), ["column", "option", "table"])

    def lookup_spec(self):
        order = next(t for t in self.model["tables"] if t["key"] == "prfx_crm_Order")
        return order["columns"]["prfx_CustomerId"]

    def test_cascade_change_updates_relationship(self):
        self.server["tables"]["prfx_crm_order"]["columns"]["prfx_customerid"]["cascade"] = \
            dv.expand_cascade("referential")
        plan = dv.diff(self.model, self.server)
        a = plan["actions"][0]
        self.assertEqual((a["kind"], a["changes"]), ("lookup", {"cascade.delete": ["removelink", "restrict"]}))

    def test_mapping_equal_to_preset_has_no_changes(self):
        self.lookup_spec()["cascade"] = {"delete": "restrict", "assign": "none"}
        plan = dv.diff(self.model, self.server)
        self.assertEqual(plan["actions"], [])

    def test_custom_cascade_changes_only_differing_actions(self):
        self.lookup_spec()["cascade"] = {"delete": "restrict", "share": "active", "unshare": "active"}
        plan = dv.diff(self.model, self.server)
        self.assertEqual([(a["kind"], a["changes"]) for a in plan["actions"]],
                         [("lookup", {"cascade.share": ["none", "active"], "cascade.unshare": ["none", "active"]})])

    def test_create_lookup_shows_cascade_label(self):
        self.lookup_spec()["cascade"] = {"delete": "removelink", "reparent": "userowned"}
        del self.server["tables"]["prfx_crm_order"]["columns"]["prfx_customerid"]
        plan = dv.diff(self.model, self.server)
        self.assertIn("(cascade {delete: removelink, reparent: userowned})", plan["actions"][0]["detail"])

    def test_missing_solution_membership_is_an_update(self):
        self.server["components"].discard("t-prfx_crm_order")
        plan = dv.diff(self.model, self.server)
        self.assertEqual(plan["actions"][0]["changes"], {"solution": ["absent", "present"]})

    def test_datetime_behavior_only_from_userlocal(self):
        col = self.server["tables"]["prfx_crm_order"]["columns"]["prfx_orderedon"]
        col["behavior"] = "dateonly"
        plan = dv.diff(self.model, self.server)
        self.assertEqual(plan["blocked"][0]["field"], "behavior")


class TestColumnOptions(unittest.TestCase):
    def setUp(self):
        self.model = load_samples()
        self.server = mirror_server(self.model)
        order = next(t for t in self.model["tables"] if t["key"] == "prfx_crm_Order")
        self.cols = order["columns"]

    def changes(self):
        return [(a["name"], a["changes"]) for a in dv.diff(self.model, self.server)["actions"]]

    def test_boolean_labels_diff(self):
        self.cols["prfx_HasPriority"]["true_label"] = "Urgent"
        self.server["tables"]["prfx_crm_order"]["columns"]["prfx_haspriority"]["true_label"] = "Yes"
        self.assertEqual(self.changes(), [("prfx_HasPriority", {"true_label": [{1033: "Yes"}, {1033: "Urgent"}]})])

    def test_display_diff(self):
        self.cols["prfx_OrderedOn"]["display"] = "date"
        self.server["tables"]["prfx_crm_order"]["columns"]["prfx_orderedon"]["display"] = "datetime"
        self.assertEqual(self.changes(), [("prfx_OrderedOn", {"display": ["datetime", "date"]})])

    def test_primary_image_only_set_when_declared(self):
        self.cols["prfx_Photo"] = {"label": "Photo", "type": "image", "primary_image": True}
        srv = self.server["tables"]["prfx_crm_order"]["columns"]
        srv["prfx_photo"] = {**dv.desired_column(self.cols["prfx_Photo"]), "description": "",
                             "auditing": True, "searchable": True, "primary_image": False}
        self.assertEqual(self.changes(), [("prfx_Photo", {"primary_image": [False, True]})])
        del self.cols["prfx_Photo"]["primary_image"]
        self.assertEqual(self.changes(), [])

    def test_payload(self):
        applier = dv.Applier(None, self.model)
        money = applier.attr_payload("prfx_Price", {"label": "Price", "type": "money",
                                                    "precision_source": "fixed", "precision": 2})
        self.assertEqual((money["PrecisionSource"], money["Precision"]), (0, 2))
        self.assertEqual(applier.attr_payload("prfx_Cost", {"label": "Cost", "type": "money"})["PrecisionSource"], 2)
        flag = applier.attr_payload("prfx_IsUrgent", {"label": "Urgent", "type": "boolean", "true_label": "Urgent"})
        self.assertEqual(flag["OptionSet"]["TrueOption"]["Label"]["LocalizedLabels"][0]["Label"], "Urgent")
        when = applier.attr_payload("prfx_DueOn", {"label": "Due", "type": "datetime",
                                                   "behavior": "timezoneindependent", "display": "date"})
        self.assertEqual((when["Format"], when["DateTimeBehavior"]["Value"]), ("DateOnly", "TimeZoneIndependent"))
        img = applier.attr_payload("prfx_Photo", {"label": "Photo", "type": "image", "primary_image": True})
        self.assertTrue(img["IsPrimaryImage"])

    def test_boolean_label_update_uses_update_option_value(self):
        calls = []

        class FakeApi:
            def get(self, path):
                return {"MetadataId": "m1"}

            def request(self, method, path, body, headers, **kw):
                calls.append((method, path, body))

        applier = dv.Applier(FakeApi(), self.model)
        applier.update_column({"table": "prfx_crm_Order", "name": "prfx_HasPriority", "type": "boolean",
                               "changes": {"false_label": ["No", "Normal"]}})
        self.assertEqual([(m, p) for m, p, _ in calls], [("POST", "UpdateOptionValue")])
        self.assertEqual(calls[0][2]["Value"], 0)


class TestFormula(unittest.TestCase):
    """Power Fx formula columns (SourceType 3)."""
    ORDER = "tables/prfx_crm_Order.dv.metadata.yaml"
    FORMULA = '    formula: "If(prfx_amount > 0, prfx_amount * 1.2)"'

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.dir = self.tmp / "dataverse" / "metadata"
        shutil.copytree(SAMPLES, self.dir)
        self.model = load_samples()
        self.server = mirror_server(self.model)
        self.cols = next(t for t in self.model["tables"] if t["key"] == "prfx_crm_Order")["columns"]
        self.srv_cols = self.server["tables"]["prfx_crm_order"]["columns"]

    def tearDown(self):
        shutil.rmtree(self.tmp)

    def edit(self, old, new):
        p = self.dir / self.ORDER
        text = p.read_text(encoding="utf-8")
        self.assertIn(old, text)
        p.write_text(text.replace(old, new, 1), encoding="utf-8")

    def errors(self):
        return "\n".join(dv.validate_model(self.dir).errors)

    # -- helpers --------------------------------------------------------------
    def test_normalise_collapses_whitespace_outside_strings(self):
        self.assertEqual(dv.normalise_formula('=If(prfx_a > 0,\n   prfx_b  &  "x  y")\n'),
                         'If(prfx_a > 0, prfx_b & "x  y")')

    def test_refs_skip_strings_and_related_columns(self):
        refs = dv.formula_refs('If("prfx_s" = prfx_Parent.prfx_name, prfx_a, \'prfx_q\')')
        self.assertEqual(refs, ["If", "prfx_Parent", "prfx_a"])

    # -- validation -----------------------------------------------------------
    def test_unknown_column_in_formula(self):
        self.edit(self.FORMULA, '    formula: "prfx_amount * prfx_rate"')
        self.assertIn("references 'prfx_rate', which is not a column of the table", self.errors())

    def test_result_type_is_required(self):
        self.edit("    result_type: decimal             # attributes below follow the decimal rules\n", "")
        self.assertIn("needs 'result_type'", self.errors())

    def test_empty_formula(self):
        self.edit(self.FORMULA, '    formula: "  "')
        self.assertIn("non-empty 'formula'", self.errors())

    def test_required_default_primary_are_refused(self):
        for attr in ("required: true", "default: 1", "primary: true", "required_level: recommended"):
            with self.subTest(attr=attr):
                shutil.rmtree(self.dir)
                shutil.copytree(SAMPLES, self.dir)
                self.edit(self.FORMULA, self.FORMULA + "\n    " + attr)
                self.assertIn(f"'{attr.split(':')[0]}' does not apply to a formula column", self.errors())

    def test_money_result_is_refused(self):
        self.edit("    result_type: decimal", "    result_type: money")
        self.assertIn("result_type 'money' is not supported", self.errors())

    def test_attributes_follow_the_result_type(self):
        self.edit("    result_type: decimal", "    result_type: text")
        self.assertIn("'precision' does not apply to type 'text'", self.errors())

    def test_logical_names_must_be_lowercase(self):
        self.edit(self.FORMULA, '    formula: "prfx_Amount * 1.2"')
        self.assertIn("write 'prfx_amount'", self.errors())

    def test_self_reference_and_cycle(self):
        self.edit(self.FORMULA, '    formula: "prfx_amountwithtax * 2"')
        self.assertIn("references its own column", self.errors())
        shutil.rmtree(self.dir)
        shutil.copytree(SAMPLES, self.dir)
        self.edit(self.FORMULA, '    formula: "prfx_net * 2"\n  prfx_Net:\n    label: Net\n'
                                '    type: formula\n    result_type: decimal\n    formula: "prfx_amountwithtax / 2"')
        self.assertIn("in a cycle", self.errors())

    def test_formula_only_on_formula_type(self):
        self.edit("    behavior: userlocal", "    behavior: userlocal\n    formula: x")
        self.assertIn("apply only to type 'formula'", self.errors())

    # -- plan -----------------------------------------------------------------
    def test_create(self):
        del self.srv_cols["prfx_amountwithtax"]
        plan = dv.diff(self.model, self.server)
        self.assertEqual([(a["op"], a["kind"], a["name"], a["detail"]) for a in plan["actions"]],
                         [("create", "formula", "prfx_AmountWithTax",
                           "decimal = If(prfx_amount > 0, prfx_amount * 1.2)")])

    def test_formula_change_is_an_update(self):
        self.srv_cols["prfx_amountwithtax"]["formula"] = "prfx_amount * 1.1"
        self.srv_cols["prfx_amountwithtax"]["label"] = {1033: "Gross"}
        plan = dv.diff(self.model, self.server)
        a = plan["actions"][0]
        self.assertEqual((a["op"], a["kind"], a["type"]), ("update", "formula", "decimal"))
        self.assertEqual(a["changes"]["formula"], ["prfx_amount * 1.1", "If(prfx_amount > 0, prfx_amount * 1.2)"])
        self.assertIn("label", a["changes"])

    def test_whitespace_difference_is_no_change(self):
        self.cols["prfx_AmountWithTax"]["formula"] = "If(prfx_amount > 0,\n    prfx_amount * 1.2)\n"
        self.assertEqual(dv.diff(self.model, self.server)["actions"], [])

    def test_result_type_change_is_blocked(self):
        self.srv_cols["prfx_amountwithtax"]["result_type"] = "integer"
        plan = dv.diff(self.model, self.server)
        self.assertEqual(plan["actions"], [])
        self.assertEqual([(b["kind"], b["field"]) for b in plan["blocked"]], [("formula", "result_type")])

    def test_simple_to_formula_is_blocked_once(self):
        self.srv_cols["prfx_amountwithtax"] = {**self.srv_cols["prfx_amountwithtax"], "type": "decimal"}
        plan = dv.diff(self.model, self.server)
        self.assertEqual([b["field"] for b in plan["blocked"]], ["type"])

    def test_server_formula_is_read_and_unmanaged_when_absent(self):
        attr = {"AttributeTypeName": {"Value": "DecimalType"}, "SourceType": 3, "RequiredLevel": {"Value": "None"}}
        col = dv.normalise_column(attr, {"Precision": 2, "FormulaDefinition": "If(prfx_amount > 0,\r\n prfx_amount * 1.2)"}, 1033)
        self.assertEqual((col["type"], col["result_type"], col["formula"]),
                         ("formula", "decimal", "If(prfx_amount > 0, prfx_amount * 1.2)"))
        self.assertNotIn("required_level", col)

    def test_apply_order(self):
        # Declared before the formula it reads: it must still be created after it.
        others = dict(self.cols)
        self.cols.clear()
        self.cols["prfx_Net"] = {"label": "Net", "type": "formula", "result_type": "decimal",
                                 "formula": "prfx_amountwithtax / 1.2"}
        self.cols.update(others)
        empty = {"components": set(), "choices": {}, "tables": {}, "scope_choices": [], "scope_tables": []}
        actions = [a for a in dv.diff(self.model, empty)["actions"] if a.get("table") == "prfx_crm_Order"]
        kinds = [a["kind"] for a in actions]
        self.assertEqual(kinds, sorted(kinds, key=lambda k: dv.PHASE[k]))
        self.assertLess(kinds.index("lookup"), kinds.index("formula"))
        self.assertEqual([a["name"] for a in actions if a["kind"] == "formula"],
                         ["prfx_AmountWithTax", "prfx_Net"])
        all_kinds = [a["kind"] for a in dv.diff(self.model, empty)["actions"]]
        self.assertLess(max(i for i, k in enumerate(all_kinds) if k == "formula"), all_kinds.index("key"))

    # -- apply ----------------------------------------------------------------
    def test_payload(self):
        applier = dv.Applier(None, self.model)
        p = applier.attr_payload("prfx_AmountWithTax", self.cols["prfx_AmountWithTax"])
        self.assertEqual(p["@odata.type"], "Microsoft.Dynamics.CRM.DecimalAttributeMetadata")
        self.assertEqual((p["SourceType"], p["FormulaDefinition"], p["Precision"]),
                         (3, "If(prfx_amount > 0, prfx_amount * 1.2)", 2))
        self.assertNotIn("RequiredLevel", p)

    def fake_applier(self, definition):
        calls = []

        class FakeApi:
            def get_or_none(self, path):
                calls.append(("GET", path))
                return {"SourceType": 3, "FormulaDefinition": definition}

            def request(self, method, path, body, headers, **kw):
                calls.append((method, path, headers))

        applier = dv.Applier(FakeApi(), self.model)
        applier.FORMULA_WAITS = (0, 0)
        return applier, calls

    def test_create_posts_in_solution_and_checks_the_formula(self):
        applier, calls = self.fake_applier("If(prfx_amount > 0,\n prfx_amount * 1.2)")
        applier.run({"op": "create", "kind": "formula", "table": "prfx_crm_Order", "name": "prfx_AmountWithTax"})
        self.assertEqual(calls[0][0], "POST")
        self.assertEqual(calls[0][2], {dv.SOLUTION_HEADER: "prfx_crm_Core"})
        self.assertIn("DecimalAttributeMetadata", calls[1][1])

    def test_rejected_formula_fails_explicitly(self):
        applier, calls = self.fake_applier(None)
        with self.assertRaisesRegex(RuntimeError, "was not accepted by Dataverse"):
            applier.await_formula("prfx_crm_Order", "prfx_AmountWithTax", self.cols["prfx_AmountWithTax"])
        self.assertEqual(sum(1 for c in calls if c[0] == "GET"), 3)


class TestLocalization(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.model_dir = self.tmp / "dataverse" / "metadata"
        shutil.copytree(SAMPLES, self.model_dir)

    def tearDown(self):
        shutil.rmtree(self.tmp)

    def edit(self, rel, old, new):
        p = self.model_dir / rel
        text = p.read_text(encoding="utf-8")
        self.assertIn(old, text)
        p.write_text(text.replace(old, new, 1), encoding="utf-8")

    def report(self):
        return dv.validate_model(self.model_dir)

    def add_french(self):
        self.edit("_meta.dv.metadata.yaml", "locale: en", "locale: en\nlanguages: [1033, 1036]")

    def test_label_map_is_valid(self):
        self.add_french()
        self.edit("tables/prfx_crm_Order.dv.metadata.yaml", "label: Order\n", "label: {1033: Order, 1036: Commande}\n")
        self.assertEqual(self.report().errors, [])

    def test_missing_translation_is_a_warning(self):
        self.add_french()
        report = self.report()
        self.assertEqual(report.errors, [])
        self.assertTrue(any("missing translations" in w and "label [1036]" in w for w in report.warnings))

    def test_no_translation_warning_without_languages(self):
        self.assertFalse(any("missing translations" in w for w in self.report().warnings))

    def test_map_without_base_language_is_an_error(self):
        self.add_french()
        self.edit("tables/prfx_crm_Order.dv.metadata.yaml", "label: Order\n", "label: {1036: Commande}\n")
        self.assertIn("must include the base language 1033", "\n".join(self.report().errors))

    def test_undeclared_language_warns(self):
        self.edit("tables/prfx_crm_Order.dv.metadata.yaml", "label: Order\n", "label: {1033: Order, 1031: Auftrag}\n")
        self.assertTrue(any("language 1031" in w for w in self.report().warnings))

    def test_invalid_language_key_is_an_error(self):
        self.edit("tables/prfx_crm_Order.dv.metadata.yaml", "label: Order\n", "label: {en: Order}\n")
        self.assertTrue(self.report().errors)

    def test_choice_label_map_is_valid(self):
        self.add_french()
        self.edit("choices.dv.metadata.yaml", "label: Order Status Choice",
                  "label: {1033: Order Status Choice, 1036: Statut de commande}")
        self.assertEqual(self.report().errors, [])
        _meta, choices, _tables = dv.load_model(self.model_dir)
        self.assertIn({1033: "Order Status Choice", 1036: "Statut de commande"},
                      [spec["label"] for spec in choices.values()])

    def test_plan_with_short_and_long_lcids_is_not_stale(self):
        labels = {1033: "Order", 10249: "Order (Belize)"}
        plan = {"env_url": "u", "solution": "s", "blocked": [], "actions": [{"changes": {"label": [{}, labels]}}]}
        self.assertEqual(dv._canonical(plan), dv._canonical(json.loads(json.dumps(plan))))

    def test_load_model_normalises_labels(self):
        self.add_french()
        self.edit("tables/prfx_crm_Order.dv.metadata.yaml", "label: Order\n", "label: {1033: Order, '1036': Commande}\n")
        _meta, _choices, tables = dv.load_model(self.model_dir)
        order = next(t for t in tables if t["key"] == "prfx_crm_Order")
        self.assertEqual(order["label"], {1033: "Order", 1036: "Commande"})
        self.assertEqual(order["columns"]["prfx_Amount"]["label"], {1033: "Amount"})

    def test_diff_compares_declared_languages_only(self):
        self.add_french()
        self.edit("tables/prfx_crm_Order.dv.metadata.yaml", "label: Order\n", "label: {1033: Order, 1036: Commande}\n")
        meta, choices, tables = dv.load_model(self.model_dir)
        model = {"meta": meta, "choices": choices, "tables": tables}
        server = mirror_server(model)
        server["tables"]["prfx_crm_order"]["label"] = {1033: "Order", 1036: "Commande", 1031: "Auftrag"}
        self.assertEqual(dv.diff(model, server)["actions"], [])
        server["tables"]["prfx_crm_order"]["label"] = {1033: "Order", 1036: "Ordre"}
        a = dv.diff(model, server)["actions"][0]
        self.assertEqual(a["changes"], {"label": [{1036: "Ordre"}, {1036: "Commande"}]})
        # A saved plan (JSON, string keys) still matches the fresh one.
        saved = json.loads(json.dumps({"env_url": "u", "solution": "s", "actions": [a], "blocked": []}))
        self.assertEqual(dv._canonical(saved), dv._canonical({"env_url": "u", "solution": "s",
                                                               "actions": [a], "blocked": []}))

    def test_payloads_write_every_language(self):
        self.add_french()
        meta, choices, tables = dv.load_model(self.model_dir)
        applier = dv.Applier(None, {"meta": meta, "choices": choices, "tables": tables})
        label = dv.make_label({1033: "Order", 1036: "Commande"}, 1033)
        self.assertEqual([(l["LanguageCode"], l["Label"]) for l in label["LocalizedLabels"]],
                         [(1033, "Order"), (1036, "Commande")])
        flag = applier.attr_payload("prfx_IsUrgent", {"label": {1033: "Urgent"}, "type": "boolean",
                                                      "true_label": {1033: "Urgent", 1036: "Urgent"}})
        no = {l["LanguageCode"]: l["Label"] for l in flag["OptionSet"]["FalseOption"]["Label"]["LocalizedLabels"]}
        self.assertEqual(no, {1033: "No", 1036: "Non"})

    def test_unprovisioned_language_is_blocked(self):
        self.add_french()
        meta, choices, tables = dv.load_model(self.model_dir)
        blocks = dv.language_blocks({"meta": meta, "choices": choices, "tables": tables}, {1033})
        self.assertEqual([(b["kind"], b["name"]) for b in blocks], [("language", "1036")])


class TestCascade(unittest.TestCase):
    def test_api_round_trip_and_labels(self):
        for preset in dv.CASCADE_PRESETS:
            conf = dv.cascade_to_api(dv.expand_cascade(preset))
            self.assertEqual(conf["Merge"], "NoCascade")
            self.assertEqual(dv.cascade_label(dv.cascade_from_api(conf)), preset)

    def test_parental_detection(self):
        self.assertTrue(dv.is_parental(dv.expand_cascade("parental")))
        self.assertTrue(dv.is_parental(dv.expand_cascade({"delete": "restrict", "share": "userowned"})))
        self.assertFalse(dv.is_parental(dv.expand_cascade("referential")))

    def test_unknown_api_value_is_kept(self):
        casc = dv.cascade_from_api({"Delete": "Restrict", "Assign": "Weird"})
        self.assertEqual(casc["assign"], "weird")


class TestDevGuard(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp())
        clean = {k: v for k, v in os.environ.items() if k not in dv.ENV_KEYS}
        self._env = mock.patch.dict(os.environ, clean, clear=True)
        self._env.start()

    def tearDown(self):
        self._env.stop()
        shutil.rmtree(self.root)

    def write(self, name, body):
        (self.root / name).write_text(body, encoding="utf-8")

    def test_missing_env_dev(self):
        with self.assertRaises(dv.GuardError):
            dv.dev_environment(self.root)

    def test_stage_must_be_dev(self):
        self.write(".env.dev", "ENVIRONMENT_STAGE=uat\nDATAVERSE_URL=https://a.crm4.dynamics.com\n")
        with self.assertRaisesRegex(dv.GuardError, "stage 'dev'"):
            dv.dev_environment(self.root)

    def test_same_url_as_prod(self):
        self.write(".env.dev", "ENVIRONMENT_STAGE=dev\nDATAVERSE_URL=https://a.crm4.dynamics.com/\n")
        self.write(".env.prod", "ENVIRONMENT_STAGE=prod\nDATAVERSE_URL=https://A.crm4.dynamics.com\n")
        with self.assertRaisesRegex(dv.GuardError, ".env.prod"):
            dv.dev_environment(self.root)

    def test_valid_dev(self):
        self.write(".env.dev", "# dev\nENVIRONMENT_STAGE=dev\nDATAVERSE_URL=\"https://a-dev.crm4.dynamics.com\"\nTENANT_ID=t1\n")
        self.write(".env.prod", "ENVIRONMENT_STAGE=prod\nDATAVERSE_URL=https://a.crm4.dynamics.com\n")
        env = dv.dev_environment(self.root)
        self.assertEqual((env["url"], env["tenant"]), ("https://a-dev.crm4.dynamics.com", "t1"))

    def test_missing_inputs_lists_every_method(self):
        with self.assertRaisesRegex(dv.GuardError, "--env-url.*DATAVERSE_URL.*\\.env\\.dev"):
            dv.dev_environment(self.root)

    def test_flags_without_env_dev(self):
        env = dv.dev_environment(self.root, url="https://a-dev.crm4.dynamics.com/", stage="dev", tenant="t1")
        self.assertEqual((env["url"], env["tenant"], env["source"]),
                         ("https://a-dev.crm4.dynamics.com", "t1", "command-line flags"))

    def test_flag_url_never_borrows_the_stage_of_env_dev(self):
        self.write(".env.dev", "ENVIRONMENT_STAGE=dev\nDATAVERSE_URL=https://a-dev.crm4.dynamics.com\n")
        with self.assertRaisesRegex(dv.GuardError, "stage 'dev'"):
            dv.dev_environment(self.root, url="https://a.crm4.dynamics.com")

    def test_environment_variables_win_over_env_dev(self):
        self.write(".env.dev", "ENVIRONMENT_STAGE=dev\nDATAVERSE_URL=https://file.crm4.dynamics.com\n")
        os.environ.update(DATAVERSE_URL="https://vars.crm4.dynamics.com", ENVIRONMENT_STAGE="dev")
        env = dv.dev_environment(self.root)
        self.assertEqual((env["url"], env["source"]), ("https://vars.crm4.dynamics.com", "environment variables"))

    def test_flags_are_checked_against_prod(self):
        self.write(".env.prod", "ENVIRONMENT_STAGE=prod\nDATAVERSE_URL=https://a.crm4.dynamics.com\n")
        with self.assertRaisesRegex(dv.GuardError, ".env.prod"):
            dv.dev_environment(self.root, url="https://a.crm4.dynamics.com", stage="dev")

    def test_tenant_flag_overrides_env_dev(self):
        self.write(".env.dev", "ENVIRONMENT_STAGE=dev\nDATAVERSE_URL=https://a-dev.crm4.dynamics.com\nTENANT_ID=t1\n")
        self.assertEqual(dv.dev_environment(self.root, tenant="t2")["tenant"], "t2")

    def test_repo_root_falls_back_to_cwd(self):
        with mock.patch.object(dv.Path, "cwd", return_value=self.root):
            self.assertEqual(dv.find_repo_root(self.root / "nowhere"), self.root.resolve())

    def test_managed_solution_is_refused(self):
        class FakeApi:
            url = "https://a-dev.crm4.dynamics.com"

            def get_all(self, path):
                return [{"solutionid": "s1", "uniquename": "x", "ismanaged": True}]
        with self.assertRaisesRegex(dv.GuardError, "MANAGED"):
            dv.check_solution(FakeApi(), "x")


class TestAzToken(unittest.TestCase):
    """A wrong active az tenant must not force a new az login when a session in the
    target tenant already exists in 'az account list'."""
    TENANT = "11111111-1111-1111-1111-111111111111"
    OTHER = "22222222-2222-2222-2222-222222222222"

    def run_with(self, accounts, fail=()):
        calls = []

        def fake(args):
            calls.append(args)
            if args[:2] == ["account", "list"]:
                return accounts
            if any(f in args for f in fail):
                raise dv.GuardError("az failed")
            return {"accessToken": "tok", "expires_on": 0}
        with mock.patch.object(dv, "az_json", side_effect=fake):
            data, session = dv.az_token("https://a-dev.crm4.dynamics.com", self.TENANT)
        return calls, data, session

    def acct(self, sub, tenant, user, default=False):
        return {"id": sub, "name": sub, "tenantId": tenant, "isDefault": default, "state": "Enabled",
                "user": {"name": user}}

    def test_no_tenant_uses_active_account(self):
        with mock.patch.object(dv, "az_json", return_value={"accessToken": "t"}) as az:
            dv.az_token("https://x", None)
        self.assertEqual(az.call_args[0][0], ["account", "get-access-token", "--resource", "https://x"])

    def test_active_account_in_tenant_uses_tenant(self):
        calls, _, _ = self.run_with([self.acct("s1", self.TENANT, "me@a", default=True)])
        self.assertEqual(calls[-1][-2:], ["--tenant", self.TENANT])

    def test_existing_session_in_other_account_is_reused(self):
        calls, data, session = self.run_with([self.acct("s0", self.OTHER, "me@b", default=True),
                                              self.acct("s1", self.TENANT, "me@a")])
        self.assertEqual(calls[-1][-2:], ["--subscription", "s1"])
        self.assertEqual(data["accessToken"], "tok")
        self.assertIn("me@a", session)

    def test_falls_back_to_tenant_then_explains(self):
        calls, _, _ = self.run_with([self.acct("s0", self.OTHER, "me@b", default=True)])
        self.assertEqual(calls[-1][-2:], ["--tenant", self.TENANT])
        with self.assertRaisesRegex(dv.GuardError, "az account list.*\n.*\n.*az login --tenant"):
            self.run_with([self.acct("s0", self.OTHER, "me@b", default=True)], fail=("--tenant",))


class TestApiPerformance(unittest.TestCase):
    """Regression: a 404 must never be retried (it used to stall plan ~150 s per new table)."""

    def setUp(self):
        self.api = dv.Api({"url": "https://a-dev.crm4.dynamics.com", "tenant": None})
        self.api._token, self.api._expires = "t", float("inf")
        self.calls, self.sleeps = [], []
        self._urlopen, self._sleep = dv.urllib.request.urlopen, dv.time.sleep
        dv.time.sleep = self.sleeps.append

    def tearDown(self):
        dv.urllib.request.urlopen, dv.time.sleep = self._urlopen, self._sleep

    def fail_with(self, status, code):
        import io
        import urllib.error

        def fake(req, timeout=None):
            self.calls.append(req.full_url)
            body = json.dumps({"error": {"code": code, "message": "x"}}).encode()
            raise urllib.error.HTTPError(req.full_url, status, "x", {}, io.BytesIO(body))
        dv.urllib.request.urlopen = fake

    def test_not_found_is_not_retried(self):
        self.fail_with(404, "0x80060888")
        self.assertIsNone(self.api.get_or_none("EntityDefinitions(LogicalName='prfx_x')"))
        self.assertEqual((len(self.calls), self.sleeps), (1, []))

    def test_lock_contention_is_retried(self):
        self.fail_with(400, "0x80072560")
        with self.assertRaises(dv.ApiError):
            self.api.get("EntityDefinitions")
        self.assertEqual(len(self.calls), 6)

    def test_retry_after_in_seconds_or_as_a_date(self):
        import datetime
        import email.utils
        soon = datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(seconds=60)
        self.assertTrue(58 <= dv.retry_after(email.utils.format_datetime(soon, usegmt=True)) <= 60)
        for value, seconds in ((None, 0), ("", 0), ("0", 0), ("7", 7), ("2.5", 3), ("soon", 0), ("-4", 0),
                               ("Wed, 21 Oct 2015 07:28:00 GMT", 0)):
            self.assertEqual(dv.retry_after(value), seconds, value)

    def test_token_follows_a_redirect_on_the_same_origin_only(self):
        url = "https://a-dev.crm4.dynamics.com/api"

        def follow(method, target):
            req = dv.urllib.request.Request(url, method=method, headers={"Authorization": "Bearer t"})
            return dv.SameOriginRedirects().redirect_request(req, None, 302, "Found", {}, target)
        self.assertEqual(follow("GET", "https://a-dev.crm4.dynamics.com/other").full_url,
                         "https://a-dev.crm4.dynamics.com/other")
        for method, target in (("GET", "https://evil.example.com/api"), ("GET", "http://a-dev.crm4.dynamics.com/api"),
                               ("GET", "https://a-dev.crm4.dynamics.com:444/api"), ("POST", url)):
            self.assertIsNone(follow(method, target), target)

    def test_solution_and_consistency_headers(self):
        sent = []

        class Resp:
            status, headers = 204, {"OData-EntityId": "https://x/api/data/v9.2/EntityDefinitions(abc)"}

            def read(self):
                return b""

            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

        def fake(req, timeout=None):
            sent.append({k.lower(): v for k, v in req.header_items()})
            return Resp()
        dv.urllib.request.urlopen = fake
        applier = dv.Applier(self.api, load_samples())
        self.assertEqual(applier.post("EntityDefinitions", {}, return_id=True), "abc")
        self.assertEqual(sent[-1].get("mscrm.solutionuniquename"), "prfx_crm_Core")
        self.assertNotIn("mscrm.solutionname", sent[-1])
        self.assertNotIn("consistency", sent[-1])
        self.api.strong = True
        self.api.get("EntityDefinitions")
        self.assertEqual(sent[-1].get("consistency"), "Strong")

    def test_missing_custom_table_costs_no_request(self):
        model = load_samples()
        requested = []

        class FakeApi:
            url = "https://a-dev.crm4.dynamics.com"

            def get_all(self, path):
                requested.append(path)
                if path.startswith("solutions"):
                    return [{"solutionid": "s1", "ismanaged": False}]
                return []

            def get_or_none(self, path):
                requested.append(path)
                return None

        state = dv.read_server(FakeApi(), model["meta"], model["choices"], model["tables"])
        self.assertEqual(state["tables"], {})
        self.assertEqual(len(requested), 4)  # solution, components, choices list, tables list


class TestHook(unittest.TestCase):
    HOOK = SKILL / "scripts" / "hook_validate.py"

    def run_hook(self, path):
        payload = json.dumps({"tool_name": "Edit", "tool_input": {"file_path": str(path)}})
        return subprocess.run([sys.executable, str(self.HOOK)], input=payload,
                              capture_output=True, text=True)

    def test_ignores_other_files(self):
        res = self.run_hook("/somewhere/app.tsx")
        self.assertEqual((res.returncode, res.stdout, res.stderr), (0, "", ""))

    def test_blocks_invalid_model(self):
        tmp = Path(tempfile.mkdtemp())
        try:
            model = tmp / "metadata"
            shutil.copytree(SAMPLES, model)
            f = model / "tables" / "prfx_crm_Order.dv.metadata.yaml"
            f.write_text(f.read_text(encoding="utf-8").replace("key: prfx_crm_Order", "key: wrong_Order"),
                         encoding="utf-8")
            res = self.run_hook(f)
            self.assertEqual(res.returncode, 2)
            self.assertIn("must equal the file name", res.stderr)
        finally:
            shutil.rmtree(tmp)


class TestRuntime(unittest.TestCase):
    """Agent-facing runtime: dependency bootstrap, account, STATUS footer, exit codes."""

    def capture(self, fn, *a, **kw):
        import contextlib, io
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            result = fn(*a, **kw)
        return result, out.getvalue()

    def test_footer_lists_status_plan_file_confirmations_and_next(self):
        _, out = self.capture(dv.print_status, "changes-pending", plan_file="/r/.dv-metadata/plan.json",
                              confirmations=["create organization-owned table X"], next_cmd="python3 /t.py apply")
        self.assertEqual(out.splitlines(), [
            "", "STATUS: changes-pending", "PLAN FILE: /r/.dv-metadata/plan.json", "DOUBLE CONFIRMATION:",
            "  - create organization-owned table X", "NEXT (only after the user confirms): python3 /t.py apply"])

    def test_footer_without_confirmations_says_none(self):
        _, out = self.capture(dv.print_status, "no-changes", confirmations=[])
        self.assertIn("DOUBLE CONFIRMATION: none", out)

    def test_error_footer_takes_the_fix_after_the_arrow(self):
        _, out = self.capture(dv.print_error, dv.GuardError("az account failed: boom\n  → run: az login --tenant T"))
        self.assertIn("STATUS: error", out)
        self.assertIn("REASON: az account failed: boom", out)
        self.assertIn("FIX: az login --tenant T", out)

    def test_error_footer_for_a_model_error(self):
        _, out = self.capture(dv.print_error, SystemExit("ERROR: the model is invalid (2 error(s))"))
        self.assertIn("REASON: the model is invalid (2 error(s))", out)

    def test_token_account_reads_the_claims(self):
        import base64
        claims = base64.urlsafe_b64encode(json.dumps({"upn": "dev@contoso.com", "tid": "t1"}).encode()).decode()
        self.assertEqual(dv.token_account(f"h.{claims.rstrip('=')}.s"), "dev@contoso.com (tenant t1)")
        self.assertEqual(dv.token_account("not-a-jwt"), "?")

    def test_plan_exit_code(self):
        pending, blocked = {"actions": [1], "blocked": []}, {"actions": [], "blocked": [1]}
        self.assertEqual((dv.plan_exit_code(pending), dv.plan_exit_code(blocked)), (0, 0))
        self.assertEqual((dv.plan_exit_code(pending, True), dv.plan_exit_code(blocked, True),
                          dv.plan_exit_code({"actions": [], "blocked": []}, True)), (2, 1, 0))

    def test_command_line_is_absolute_and_quoted(self):
        cmd = dv.command_line("dv_metadata.py", "apply", "/a b/model")
        self.assertTrue(cmd.startswith("python3 /") or cmd.startswith("python "))
        self.assertIn("'/a b/model'" if os.name != "nt" else '"/a b/model"', cmd)

    def test_venv_is_shared_by_tools_with_the_same_requirements(self):
        tmp = Path(tempfile.mkdtemp())
        try:
            a, b = tmp / "a.txt", tmp / "b.txt"
            a.write_text("# tool a\npyyaml>=6.0\njsonschema>=4.0\n")
            b.write_text("# tool b\njsonschema>=4.0\npyyaml>=6.0\n")
            self.assertEqual(dv.venv_dir(a), dv.venv_dir(b))
        finally:
            shutil.rmtree(tmp)

    def test_ensure_deps_does_nothing_when_installed(self):
        with mock.patch.object(dv.subprocess, "run") as run, mock.patch.object(dv.os, "execve") as execve:
            dv.ensure_deps(dv.REQUIREMENTS)
        run.assert_not_called()
        execve.assert_not_called()

    def test_ensure_deps_creates_the_venv_then_reruns(self):
        tmp = Path(tempfile.mkdtemp())
        try:
            calls = []
            fake = mock.Mock(returncode=0, stdout="", stderr="")
            env = {k: v for k, v in os.environ.items() if k != "DVAC_BOOTSTRAPPED"}
            with mock.patch.dict(os.environ, dict(env, XDG_CACHE_HOME=str(tmp), LOCALAPPDATA=str(tmp)), clear=True), \
                    mock.patch.object(dv.importlib.util, "find_spec", return_value=None), \
                    mock.patch.object(dv.shutil, "which", return_value=None), \
                    mock.patch.object(dv.subprocess, "run", side_effect=lambda c, **k: calls.append(c) or fake), \
                    mock.patch.object(dv.os, "execve") as execve, mock.patch.object(dv.os, "name", "posix"), \
                    contextlib_quiet():
                dv.ensure_deps(dv.REQUIREMENTS)
            self.assertEqual(calls[0][1:3], ["-m", "venv"])
            self.assertIn("pip", calls[1])
            self.assertEqual(execve.call_args[0][2]["DVAC_BOOTSTRAPPED"], "1")
        finally:
            shutil.rmtree(tmp)

    def test_plan_prints_the_footer_and_exits_0(self):
        plan = {"actions": [{"op": "create"}], "blocked": [], "unmanaged": [], "double_confirmation": [],
                "env_url": "https://a-dev.crm4.dynamics.com", "env_source": "flags", "solution": "s"}
        tmp = Path(tempfile.mkdtemp())
        try:
            with mock.patch.object(dv, "compute_plan", return_value=(tmp, None, None, None, plan)), \
                    mock.patch.object(dv, "render_plan"):
                code, out = self.capture(dv.main, ["plan", str(tmp), "--out", str(tmp / "p.json"),
                                                   "--env-url", "https://a-dev.crm4.dynamics.com", "--stage", "dev"])
            self.assertEqual(code, 0)
            self.assertIn("STATUS: changes-pending", out)
            self.assertIn(f"PLAN FILE: {(tmp / 'p.json').resolve()}", out)
            self.assertRegex(out, r"NEXT \(only after the user confirms\): python3? \S*dv_metadata\.py apply "
                                  r".* --plan-file .* --env-url https://a-dev\.crm4\.dynamics\.com --stage dev")
            with mock.patch.object(dv, "compute_plan", return_value=(tmp, None, None, None, plan)), \
                    mock.patch.object(dv, "render_plan"):
                code, _ = self.capture(dv.main, ["plan", str(tmp), "--out", str(tmp / "p.json"), "--detailed-exitcode"])
            self.assertEqual(code, 2)
        finally:
            shutil.rmtree(tmp)


def contextlib_quiet():
    import contextlib, io
    return contextlib.redirect_stderr(io.StringIO())


class TestFailures(unittest.TestCase):
    """A failure is a STATUS footer and exit code 1, never a traceback."""

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.model = self.tmp / "metadata"
        shutil.copytree(SAMPLES, self.model)
        self.order = self.model / "tables" / "prfx_crm_Order.dv.metadata.yaml"

    def tearDown(self):
        shutil.rmtree(self.tmp)

    def run_main(self, *argv):
        import contextlib, io
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = dv.main([str(a) for a in argv])
        self.assertEqual(code, 1)
        self.assertNotIn("Traceback", err.getvalue())
        return out.getvalue()

    def test_invalid_yaml(self):
        self.order.write_text("key: [a\nb: c", encoding="utf-8")
        for command in ("validate", "plan"):
            out = self.run_main(command, self.model)
            self.assertIn("STATUS: error\nREASON: invalid YAML: ", out)
            self.assertIn(self.order.name, out)

    def test_missing_path(self):
        self.assertIn("REASON: file not found: ", self.run_main("validate", self.tmp / "absent.yaml"))

    def test_missing_or_invalid_plan_file(self):
        plan = self.tmp / "plan.json"
        self.assertIn("REASON: no plan file at ", self.run_main("apply", self.model, "--plan-file", plan))
        for text in ("{", "[]", ""):
            plan.write_text(text, encoding="utf-8")
            self.assertIn("is not a plan file\nFIX: run plan again", self.run_main("apply", self.model, "--plan-file", plan))

    def test_value_of_the_wrong_type_is_reported_by_the_schema(self):
        for text in ("key: prfx_crm_Order\ncolumns: [a]\n", "key: 3\ncolumns: {a: b}\n", "key: prfx_crm_Order\nkeys: 4\n"):
            self.order.write_text(text, encoding="utf-8")
            self.assertTrue(dv.validate_model(self.model).errors, text)
        meta = self.model / dv.META_FILE
        meta.write_text("publisher: prfx\n", encoding="utf-8")
        self.assertTrue(dv.validate_model(self.model).errors)

    def test_unexpected_error_and_lost_connection(self):
        for error, reason in ((KeyError("x"), "unexpected KeyError: 'x'"), (TimeoutError("timed out"), "the connection failed: timed out")):
            with mock.patch.object(dv, "cmd_validate", side_effect=error):
                self.assertIn(f"STATUS: error\nREASON: {reason}\nFIX: ", self.run_main("validate", self.model))

    def test_piped_output_is_utf8(self):
        env = {k: v for k, v in os.environ.items() if k != "PYTHONUTF8"}
        res = subprocess.run([sys.executable, str(SKILL / "scripts" / "dv_metadata.py"), "validate", str(self.model)],
                             capture_output=True, env=dict(env, PYTHONIOENCODING="cp1252"))
        self.assertEqual((res.returncode, res.stdout.decode("utf-8").strip()), (0, "Valid — 0 warning(s)."))


class TestDoubleConfirmation(unittest.TestCase):
    def test_org_table_and_cascade_delete(self):
        model = load_samples()
        order = next(t for t in model["tables"] if t["key"] == "prfx_crm_Order")
        order["ownership"] = "org"
        lookup = next(c for c, spec in order["columns"].items() if spec["type"] == "lookup")
        order["columns"][lookup]["cascade"] = "parental"
        acts = [{"op": "create", "kind": "table", "name": "prfx_crm_Order"},
                {"op": "create", "kind": "lookup", "name": lookup, "table": "prfx_crm_Order"}]
        self.assertEqual(dv.double_confirmation(acts, model), [
            "create organization-owned table prfx_crm_Order (ownership is permanent)",
            f"lookup prfx_crm_Order.{lookup} deletes child rows with the parent (cascade delete)"])


if __name__ == "__main__":
    unittest.main()
