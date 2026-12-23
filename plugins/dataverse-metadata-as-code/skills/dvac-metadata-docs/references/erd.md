# ERD reference

`dvac metadata doc` turns the `dvac-metadata` model into a Mermaid [`erDiagram`](https://mermaid.js.org/syntax/entityRelationshipDiagram.html). GitHub, Azure DevOps and VS Code (with a Mermaid extension) render it in Markdown.

## Entities

One entity per table file, named by its `key` (Schema Name). Tables are sorted by key, case-insensitively.

## Attributes

Each line is `<type> <Schema Name> [keys] "<comment>"`:

| Line | Meaning |
|---|---|
| `guid <logicalname>id PK` | The table's primary key, created by Dataverse. Its comment is the table label, or `existing table (partial)` when the model only holds what the project adds to it. |
| `<type> <column>` | A column of the model, in model order; the primary (name) column comes first. `<type>` is the model `type`. |
| `fx_<result_type>` | A Power Fx formula column and the type of the value it returns. |
| `FK` | A lookup column. |
| `UK` | A column of an alternate key. |

The comment holds the column label, then `primary name`, `required` and `choice <global Choice>` or `local choice, <n> options` when they apply. Double quotes in labels become single quotes (Mermaid cannot escape them).

## Relationships

One relationship per target of a lookup column: `<target> <parent>--o{ <table> : "<column> (<cascade>)"`.

- `||` — the lookup is required: every row has exactly one parent.
- `|o` — the lookup is optional: zero or one parent.
- `<cascade>` is the preset (`parental`, `referential`, `restrict`) or the custom mapping, as in the plan.

A target outside the model (`account`, `systemuser`…) or outside `--tables` appears as an entity without columns.

A many-to-many relationship is drawn as `<table> }o--o{ <table> : "<relationship>"`, as soon as one of its tables is in the diagram.

## Languages

Labels are written in the model's base language (`locale` in `_meta`). With `--lang <LCID>`, a label translated into that language is used instead; an untranslated label falls back to the base language.

## CI check

```sh
npx --no-install dvac metadata doc dataverse/metadata --out docs/dataverse/dvac-erd.md --check
```

Exit code `0` — the file is up to date. Exit code `1` — the file is missing or differs, or the model is invalid. The path `docs/dataverse/dvac-erd.md` is the suggested location; use the project's own when it has one. The check compares bytes, so use the same options as the command that wrote the file.
