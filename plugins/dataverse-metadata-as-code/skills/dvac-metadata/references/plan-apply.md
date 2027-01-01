# Plan / apply semantics

`plan` compares the model with the environment and saves the result. `apply` runs exactly that result.

## Subcommands

| Subcommand | Touches the server | Purpose |
|---|---|---|
| `doctor [model-dir]` | read | Checks the CLI, the `az` session, the environment and that the solution is unmanaged |
| `validate <dir\|file>` | no | Structural (JSON Schema) + semantic checks (platform rules, references) |
| `plan <model-dir> [--json]` | read | Diff → `+ create` / `~ update` (field `old → new`) / `- delete` / `! blocked` / `? unmanaged` |
| `apply <model-dir> --plan-file <f>` | write | Runs exactly the saved plan. Aborts if the plan is stale. Deletes only what the plan lists, with `deletion: solution`. |


## Plan output

```
Dataverse metadata plan
  env      : https://contoso-dev.crm4.dynamics.com (dev, /repo/.env.dev)
  solution : prfx_crm_Core (unmanaged)
  az user  : dev@contoso.com (tenant 0000…)

  + create  choice  prfx_crm_choice_OrderStatus  4 options
  + create  table   prfx_crm_Order  primary prfx_OrderNumber: autonumber
  + create  lookup  prfx_crm_Order.prfx_CustomerId  → prfx_crm_Customer (cascade restrict)
  ~ update  column  prfx_crm_Customer.prfx_Name
              max_length: 100 → 160
  ~ update  option  prfx_crm_choice_CustomerSegment:100000002
              label: "VIP" → "Key Account"

Blocked — never applied; align the model with the server or change it manually:
  ! column  prfx_crm_Customer.prfx_Score  type: "integer" → "decimal"
              column type cannot be changed in place (needs a new column + data migration)

Unmanaged — on the server but not in the model (warning only, never touched):
  ? column  prfx_crm_customer.prfx_legacycode  StringType
  ? option  prfx_crm_choice_OrderStatus:100000009  Archived

Summary: 3 to create, 2 to update, 0 to delete, 1 blocked, 2 unmanaged.
```


## Status footer

Every `plan` and `apply` ends with a fixed footer, in plain text, for agents to act on without interpreting the rest:

```
STATUS: changes-pending        # no-changes | blocked | error | applied | stale-plan
PLAN FILE: /repo/.dvac/metadata/plan.json
DOUBLE CONFIRMATION: none      # or one "  - <item>" line per item to confirm twice
NEXT (only after the user confirms): npx --no-install dvac metadata apply /repo/dataverse/metadata --plan-file /repo/.dvac/metadata/plan.json
```

- `NEXT` is the exact command to run after the user confirms, with paths relative to the folder where `plan` ran (the repo root) and the environment flags of the `plan` run.
- On `STATUS: error` (or `stale-plan`, `blocked`), `REASON:` and `FIX:` replace `NEXT`. `FIX` names the next action — often a question for the user (environment URL, tenant). Before relaying an `az login`, check `az account list` for an existing session in the tenant (see `prerequisites.md`).
- `--json` prints the plan as JSON instead, for CI.

## Action kinds

| Kind | `+ create` | `~ update` (applied in place) |
|---|---|---|
| choice | new global Choice, with its options and colors, created directly in the solution (`MSCRM.SolutionUniqueName` header) | `label`, `description`; added to the solution if missing |
| option | new value of a global or local Choice (`InsertOptionValue`) | `label`, `color` (`UpdateOptionValue`, labels in other languages are kept) |
| status | new status reason (`InsertStatusValue`) | `label`, `color` |
| table | new table + primary column (never an `existing` one), created directly in the solution (`MSCRM.SolutionUniqueName` header) | `label`, `label_plural`, `description`, `auditing`; added to the solution if missing |
| column | new column, with its options for a local Choice | `label`, `description`, `required_level`, `auditing`, `searchable`, `max_length`, `min`, `max`, `precision`, `precision_source`, `format`, `default`, `display`, `true_label` / `false_label` (`UpdateOptionValue`), `primary_image` (only to `true`), `behavior` (once, from `userlocal`) |
| lookup | new N:1 relationship + lookup column; a list of targets → `CreatePolymorphicLookupAttribute` | `cascade.<action>` for delete, assign, share, unshare and reparent — only the changed actions are written; Merge and RollupView are kept as on the server. Label and the other fields go through `column` |
| target | new table of a polymorphic lookup: a relationship on the existing column | — |
| n:n | new many-to-many relationship | `searchable`; added to the solution if missing. The definition is read, changed and written back, so its menu on the forms is kept |
| formula | new formula column (`SourceType: 3` + `FormulaDefinition`), created directly in the solution; the column is then re-read until Dataverse has accepted the formula | `formula`, `label`, `description`, `searchable`, `auditing` and the result-type attributes (`max_length`, `min`, `max`, `precision`, `display`) |
| key | new alternate key | — |

