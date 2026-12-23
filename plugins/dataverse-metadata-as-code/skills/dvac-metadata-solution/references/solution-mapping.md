# Solution → model mapping

`dvac metadata import` and `compare` read the SolutionPackager XML layout produced by `pac solution unpack` — read only, it never writes in the unpacked folder. This page lists what it reads and how each element becomes a `.dv.metadata.yaml` field, for `import` and `compare` alike. The format itself is described in the `dvac-metadata` skill (`references/format.md`).

## Files read

| File | Content used |
|---|---|
| `Other/Solution.xml` | `UniqueName`, `Publisher/CustomizationPrefix`, `languagecode` — only to create a missing `_meta` |
| `Other/Customizations.xml` | `<Languages>` — `languages` of a new `_meta` when there are several |
| `OptionSets/*.xml` | Global Choices (`IsGlobal` = 1, `OptionSetType` = picklist) |
| `Entities/<Table>/Entity.xml` | The table, its custom columns, status reasons and alternate keys; how many forms, views and charts it holds |
| `Entities/<Table>/Formulas/*.yaml` | Power Fx definitions of formula columns (`<column>: =<formula>`) |
| `Other/Relationships/*.xml` | Lookup targets and cascade behavior (one-to-many relationships); many-to-many relationships |

Only components named with the publisher prefix (`{prefix}_…`) are imported. Everything else in the solution (forms, views, apps, roles…) is listed as a warning, never described.

## Labels

Labels and descriptions are read for every language. With one language in the model they are plain strings; with several (`languages` in `_meta`, or an existing map) they are `{LCID: text}` maps restricted to the model's languages. Empty descriptions are left out.

## Tables

| XML | Field |
|---|---|
| `<Name>` / `entity Name` | `key` (file `tables/<key>.dv.metadata.yaml`). Without the publisher prefix (`Account`…): `existing: true`, with its prefixed columns, status reasons and keys only |
| options of `statuscode` from 100000000 | `status_reasons` |
| `LocalizedNames` | `label` |
| `LocalizedCollectionNames` | `label_plural` — new tables only, when it is not `label + "s"` |
| `Descriptions` | `description` |
| `OwnershipTypeMask` (`UserOwned` / `OrgOwned`) | `ownership` — written when `org` or already declared |
| `IsActivity`, `TableType` | `table_type` — written when not `standard` or already declared |
| `IsAuditEnabled` | `auditing` — written when `true` or already declared |
| `EntityKeys/EntityKey` | `keys` (`Name`, `AttributeName` list, `displaynames`) |

## Columns

A column is imported when `IsCustomField` = 1 and its name has the publisher prefix. The key is `PhysicalName` (the Schema Name).

| `Type` (`Format`) | `type` | Fields |
|---|---|---|
| `nvarchar` (`text`, `email`, `url`, `phone`) | `text`, `email`, `url`, `phone` | `max_length` ← `MaxLength` |
| `nvarchar` with `AutoNumberFormat` | `autonumber` | `format`, `max_length` |
| `ntext` | `multiline` | `max_length` |
| `int` (`none`) | `integer` | `min`, `max` — left out when they are the Int32 bounds |
| `decimal` | `decimal` | `min`, `max`, `precision` ← `Accuracy` |
| `money` | `money` | `min`, `max`, `precision_source` ← `AccuracySource` (0 fixed, 1 pricing, 2 currency), `precision` when fixed |
| `bit` | `boolean` | `default` ← `AppDefaultValue`; `true_label`/`false_label` when they differ from Yes/No |
| `datetime` | `date` when `Behavior` = 2 (DateOnly), else `datetime` | `behavior` (1 userlocal, 3 timezoneindependent), `display: date` when `Format` = date |
| `picklist` / `multiselectpicklist` | `choice` / `multichoice` | `choice` (`OptionSetName`) or `options` (inline `optionset`), `default` (choice, when not -1) |
| `lookup` | `lookup` | `target` and `cascade` from the relationships whose `ReferencingAttributeName` is the column; a list when there are several |
| `file` / `image` | `file` / `image` | `max_size_kb` ← `MaxValue`; `primary_image` from `DisplayMask` |
| any type with `SourceType` = 3 | `formula` | `result_type` from the type, `formula` from `Formulas/` (leading `=` removed) |

