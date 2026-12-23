---
name: dvac-metadata
description: "Use when creating or changing Dataverse tables, columns, formulas, Choices, lookups, N:N relationships or keys as code, writing .dv.metadata.yaml files, or previewing (plan), applying or checking schema changes."
license: MIT
compatibility: Requires the dvac CLI 1.0.0 or later (npm package @tchinnin/dataverse-as-code) in the project, Node.js 22+, the Azure CLI.
user-invocable: true
allowed-tools: Read, Write, Edit, Grep, WebSearch
argument-hint: "<schema change request>"
metadata:
  author: dataverse-as-code
  version: "1.0.0"
---

## Run

Every step is one command; your only job is the YAML.

**The CLI.** Every command is `npx --no-install dvac …`, run from the repo root: the version pinned in the project's `package.json` (1.0.0 or later). When it isn't found, stop and give the user the fix; never run another version, never drop `--no-install`:

- `package.json` already lists `@tchinnin/dataverse-as-code` → `npm ci`
- otherwise → add `node_modules/` to `.gitignore`, then run this from the repo root and commit `package.json` and `package-lock.json`, even when the project has no JavaScript:

  ```sh
  npm install --prefix . --save-dev --save-exact @tchinnin/dataverse-as-code@1.0.0
  ```

1. Edit the YAML under `dataverse/metadata/` ([format](references/format.md)).
2. Run `npx --no-install dvac metadata plan dataverse/metadata`, adding `--stage <stage>` for another environment than `.env.dev`, or `--env-url <url> [--tenant <id>]` when the user gave a URL.
3. Show the output to the user **unchanged**, then act on its `STATUS:` line:

| STATUS | Do |
|---|---|
| `changes-pending` | Ask the user to confirm the change list — twice for each `DOUBLE CONFIRMATION` line. Then run the `NEXT` line exactly as printed. |
| `no-changes` | Done. |
| `blocked` | Fix the YAML ([blocked changes](references/plan-apply.md#blocked-changes)), back to step 2. |
| `error` | Do what `FIX` says (often: ask the user something). Don't investigate further. |

4. After `apply`: `applied` → done, remind the user to commit `dataverse/metadata/`. `stale-plan` → back to step 2. `error` → show `REASON` and `FIX`, stop.

To bring existing tables into the model, use `dvac-metadata-solution` (`import`) on a solution exported and unpacked with `dataverse:dv-solution` — never write the YAML of an existing table from memory.

Not in this loop: `validate` (plan validates; where the plugin's hook runs, it also validates on save), `doctor --min-cli 1.0.0` (only to diagnose an `error`: tooling, sessions, environment, and whether the CLI suits this skill), `--json`, and any other read of Dataverse or ad-hoc script — the plan is the only read of the environment.

**Large changes.** For many tables at once, delegate steps 1–2 to the `dvac-metadata-planner` agent (or, where it isn't available, to a general sub-agent, or do them here): the YAML and its corrections stay out of this conversation. It starts with nothing, so its prompt holds the path of this skill's folder, the request, the tables and columns to describe, the conventions to apply, and the environment flags. It returns the files it changed and the last plan output, unchanged; steps 3–4 stay here, because only you can ask the user. For a small change, delegating costs more than it saves.

## Official skill

`dataverse:dv-metadata` owns how Dataverse metadata is created and modified (SDK, Web API, solution headers, publishing, error codes). Load it only when you need Dataverse know-how the format doesn't give (procedures, error codes). If it is not installed, **strongly recommend the user install it** before proceeding. This skill adds a declarative model and the tooling that reconciles it. It does not restate the official procedures.

## Best practices

This skill defines the model format and the tooling, **not** how to design a schema. Names, column types, ownership, global vs. local design choices and review rules are the project's best practices. The validator only enforces Dataverse platform rules (publisher prefix, types, references, API constraints).

Apply the conventions already in your context (the project's instructions, loaded skills) — don't search for them. If there are none, follow the user's request and the format rules; best-practice skills such as the `powerplatform-bestpractices` marketplace (`ppbp-*`) can be added.

## Connection

- **Azure CLI token only.** Sign in with `az login`, adding `--tenant <TENANT_ID>` when the account spans several tenants.
- **Wrong active `az` tenant ≠ new login.** When `az account show` is on another tenant or the tool reports an `az` failure, first run `az account list --all --query "[?tenantId=='<TENANT_ID>']" -o table`. If a row exists, pass `--tenant <TENANT_ID>`: the tool reuses that session. Ask the user for `az login --tenant <TENANT_ID>` only when no row exists. Details in [`references/prerequisites.md`](references/prerequisites.md#2-azure-cli-session).
- **The tool needs the environment URL**, plus the tenant when the account spans several. It takes them from one source: `--env-url/--tenant` flags, else the `DATAVERSE_URL` / `ENVIRONMENT_STAGE` / `TENANT_ID` environment variables, else `<repo-root>/.env.<stage>` (`--stage`, default `dev`). The stage only names the environment: what decides is the solution, which must be unmanaged there. Details in [`references/prerequisites.md`](references/prerequisites.md#3-environment).
- If none is available, ask the user for the URL and tenant, and offer to create the committed `.env.<stage>` file ([format](references/prerequisites.md#3-environment)).
- **Which solution?** Read `solutions.yaml` at the repo root when it exists: it lists the project's solutions and their publisher. If it doesn't, ask the user, and offer to create it ([format](references/prerequisites.md#4-solution)). The CLI doesn't read it.

## Repository layout

```
<repo-root>/
├── .env.<stage>                          # optional — URL and tenant of each environment
├── solutions.yaml                        # optional — the project's solutions, for agents and pipelines
├── .dvac/metadata/                         # plan files (gitignored)
└── dataverse/
    └── metadata/                         # SOURCE OF TRUTH — metadata as code
        ├── _meta.dv.metadata.yaml        # publisher prefix, solution, locale
        ├── choices.dv.metadata.yaml      # every global Choice
        ├── relationships.dv.metadata.yaml # optional — every many-to-many relationship
        └── tables/<key>.dv.metadata.yaml # one table per file; file name = key
```

- **`dataverse/metadata/` is the source of truth.** If the project keeps a human-readable view of the model (ERD, design docs), update it in the same change — `dvac-metadata-docs` regenerates a Mermaid ERD from the YAML; the YAML wins on conflict.
- The `*.dv.metadata.yaml` suffix leaves room for future `dataverse/*` model families that follow the same pattern.

## What this skill adds

A declarative model (`dataverse/metadata/*.dv.metadata.yaml`) and the workflow of `dvac metadata` (every subcommand is in [`references/plan-apply.md`](references/plan-apply.md#subcommands)). A hook validates the files an agent edits, on the platforms that run it; nothing depends on it.

## Workflow: plan → confirm → apply

The loop is the one in [Run](#run). The user confirms the target (environment and solution, at the top of the plan) and the exact change list, and **twice** each `DOUBLE CONFIRMATION` line:

- an organization-owned table (ownership is permanent)
- a lookup with cascade delete (child rows are deleted with the parent)
- every `- delete`, with what it loses: rows of a table, values of a column, links, labels (only with `deletion: solution`)

Never run `apply` without a plan the user has just seen, and never edit the `NEXT` line.

## Model files

```yaml
# dataverse/metadata/_meta.dv.metadata.yaml
version: "1.0"
publisher:
  prefix: prfx
  scope: prfx_crm_         # optional — limits the "? unmanaged" report to prfx_crm_… components
  solution: prfx_crm_Core  # unmanaged in the environment
locale: en
deletion: none             # default — solution: delete what the model no longer declares
```

- `choices.dv.metadata.yaml` holds every global Choice.
- `relationships.dv.metadata.yaml` holds every many-to-many relationship ([format](references/format.md#many-to-many-relationships)); one-to-many ones are lookup columns.
- `tables/<key>.dv.metadata.yaml` holds one table per file, and the file name must equal `key`.
- Labels are plain strings in the base language, or `{LCID: text}` maps when `languages` is set in `_meta` — see [`references/format.md`](references/format.md#localization).
- A standard table, or the table of another product, is modeled with `existing: true`: only its custom columns, keys and status reasons are declared ([format](references/format.md#existing-tables)).
- YAML keys are **Schema Names**. They must start with the publisher prefix (except the `key` of an existing table); the rest follows the project's best practices.
- Every attribute, per column type, is listed in [`references/format.md`](references/format.md). Annotated samples are in [`references/samples/`](references/samples/).
- Attributes you leave out of the YAML are **not managed**. The tool never resets them on the server. The exceptions are `label`, `type`, `required`/`required_level` and table `auditing`, which always have a managed default.

## Safety model

- **Only where the solution is unmanaged, enforced by the tool.** Before any plan or apply, the server is asked for the model's solution: unmanaged → go; managed, unknown, or a built-in one (`Default`, `Active`) → refused. The tool never creates a solution. It also refuses an environment whose URL is declared by two `.env.<stage>` files. The stages `uat` and `prod` are refused, and so is the URL of `.env.uat` or `.env.prod` under any other name: `plan` included. There is no flag to override the guard. The environments where the solution is managed (UAT, prod) receive changes through the project's ALM pipeline.
- **Managed components are left alone.** A change to a table, a column or a Choice that a managed solution installed is `! blocked`: it changes in its source environment. Adding a new column to such a table is allowed.
- **Deletes nothing by default.** Server components that aren't in the model are `? unmanaged`: a warning, never touched. Changes that would need to recreate a column or a table are `! blocked`.
- **Deletes only on opt-in**, with `deletion: solution` in `_meta`: the **tables, columns, Choices, options, status reasons, lookup targets, many-to-many relationships and alternate keys** that the solution holds and the model no longer declares. Each one is a `- delete` line and a double confirmation that says what is lost. An alternate key whose columns change is deleted and created again.
- **Never deleted, whatever the setting**, and listed with the reason (`kept: …`): what is outside the solution, without the publisher prefix, installed by a managed solution, or of a type the format can't describe; a table that holds any of these, or is in such a many-to-many relationship. A component still used by a form, a view, a flow or anything else blocks the plan: the user removes it there first. dvac never edits forms and views.
- **Import first.** Turn `deletion: solution` on only once the model describes the whole solution (`dvac-metadata-solution`), and read the first plan as a list of what the model forgot. Never turn it on without the user asking.

## Common issue: blocked changes

A column type change (including a formula's `result_type`), a change of bound Choice, an ownership change or a primary-column change cannot be applied in place. Either revert the YAML to match the server, or plan a new column plus a data migration. The full list and the alternatives are in [`references/plan-apply.md`](references/plan-apply.md).

## Common issue: changes made in the maker portal

A change made directly in the environment shows up as `~ update` (the model would revert it) or as `? unmanaged`. Bring the change into the YAML **before** applying, or the next apply overwrites it — `dvac-metadata-solution` does it from the exported, unpacked solution (`compare` shows the differences, `import` aligns the model).

## Anti-patterns (DO NOT DO)

| Anti-pattern | Correct approach |
|---|---|
| Writing ad-hoc Python/PowerShell scripts that create tables or columns | Describe the change in `dataverse/metadata/` and run plan → apply |
| Running `apply` without showing the plan to the user, or reusing an old plan | Plan, show it, get confirmation, then apply that plan file |
| Pointing the tool at UAT/prod | Their solution is managed, so the tool refuses; promote through the ALM pipeline |
| Deleting server components that the plan reports as unmanaged with a script | Add them to the model, or propose `deletion: solution` to the user |
| Setting `deletion: solution` on your own to clear a list of unmanaged components | Ask the user; first check that none of them is a forgotten part of the model |
| Editing the CLI in `node_modules/`, or running another version of it | Edit only the model files; update the version pinned in `package.json`; propose tooling changes upstream |
| `choice:` and `options:` on the same column | One of them: `choice:` references a global Choice, `options:` is a local one |

## Skill boundaries

- ERD of the model → `dvac-metadata-docs`
- Model and unpacked solutions (import for adoption or realignment, compare for differences) → `dvac-metadata-solution`
- Plug-in registrations as code → `dvac-plugins`
- Schema design conventions and reviews → the project's best practices
- Forms, views, calculated and rollup columns, column security profiles → `dataverse:dv-metadata` (outside this model: never touched)
- Solution creation, export, pull-to-repo → `dataverse:dv-solution`
- Promotion to UAT/prod → the project's ALM pipeline