Labels are written with `MSCRM.MergeLabels: true`, so translations in other languages are kept. A label change lists only the languages that differ (e.g. `label: 1036="Ordre" → 1036="Commande"`). Only the components the run touched are published (`PublishXml`).

## Blocked changes

A blocked change is never run. The plan exits with code 1, and `apply` refuses any plan that contains one.

| Change | Why | What to do |
|---|---|---|
| A label in a language not provisioned in the environment | Dataverse rejects labels in a language it doesn't have | Ask an admin to enable the language, or remove it from the model |
| Column `type` | Dataverse cannot convert a column in place | Revert the YAML, or add a new column, migrate the data, and remove the old one manually |
| Choice bound to a column | The binding is fixed at creation | Same as above |
| Lookup `target`: a second table on a lookup created with one, or no table in common | The kind of lookup is fixed at creation | New lookup column |
| `tables` or `intersect` of a many-to-many relationship | Fixed at creation | New relationship with another name; the links don't follow |
| Between `choice` and `options` | The binding is fixed at creation | New column + migration |
| `state` of a status reason | Fixed at creation | New status reason |
| `existing: true` table not found | dvac never creates it | Install the product, or fix `key` |
| `deletion`: still used by … | A form, view, flow, plug-in step or other component uses what would be deleted, and dvac never changes these | Remove it from them first, or declare it again |
| `max_size_kb` (file/image) | Fixed at creation | Revert the YAML |
| `behavior` other than a first change from `userlocal` | Dataverse allows a single, one-way change | Revert the YAML |
| Table `ownership` / `table_type` | Fixed at creation | New table + migration |
| Primary column | Fixed at creation | Revert the YAML |
| Alternate key `columns` | Keys are immutable | Add a new key, or `deletion: solution`: the key is deleted, then created again |
| Formula `result_type`, or switching between a simple column and a formula column | The column type is fixed at creation | Revert the YAML, or add a new column |

## Unmanaged

Scope is the components whose names start with `publisher.scope` (default `{prefix}_`):

- global Choices and custom tables in that scope
- `{prefix}_` custom columns on modeled tables, excluding the columns Dataverse adds by itself (`…name`, the `…_base` of a money column, the `…id` of an image). Formula, calculated and rollup columns show their source (e.g. `formula DecimalType`).
- alternate keys on modeled tables
- options of modeled Choices, local or global, and status reasons of modeled tables
- targets of modeled lookups
- many-to-many relationships in that scope, or of a modeled table

It is a warning: the tool never touches these. Either add the item to the model, or let the model own the solution with `deletion: solution`.

## Deletion

With `deletion: solution` in `_meta`, the plan deletes what the solution holds and the model no longer declares: tables, columns, Choices, options, status reasons, targets of a lookup that keeps at least one, many-to-many relationships and keys. The default, `none`, deletes nothing.

```
  - delete  key     prfx_crm_Order.prfx_crm_order_free_key  (prfx_free)
  - delete  column  prfx_crm_Order.prfx_free  text, holds data
  - delete  table   prfx_crm_gone  empty

Unmanaged — on the server but not in the model (warning only, never touched):
  ? column  prfx_crm_Order.prfx_total  rollup StringType — kept: dvac can't describe a rollup text column
  ? table   prfx_crm_linked  kept: it holds what dvac doesn't manage: relationship other_linked_order (…)

DOUBLE CONFIRMATION:
  - delete column prfx_crm_Order.prfx_free, with the value of 3 row(s)
```