Common fields: `label` ← `displaynames`, `description` ← `Descriptions`, `primary: true` when `DisplayMask` holds `PrimaryName`, `required: true` for `ApplicationRequired`/`SystemRequired`, `required_level: recommended` for `Recommended`.

`cascade` is written as a preset (`parental`, `referential`, `restrict`) when the five actions match one, else as the shortest mapping.

### Optional fields of existing columns

The format manages `auditing`, `searchable`, `max_length`, `min`, `max`, `precision`, `precision_source`, `default`, `true_label`, `false_label`, `behavior`, `display`, `max_size_kb` and `primary_image` only when the file declares them. A column already in the model keeps its choice: these fields are updated when declared and never added. A new column gets every value the solution holds. `description` is added whenever the solution has one.

## Global Choices

`Name` → key, `displaynames` → `label`, `Descriptions` → `description`, each `option`: `value`, `labels` → `label`, `Color` → `color`. An existing color is kept when the solution has none.

## Many-to-many relationships

| XML (`EntityRelationshipType` = `ManyToMany`) | Field |
|---|---|
| `Name` | key |
| `FirstEntityName`, `SecondEntityName` | `tables` — the spelling and order of the model are kept |
| `IntersectEntityName` | `intersect` — written when it differs from the name, or already declared |
| `IsValidForAdvancedFind` | `searchable` — written when already declared, or `false` on a new relationship |

The display of the relationship on the forms is not described.

## Skipped

| Component | Reason |
|---|---|
| Table without `EntityInfo` | The solution carries only its forms or views — listed when it has the publisher prefix |
| Table without the publisher prefix and without custom columns, status reasons or keys of the project | Nothing to describe |
| Column, key, Choice or many-to-many relationship without the publisher prefix | Not the project's |
| Forms, views, charts and every other kind of component | Outside the model |
| `nvarchar` with format `textarea` (or another format without a model type) | No such type in the format |
| `int` with a format (`duration`, `timezone`, `language`…) | No such type in the format |
| Calculated (`SourceType` 1) and rollup (`SourceType` 2) columns | Outside the model |
| Formula column without a definition in `Formulas/`, or returning a type that is not a formula result type | Cannot be described |
| Lookup with no relationship, Customer or Owner column | Cannot be described |

When a skipped column is read by a formula, or a lookup targets a custom table of another solution, the validator rejects the result and nothing is written.

## Merging

- The same table in several solutions: columns are added; a column described differently is an error.
- The same Choice or relationship described differently by two solutions is an error.
- Only-in-the-model entries are kept: tables (file untouched), columns, keys, Choices, options and many-to-many relationships.
- Existing order is kept; new columns and keys come after, in solution order.

## Compare

`compare` builds the same model documents from the solution, without an existing model, and runs the `dvac-metadata` plan diff with the solution in the place of the server:

- **`~` differs** — a field the model declares (or a field the plan always manages: `type`, `label`, `required_level`, `ownership`, `table_type`, `auditing`, a lookup's `target` and `cascade`, the primary column, a key's columns) whose value differs from the solution. The solution value includes its defaults (Int32 bounds, `userlocal`, standard Yes/No labels…), so a model that declares a default is not reported.
- **`·` not declared** — a value the solution holds, outside the defaults, that the model leaves out (a column's `max_length`, `min`, `max`, `precision`…; a table's `label_plural` or `description`; a Choice's `description`). The format does not manage what a file leaves out, so this is not drift.
- **`+` / `-`** — components (table, column, key, Choice, option) on one side only. A table only in the model is one line, not one per column. A model component the solution holds in a form the format cannot read is listed under `!`, not as `-`.
- Not compared: solution membership.
