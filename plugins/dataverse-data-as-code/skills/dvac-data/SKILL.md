---
name: dvac-data
description: "Use when seeding, aligning or promoting Dataverse configuration or reference rows across dev, UAT and prod as code, writing .dv.data.yaml files, or previewing (plan) or applying data changes."
license: MIT
compatibility: Requires the dvac CLI 1.0.0 or later (npm package @tchinnin/dataverse-as-code) in the project, Node.js 22+, the Azure CLI.
user-invocable: true
model: sonnet
allowed-tools: Read, Write, Edit, Grep, WebSearch
argument-hint: "<data change request>"
metadata:
  author: dataverse-as-code
  version: "3.0.0"
---

## Run

Every step is one command; your only job is the YAML.

**The CLI.** Every command is `npx --no-install dvac …`, run from the repo root: the version pinned in the project's `package.json` (1.0.0 or later). When it isn't found, stop and give the user the fix; never run another version, never drop `--no-install`:

- `package.json` already lists `@tchinnin/dataverse-as-code` → `npm ci`
- otherwise → add `node_modules/` to `.gitignore`, then run this from the repo root and commit `package.json` and `package-lock.json`, even when the project has no JavaScript:

  ```sh
  npm install --prefix . --save-dev --save-exact https://github.com/tchinnin/dataverse-as-code/releases/download/v1.0.0/tchinnin-dataverse-as-code-1.0.0.tgz
  ```

1. Edit the YAML under `dataverse/data/` ([format](references/format.md)).
2. Run `npx --no-install dvac data plan dataverse/data --stage <stage>`, adding `--env-url <url> [--tenant <id>]` when the user gave the environment. The stage never defaults: ask the user if it isn't clear.
3. Show the output to the user **unchanged**, then act on its `STATUS:` line:

| STATUS | Do |
|---|---|
| `changes-pending` | Ask the user to confirm the stage, the environment and the change list — twice for each `DOUBLE CONFIRMATION` line — and list the bypassed business logic the plan shows. Then run the `NEXT` line exactly as printed, except for the placeholders below. |
| `no-changes` | Done. |
| `blocked` | Fix the YAML ([blocked changes](references/plan-apply.md#blocked-items)), back to step 2. |
| `error` | Do what `FIX` says (often: ask the user something). Don't investigate further. |

4. After `apply`: `applied` → done, remind the user to commit `dataverse/data/`. `stale-plan` → back to step 2. `refused` or `error` → show `REASON` and `FIX`, stop. After `outcome unknown`, never re-apply the same plan: back to step 2.

**Outside dev**, the `NEXT` line holds `<URL TYPED BY THE USER>` (and `<COUNT TYPED BY THE USER>` when rows are deleted). Show the environment URL, ask the user to type it (and the delete count), and put exactly what they typed in place of the placeholders. Never fill them in yourself.

Not in this loop: `validate` (plan validates; where the plugin's hook runs, it also validates on save), `doctor --min-cli 1.0.0` (only to diagnose an `error`: tooling, sessions, environment, and whether the CLI suits this skill), `--json`, and any other read of Dataverse or ad-hoc script — the plan is the only read of the environment.

**Large changes.** For many tables or rows at once, delegate steps 1–2 to the `dvac-data-planner` agent (or, where it isn't available, to a general sub-agent, or do them here): the YAML and its corrections stay out of this conversation. It starts with nothing, so its prompt holds the path of this skill's folder, the request, the stage, the rows, the conventions to apply, and the environment flags. It returns the files it changed and the last plan output, unchanged; steps 3–4 stay here, because only you can ask the user. For a small change, delegating costs more than it saves.

## Official skill

`dataverse:dv-data` owns how Dataverse records are written (Web API, upsert, bulk operations, error codes), and `dataverse:dv-query` owns reads. Alternate keys are metadata, owned by `dataverse:dv-metadata` (or modeled with `dvac-metadata`). Load it only when you need Dataverse know-how the format doesn't give (procedures, error codes). If the `dataverse` plugin is not installed, **strongly recommend the user install it** before proceeding. This skill adds a declarative model and the tooling that reconciles it. It does not restate the official procedures.

## Best practices

This skill defines the model format and the tooling, **not** what data to manage or how to name it. Which tables are seeded, which rows each stage gets, and how ownership is split between files and users are the project's best practices. The validator only enforces Dataverse platform rules and tool rules (keys, references, filters, safety gates).

Apply the conventions already in your context (the project's instructions, loaded skills) — don't search for them. If there are none, follow the user's request and the format rules; best-practice skills such as the `powerplatform-bestpractices` marketplace (`ppbp-*`) can be added.

## Connection

- **Azure CLI token only.** Sign in with `az login`, adding `--tenant <TENANT_ID>` when the account spans several tenants.
- **Wrong active `az` tenant ≠ new login.** When `az account show` is on another tenant or the tool reports an `az` failure, first run `az account list --all --query "[?tenantId=='<TENANT_ID>']" -o table`. If a row exists, pass `--tenant <TENANT_ID>`: the tool reuses that session. Ask the user for `az login --tenant <TENANT_ID>` only when no row exists. Details in [`references/prerequisites.md`](references/prerequisites.md#2-azure-cli-session).
- **Every command names its stage** with `--stage <dev|uat|prod|…>`; it never defaults. The URL comes from one source: `--env-url/--tenant` flags, else the `DATAVERSE_URL` / `ENVIRONMENT_STAGE` / `TENANT_ID` environment variables, else `<repo-root>/.env.<stage>`. The source must declare the same stage. Details in [`references/prerequisites.md`](references/prerequisites.md).
- If no source is available, ask the user for the URL and tenant. Offer to create the committed `.env.<stage>` files ([format](references/prerequisites.md#3-stage-inputs)).

## Repository layout

```
<repo-root>/
├── .env.dev / .env.uat / .env.prod      # optional — one way to describe each stage
├── .dvac/data/<stage>/plan.json           # plan files (gitignored)
└── dataverse/
    └── data/                            # SOURCE OF TRUTH — data as code
        ├── <table>.dv.data.yaml         # base: rows for every stage
        └── <stage>/<table>.dv.data.yaml # overlay: values or rows for one stage
```

One file per table, named after its logical name. An overlay row matches a base row by key and replaces the columns it lists; other overlay rows are added. An overlay may also override `deletion`, `delete_filter` and `bypass`.

## What this skill adds

A declarative model (`dataverse/data/**/*.dv.data.yaml`) and the workflow of `dvac data` (every subcommand is in [`references/plan-apply.md`](references/plan-apply.md#subcommands)). A hook validates the files an agent edits, on the platforms that run it; nothing depends on it.

## Workflow: plan → confirm → apply

The loop is the one in [Run](#run). The user confirms the stage, the environment and the exact change list, and:

- **twice** each `DOUBLE CONFIRMATION` line (`deactivate` and `delete`, on every stage)
- the bypassed business logic the plan lists (steps, workflows, flows that will not run)
- **outside dev**, by typing the environment URL and, when the plan deletes rows, their count

Never run `apply` without a plan the user has just seen, and never edit the `NEXT` line except for the typed placeholders.

## Safety model

- **Every stage, guarded.** The tool refuses to run unless the source declares the requested stage, the URL differs from every other `.env.<stage>` file, and the plan's organization id matches at apply. There is no flag to override the guard.
- **Typed confirmation outside dev.** `apply` refuses a non-dev stage unless `--confirm-url` equals the environment URL and, when the plan deletes rows, `--confirm-deletes` equals their count. Both values come from the user, never from the agent. Dev means the URL of the project's `.env.dev`: a stage named `dev` with any other URL (`--env-url`, environment variables) is confirmed the same way.
- **No GUIDs, no write-back.** Rows are identified by an Active alternate key; the model files are never written by the tool.
- **Never destructive by default.** `deletion: none` is the default. `deactivate` sets rows inactive (and reactivates rows that come back). `delete` deletes rows and is listed in the plan with its cascades; it needs a double confirmation. Both act only on rows inside `delete_filter` that are not in the files.
- **Bypass with consent.** `bypass: [sync, async, flows]` skips custom plug-ins and classic workflows (needs `prvBypassCustomBusinessLogic`) and Power Automate flows. The plan lists what will not run.

## Common issue: blocked table

A table is blocked when it doesn't exist, when no **Active** alternate key has exactly the `key` columns, or when a key index is still building or `Failed` (usually duplicate values). Create or fix the key first, then re-plan. See [`references/plan-apply.md`](references/plan-apply.md#blocked-items).

## Common issue: row outside delete_filter

A row in the file that the filter doesn't select is updated, but removing it from the file later won't deactivate or delete it. The plan warns about it. Usually the row should also set the filter column. See [`references/format.md`](references/format.md#deletion).

## Common issue: failed or unanswered batch

A failed batch writes nothing; `apply` halves it until the failing row is alone and reports that row's own error, then stops. When Dataverse gives no answer (timeout, gateway error), the batch may or may not be written: `apply` stops with `outcome unknown` — never re-apply that plan, re-run `plan`. See [`references/plan-apply.md`](references/plan-apply.md#batches).

## Anti-patterns (DO NOT DO)

| Wrong | Correct |
|---|---|
| Ad-hoc scripts or direct Web API calls that write the managed rows | Describe the rows in `dataverse/data/` and run plan → apply |
| Filling `--confirm-url` or `--confirm-deletes` yourself | Ask the user to type them and pass exactly what they typed |
| Putting GUIDs in the files, or writing server ids back | Identify rows by alternate key; reference rows with `{ref, key}` or `{ref, match}` |
| `deletion: delete` with `delete_filter: all` on a table users also write to | Filter the rows the file owns, or keep `deletion: none` |
| Bypassing business logic without listing it to the user | Show the plan's bypass section and get consent |
| Copying the base file into each stage folder | Put shared rows in the base; overlays hold only what differs |
| Editing the CLI in `node_modules/`, or running another version of it | Edit only the model files; update the version pinned in `package.json`; propose tooling changes upstream |

## Skill boundaries

- Tables, columns, alternate keys → `dvac-metadata` or `dataverse:dv-metadata`
- One-off record writes, CSV imports, sample data → `dataverse:dv-data`
- Queries and reports → `dataverse:dv-query`
- Which data to manage and how → the project's best practices