- **Kept, with the reason**: outside the solution, without the publisher prefix, installed by a managed solution, or impossible to describe. A table is also kept as long as it holds one of these.
- **Blocked** when something the plan doesn't delete still uses the component (`RetrieveDependenciesForDelete`). A formula column of the model is not a use: it is updated before.
- **What is lost is counted**: rows of a table, rows that hold a value in a column, links of a many-to-many relationship (up to 5,000). An "unknown number" means that Dataverse can't filter on the column. If data appears in what was empty, the plan is stale.
- **Renaming is a delete and a create**: the data doesn't follow. Create the new column, move the data, then remove the old one.
- Only the solution of the model in this environment changes. In UAT and production, the deletion travels with the managed solution, imported as an upgrade.
- `compare` lists what is only in the solution (`+`) whatever the setting: it never deletes.

## Stale plan

`apply` recomputes the plan and compares its environment, solution, actions and blocked items with the saved file. If anything differs, it aborts. Run `plan` again, have the user confirm again, and apply the new file. A change in the unmanaged list alone does not make a plan stale.

## Apply behavior

- Runs the actions in phase order: key deletes → Choices → options → tables → status reasons → columns → lookups → targets → many-to-many relationships → formula columns → keys, then the other deletes: many-to-many relationships → targets → options → status reasons → columns → tables → Choices. What was changed is published before the first delete, so that a formula no longer holds a column it stopped reading. A formula column that reads another one comes after it.
- Dataverse validates a formula after the write returns. After creating or updating a formula column, `apply` re-reads it (up to about a minute) and fails explicitly if `SourceType` isn't 3 or the stored `FormulaDefinition` differs from the model. Fix the formula, re-plan, and apply again.
- Stops at the **first failure**, then publishes whatever succeeded. Fix the cause, re-plan, and apply again. Because the plan is a diff, the next plan contains only what's left to do. If the process itself is killed, what it wrote may stay unpublished, and the next plan doesn't show it: publish all customizations from the maker portal.
- Retries transient errors automatically: lock contention ("Cannot start another…"), metadata cache `0x80040216` / `0x80060891`, an SQL deadlock (`Sql Number: 1205`), HTTP 429, and HTTP 503 on a read. A read whose connection is lost is sent once more. A 404 is never retried: "not found" is an answer. Set `DVAC_DEBUG=1` to print every Web API call with its duration.
- Every request made during `apply`, and the post-apply check, sends `Consistency: Strong`, so reads see the changes just written rather than the metadata cache.
- After a successful run it computes the plan again and expects it to be empty. Because that check bypasses the cache, a non-empty result is a **real** difference, not a delay. Investigate it; don't wait and retry.
- Components are associated with the solution through the `MSCRM.SolutionUniqueName` header, the documented name. Dataverse silently ignores an unknown header such as `MSCRM.SolutionName`, so a component created with it lands **outside** the solution. This also applies to global Choices: with the correct header they are in the solution as soon as they're created, so no `AddSolutionComponent` call is needed. `AddSolutionComponent` is used only for an existing component that is missing from the solution.
- Dataverse stores global Choice names in lowercase, and `Name='…'` lookups are case-sensitive, so the tool always queries the lowercase name.

## Exit codes

| Code | `plan` | `plan --detailed-exitcode` (CI) | `apply` / `validate` / `doctor` |
|---|---|---|---|
| 0 | plan computed (any `STATUS`) | no changes | success |
| 1 | error or guard refusal | error, refusal, or blocked changes | failure / refusal |
| 2 | — | changes pending | — |

## Common Dataverse errors during apply

These complement the error table in `dataverse:dv-metadata`.

| Symptom | Likely cause | Fix |
|---|---|---|
| `0x8004431a` publisher prefix | The model `prefix` doesn't match the solution publisher | Align `publisher.prefix` with the solution's publisher |
| `REFUSED: … MANAGED` | The solution was imported as managed there | Target the environment where the solution is developed; never change a managed solution |
| `REFUSED: solution … not found` | The solution hasn't been created yet | Create it with `dataverse:dv-solution` |
| `az … failed` / `no usable az session` | No `az` session in the target tenant | First `az account list --all --query "[?tenantId=='<TENANT_ID>']" -o table`: a row → re-run with `--tenant <TENANT_ID>`; none → the user runs `az login --tenant <TENANT_ID>` |
| `the environment refuses the account …` (401, `0x80072560`) | The token is from another tenant, or the user isn't in the environment | Follow the `FIX:` line: `TENANT_ID`, another `az` session, or access given by an administrator |
| Lookup creation fails on the target | The target table doesn't exist yet, or it's a system table you don't have access to | Check `target`; add the target table to the model |
