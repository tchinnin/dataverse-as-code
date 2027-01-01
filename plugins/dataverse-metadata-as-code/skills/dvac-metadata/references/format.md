# `.dv.metadata.yaml` format reference

The JSON Schemas in [`schemas/`](https://github.com/tchinnin/dataverse-as-code/tree/main/cli/schemas/metadata) are authoritative. This page explains them. Annotated examples are in [`samples/`](samples/).

Every file starts with the `yaml-language-server` directive so VS Code validates it as you type:

```yaml
# yaml-language-server: $schema=https://raw.githubusercontent.com/tchinnin/dataverse-as-code/main/cli/schemas/metadata/table.schema.json
```

## Files

| File | Schema | Content |
|---|---|---|
| `_meta.dv.metadata.yaml` | `meta.schema.json` | `version`, `publisher.{prefix, scope?, solution}`, `locale`, `languages?`, `deletion?` |
| `choices.dv.metadata.yaml` | `choices.schema.json` | `choices:` map of global Choices |
| `relationships.dv.metadata.yaml` | `relationships.schema.json` | `relationships:` map of many-to-many relationships |
| `tables/<key>.dv.metadata.yaml` | `table.schema.json` | One table, with its columns and alternate keys |

The tool finds table files with a glob over `tables/*.dv.metadata.yaml`. There is no manifest, and the tool works out the dependency order itself: Choices → tables → status reasons → columns → lookups and their targets → many-to-many relationships → formula columns → keys, then the deletes.

## Names

Every table, column, global Choice, many-to-many relationship and alternate key name starts with the publisher prefix (`{prefix}_…`) — a Dataverse rule for custom components. The only exception is the `key` of an [existing table](#existing-tables). The rest of the name is yours: the format and the validator impose no naming convention. Apply your team's best practices; the samples use one possible scheme (`prfx_crm_Order`, `prfx_crm_choice_OrderStatus`, `prfx_CustomerId`).

YAML keys are **Schema Names**, so their casing is kept. The tool compares names case-insensitively, the way Dataverse logical names work. References such as `choice:`, `target:` and key `columns:` may be written in either case.

## `_meta`

| Key | Required | Notes |
|---|---|---|
| `version` | yes | `"1.0"` |
| `publisher.prefix` | yes | 2–8 lowercase alphanumeric characters, permanent |
| `publisher.scope` | no | Schema-name prefix (default `{prefix}_`) that limits the `? unmanaged` report to components named `{scope}…`. Never enforced on model names. |
| `publisher.solution` | yes | Unique name of the **unmanaged** solution |
| `locale` | yes | `en`, `fr`, `es`, `de`, `it`, `pt` or `nl` — the base language (environment's primary language). A plain-string label is written in it. |
| `languages` | no | LCIDs the labels are translated into, e.g. `[1033, 1036]` — see [Localization](#localization) |
| `deletion` | no | `none` (default): what the model no longer declares is reported, never deleted. `solution`: it is deleted — see [Deletion](plan-apply.md#deletion) |

## Localization

Every label can be a string (base language) or a map keyed by **LCID**:

```yaml
# _meta.dv.metadata.yaml
locale: en
languages: [1033, 1036]

# tables/prfx_crm_Customer.dv.metadata.yaml
label: {1033: Customer, 1036: Client}
columns:
  prfx_Name:
    label:
      1033: Name
      1036: Nom
    description: {1033: Customer legal name., 1036: Raison sociale du client.}
```

Localizable fields: table `label`, `label_plural`, `description`; column `label`, `description`, `true_label`, `false_label`; key `label`; Choice `label`, `description`, option `label` and status reason `label`.

- A map must contain the base language (`locale`) — Dataverse needs it to create the component.
- A language of `languages` that a label doesn't translate is a **warning**, not an error. Without `languages`, no translation is expected.
- The plan compares only the languages the model declares; `apply` writes them with `MergeLabels`, so other translations on the server are kept.
- Every language used must be **provisioned** in the environment: `doctor` checks it and `plan` blocks otherwise. The same languages must also be enabled in test and production before the solution is imported.

## Global Choice

```yaml
choices:
  prfx_crm_choice_OrderStatus:
    label: Order Status Choice
    description: Lifecycle of a customer order.
    options:
      - {value: 100000000, label: Draft, color: "#9EA6B3"}
      - {value: 100000001, label: Confirmed}
```

- Custom option values start at `100000000`. Values must be unique.
- `color` is managed only if declared.
- An option you remove from the YAML is reported as `? unmanaged`, or deleted with `deletion: solution`. Rows that hold a deleted option keep a number without a label.

## Table

| Key | Default | Managed after creation |
|---|---|---|
| `key` | — (required) | — (identity) |
| `label` | — (required) | yes |
| `label_plural` | `label + "s"` at creation | only if declared |
| `description` | `label` at creation | only if declared |
| `ownership` | `user` | **blocked** if it differs |
| `table_type` | `standard` (`activity`, `elastic`) | **blocked** if it differs |
| `auditing` | `false` | yes |
| `columns` | — (required, exactly one `primary: true`) | see below |
| `existing` | `false` | — see [Existing tables](#existing-tables) |
| `status_reasons` | none | yes — see [Status reasons](#status-reasons) |
| `keys` | none | created; a change to a key's columns is **blocked**, or a delete and a create with `deletion: solution` |

### Existing tables

A table the project doesn't own — standard (`Account`, `Contact`…) or from another product — is modeled for what the project adds to it:

```yaml
# tables/Account.dv.metadata.yaml
key: Account
existing: true
columns:
  prfx_LoyaltyNumber:
    label: Loyalty Number
    type: text
    max_length: 20
```

- It takes `columns`, `status_reasons` and `keys` only, without a primary column. `label`, `ownership`, `auditing`… are refused: they belong to the owner of the table.
- `key` may lack the publisher prefix; its columns and keys may not.
- The table must exist in the environment. It is never created, changed or deleted. A table outside the solution is added to it **without its other components**.
- To delete the last column, key or status reason of such a table, keep the file with `columns: {}` and `deletion: solution`, apply, then delete the file. Without its file, the table isn't read and nothing of it is deleted.

### Status reasons

```yaml
status_reasons:
  - {value: 100000001, label: On Hold, state: active, color: "#FFB900"}
  - {value: 100000002, label: Returned, state: inactive}
```

- They are the project's own options of `statuscode`: values start at `100000000`. The built-in ones (1, 2…) are not declared.
- `state` is `active`, `inactive`, or the number of a state for a table with other ones. It can't change once created (**blocked**).
- `label` is managed; `color` only if declared.

## Columns

Common attributes:

| Attribute | Applies to | Managed when |
|---|---|---|
| `label`, `type` | all | always (`type` change → **blocked**) |
| `required` / `required_level` | all | always; default `none` |
| `description`, `auditing`, `searchable` | all | only if declared |
| `primary` | text, autonumber | exactly one per table; it can't be changed later |

Type-specific attributes:

| `type` | Attributes | Notes |
|---|---|---|
| `text`, `email`, `url`, `phone` | `max_length` | text ≤ 4000 |
| `multiline` | `max_length` | |
| `autonumber` | `format` (required), `max_length` | e.g. `"ORD-{SEQNUM:6}"` |
| `integer` | `min`, `max` | Int32 — use decimal or text for IDs that can exceed it |
| `decimal` | `min`, `max`, `precision` | default type for amounts |
| `money` | `min`, `max`, `precision_source` (`currency` default \| `pricing` \| `fixed`), `precision` (0–4, only with `fixed`) | |
| `boolean` | `default`, `true_label`, `false_label` | labels default to Yes/No in each language |
| `date` | — | date only |
| `datetime` | `behavior`: `userlocal` \| `timezoneindependent`; `display`: `datetime` (default) \| `date` | `display` is the form format only, independent of storage. `userlocal` → another behavior is allowed once; anything else is **blocked** |
| `choice` | `choice` or `options` (one of them), `default` | `default` must be an option value |
| `multichoice` | `choice` or `options` (one of them) | Dataverse doesn't support a default value |
| `lookup` | `target` (required), `cascade` (required, unless every target gives its own) — see [Lookup targets](#lookup-targets) and [Relationship behavior](#relationship-behavior) | creates the N:1 relationship `{table}_{ColumnName}` |
| `file` | `max_size_kb` (default 32768) | size can't be changed later |
| `image` | `max_size_kb`, `primary_image: true` | at most one primary image per table; it can be moved to another column but never unset |
| `formula` | `formula` (required), `result_type` (required), then the attributes of the result type | Power Fx formula column — see [Formula columns](#formula-columns) |

### Local Choices

`options` holds the options of a Choice that only this column uses, in the format of a [global Choice](#global-choice):

```yaml
prfx_ChannelCode:
  label: Channel
  type: choice
  options:
    - {value: 100000000, label: Web, color: "#0078D4"}
    - {value: 100000001, label: Phone}
  default: 100000000
```

A column can't move between a local and a global Choice (**blocked**).

## Lookup targets

`target` is a table, or the list of tables of a **polymorphic** lookup:

```yaml
prfx_SourceId:
  label: Source
  type: lookup
  target: [Account, prfx_crm_Customer]
  cascade: referential           # for every target

prfx_OriginId:
  label: Origin
  type: lookup
  target:
    - {table: Account, cascade: restrict}
    - {table: prfx_crm_Customer, cascade: referential}
```

- Each target is a relationship with its own `cascade`: the one of the target, else the one of the column. The column needs none when every target has one.
- A target can be added to a polymorphic lookup, and removed with `deletion: solution` (the rows that point to that table lose the link).
- A lookup that has **one** target can't get a second one (**blocked**): Dataverse refuses it unless the lookup was created with several, and doesn't say which ones were.
- To replace every target is **blocked**: it is another column.
- The Customer and Owner types of Dataverse are outside the model.

## Many-to-many relationships

`relationships.dv.metadata.yaml` holds them all, because they belong to two tables. One-to-many relationships are not listed here: they are lookup columns.

```yaml
relationships:
  prfx_crm_Order_Account:
    tables: [prfx_crm_Order, Account]
  prfx_crm_Customer_Partner:
    tables: [prfx_crm_Customer, prfx_crm_Customer]   # a table with itself
    intersect: prfx_crm_partnership
    searchable: false
```

| Key | Required | Notes |
|---|---|---|
| `tables` | yes | The two tables, in any order. A table of the publisher must be in the model; another one (`Account`) needs no file. Fixed at creation. |
| `intersect` | no | Name of the hidden table that holds the links (default: the name of the relationship). Fixed at creation. |
| `searchable` | no | Whether Advanced Find proposes the relationship (`true` at creation). Managed only if declared. |

- To rename one, or change its tables, is to create another one: the links don't follow.
- How the relationship shows in the related menu of the forms belongs to the forms: created with the plural name of the table, never changed afterwards.
- A many-to-many relationship holds no column of its own. When the link needs data, model a table with two lookups instead.

## Relationship behavior

`cascade` mirrors the maker portal's relationship behavior. It takes either a preset or a custom mapping per action.

```yaml
prfx_CustomerId:
  type: lookup
  target: prfx_crm_Customer
  cascade: restrict              # preset

prfx_ProjectId:
  type: lookup
  target: prfx_crm_Project
  cascade:                       # custom — omitted actions are none
    delete: removelink
    share: active
    unshare: active
    reparent: userowned
```

| Preset | Portal | delete | assign, share, unshare, reparent |
|---|---|---|---|
| `parental` | Parental | `all` | `all` |
| `referential` | Referential, Remove Link | `removelink` | `none` |
| `restrict` | Referential, Restrict Delete | `restrict` | `none` |

| Action | Values (portal label) |
|---|---|
| `delete` (required in a mapping) | `all` (Cascade All), `removelink` (Remove Link), `restrict` (Restrict) |
| `assign`, `share`, `unshare`, `reparent` | `none` (Cascade None), `all` (Cascade All), `active` (Cascade Active), `userowned` (Cascade User-owned) |

- Prefer a preset; use a mapping only when a preset doesn't fit. A mapping identical to a preset is equivalent — the plan shows no difference.
- Merge and RollupView are created as Cascade None and never changed by `apply`.
- `validate` rejects a table with more than one parental relationship (any action `all`/`active`/`userowned`, or `delete: all`) and warns on `delete: all` (needs explicit confirmation) and on `active`/`userowned` with `ownership: org`.
- `on_delete` is no longer accepted: `restrict` → `cascade: restrict`, `removelink` → `cascade: referential`, `cascade` → `cascade: {delete: all}`.

## Formula columns

A formula column (Dataverse *fx Formula*, `SourceType` 3) holds a Power Fx formula. Dataverse computes its value.

```yaml
prfx_AmountWithTax:
  label: Amount Incl. Tax
  type: formula
  result_type: decimal        # decimal | integer | text | boolean | datetime | date | choice
  formula: "If(prfx_amount > 0, prfx_amount * 1.2)"
  precision: 2                # attributes of the result type: decimal → min, max, precision
  description: Amount with 20% tax; empty when the amount is 0 or missing.
```

- `result_type` is the type of the value the formula returns. The other attributes follow the rules of that type (`max_length` for text, `min`/`max`/`precision` for decimal, `behavior`/`display` for datetime, `choice` (required) for choice). Money is not a formula result type in Dataverse.
- `primary`, `default`, `required` and `required_level` are rejected (along with `format`, `target`, `cascade`, `max_size_kb`, `primary_image`, `true_label`, `false_label`): Dataverse computes the value.
- The formula references columns of the **same table** by their **logical name** (lowercase), e.g. `prfx_amount`. `validate` checks, on a best-effort basis, that every `{prefix}_…` name it reads is a column of the table. Strings, `'quoted names'` and names after a `.` (related-table columns reached through a lookup) are not checked. A formula can't read its own column, and formulas can't depend on each other in a cycle.
- `apply` creates formula columns after every other column and lookup of the run, and a formula after the formulas it reads.
- The plan compares formulas with whitespace and line breaks collapsed (outside string literals), so a multi-line YAML block (`formula: |`) and a single-line one are the same.
- A change of `formula`, `label`, `description` or a result-type attribute is a `~ update`. A change of `result_type`, or between a simple column and a formula column, is **blocked**.

Calculated and rollup columns, column security profiles, forms and views are **outside the model**: never touched. `plan` warns about calculated and rollup columns, and `compare` about everything the solution holds that the model can't. Handle them with `dataverse:dv-metadata`.

## Alternate keys

```yaml
keys:
  - schema_name: prfx_crm_customer_customernumber_key
    columns: [prfx_customernumber]
    label: Customer Number Key
```

Dataverse builds the index asynchronously after creation.
