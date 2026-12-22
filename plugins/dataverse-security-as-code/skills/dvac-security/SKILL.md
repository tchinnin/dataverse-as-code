---
name: dvac-security
description: "Use when creating or changing Dataverse security roles or their privileges as code, writing .dv.security.yaml files, or previewing (plan), applying or checking role changes."
license: MIT
compatibility: Requires the dvac CLI 1.0.0 or later (npm package @tchinnin/dataverse-as-code) in the project, Node.js 22+, the Azure CLI.
user-invocable: true
model: sonnet
allowed-tools: Read, Write, Edit, Grep, WebSearch
argument-hint: "<security role change request>"
metadata:
  author: dataverse-as-code
  version: "2.0.0"
---

## Run

Every step is one command; your only job is the YAML.

**The CLI.** Every command is `npx --no-install dvac …`, run from the repo root: the version pinned in the project's `package.json` (1.0.0 or later). When it isn't found, stop and give the user the fix; never run another version, never drop `--no-install`:

- `package.json` already lists `@tchinnin/dataverse-as-code` → `npm ci`
- otherwise → add `node_modules/` to `.gitignore`, then run this from the repo root and commit `package.json` and `package-lock.json`, even when the project has no JavaScript:

  ```sh
  npm install --prefix . --save-dev --save-exact @tchinnin/dataverse-as-code@1.0.0
  ```

1. Edit the role files under `dataverse/security/roles/` ([format](references/format.md)). To bring an existing role into the model, run `npx --no-install dvac security export dataverse/security "<role name>"` first — it writes the role's complete privilege set. Never write an existing role from memory.
2. Run `npx --no-install dvac security plan dataverse/security`, adding `--stage <stage>` for another environment than `.env.dev`, or `--env-url <url> [--tenant <id>]` when the user gave a URL.
3. Show the output to the user **unchanged**, then act on its `STATUS:` line:

| STATUS | Do |
|---|---|
| `changes-pending` | Ask the user to confirm the change list — twice for each `DOUBLE CONFIRMATION` line (revokes). Then run the `NEXT` line exactly as printed. |
| `no-changes` | Done. |
| `blocked` | Fix the YAML ([blocked changes](references/plan-apply.md#blocked-changes)), back to step 2. |
| `error` | Do what `FIX` says (often: ask the user something). Don't investigate further. |

4. After `apply`: `applied` → done, remind the user to commit `dataverse/security/`. `stale-plan` → back to step 2. `error` → show `REASON` and `FIX`, stop.

Not in this loop: `validate` (plan validates; where the plugin's hook runs, it also validates on save), `doctor --min-cli 1.0.0` (only to diagnose an `error`: tooling, sessions, environment, and whether the CLI suits this skill), `--json`, and any other read of Dataverse or ad-hoc script — the plan is the only read of the environment.

**Large changes.** For many roles at once, delegate steps 1–2 to the `dvac-security-planner` agent (or, where it isn't available, to a general sub-agent, or do them here): the YAML and its corrections stay out of this conversation. It starts with nothing, so its prompt holds the path of this skill's folder, the request, the roles and their access, the conventions to apply, and the environment flags. It returns the files it changed and the last plan output, unchanged; steps 3–4 stay here, because only you can ask the user. For a small change, delegating costs more than it saves.

## Official skill

`dataverse:dv-security` owns how Dataverse security works (roles, privileges, access levels, business units, teams, role assignment), and `dataverse:dv-solution` owns solutions. Load it only when you need Dataverse know-how the format doesn't give (procedures, error codes). If the `dataverse` plugin is not installed, **strongly recommend the user install it** before proceeding. This skill adds a declarative model and the tooling that reconciles it. It does not restate the official procedures.

## Best practices

This skill defines the model format and the tooling, **not** how to design security. Role names, the split between roles, access levels and least-privilege reviews are the project's best practices. The validator only enforces platform rules (valid levels, existing tables and privileges, levels each privilege accepts) and tool rules (one file per role, unique names).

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
├── .env.<stage>                           # optional — URL and tenant of each environment
├── solutions.yaml                         # optional — the project's solutions, for agents and pipelines
├── .dvac/security/                          # plan files (gitignored)
└── dataverse/
    └── security/                          # SOURCE OF TRUTH — security roles as code
        ├── _meta.dv.security.yaml         # format version, solution
        └── roles/<file>.dv.security.yaml  # one role per file; file name is free
```

## What this skill adds

A declarative model (`dataverse/security/roles/*.dv.security.yaml`) and the workflow of `dvac security` (every subcommand is in [`references/plan-apply.md`](references/plan-apply.md#subcommands)). A hook validates the files an agent edits, on the platforms that run it; nothing depends on it.

## Workflow: plan → confirm → apply

The loop is the one in [Run](#run). The user confirms the target (environment and solution) and the exact change list, and **twice** each `DOUBLE CONFIRMATION` line: every `- revoke`, because users holding the role lose that access.

Never run `apply` without a plan the user has just seen, and never edit the `NEXT` line.

## Model files

```yaml
# dataverse/security/roles/order-clerk.dv.security.yaml
name: Order Clerk                 # identity: role name in the root business unit
description: Creates and follows up orders   # optional — left out = not managed
member_inheritance: direct_and_team          # optional — team_only | direct_and_team
tables:                           # key = table logical name
  prfx_crm_order: {create: user, read: business_unit, write: user, append: user, append_to: user}
  account:        {read: organization}
privileges:                       # other privileges, by name
  prvExportToExcel: organization
```

- Levels: `none`, `user`, `business_unit`, `parent_child`, `organization`. Verbs: `create`, `read`, `write`, `delete`, `append`, `append_to`, `assign`, `share`.
- **A role file is the role's complete privilege set.** A verb or privilege left out means no access: if the role holds it in the environment, the plan revokes it.
- Every attribute is in [`references/format.md`](references/format.md); annotated samples in [`references/samples/`](references/samples/).

## Safety model

- **Only where the solution is unmanaged, enforced by the tool.** The server is asked for the model's solution: unmanaged → go; managed, unknown, or a built-in one (`Default`, `Active`) → refused. The tool never creates a solution. It also refuses an environment whose URL is declared by two `.env.<stage>` files. The stages `uat` and `prod` are refused, and so is the URL of `.env.uat` or `.env.prod` under any other name: `plan` included. There is no flag to override the guard. Roles reach UAT and prod only inside the managed solution.
- **Revokes need double confirmation.** `- revoke` is the only reducing change the tool can make. The plan lists each one under `double_confirmation`.
- **Never deletes a role.** Roles of the solution that the model doesn't describe are `? unmanaged`, reported only. Managed or non-customizable roles are `! blocked`: the tool only manages roles that are unmanaged in the environment.

## Common issue: blocked privileges

An unknown table or privilege, a verb the table doesn't have, or a level the privilege doesn't accept (organization-owned tables accept only `organization`) is blocked. Fix the YAML and re-plan. The full list is in [`references/plan-apply.md`](references/plan-apply.md#blocked-changes).

## Common issue: changes made in the maker portal

A privilege changed in the role editor shows up as `+ grant`, `~ depth` or `- revoke` — the model would revert it. Bring the change into the YAML **before** applying, or the next apply undoes it.

## Common issue: users can't open the app

A role holding only the project's table privileges is often not enough to open a model-driven app: Dataverse also needs privileges on system tables. List them explicitly in the role file — the official skill `dataverse:dv-security` owns which ones. See [`references/format.md`](references/format.md#a-complete-privilege-set).

## Anti-patterns (DO NOT DO)

| Anti-pattern | Correct approach |
|---|---|
| Editing roles in the maker portal, or with ad-hoc scripts | Describe the role in `dataverse/security/roles/` and run plan → apply |
| Running `apply` without showing the plan, or reusing an old plan | Plan, show it, get confirmation (twice for revokes), then apply that plan file |
| Listing only the privileges to add to an existing role, or writing it from memory | Run `export` first: it writes the complete set, so the plan starts empty |
| Pointing the tool at UAT/prod | Their solution is managed, so the tool refuses; promote through the ALM pipeline |
| Deleting roles reported as unmanaged | Add them to the model, or remove them manually after a deliberate decision |
| Editing the CLI in `node_modules/`, or running another version of it | Edit only the model files; update the version pinned in `package.json`; propose tooling changes upstream |

## Skill boundaries

- Functional documentation of the roles (access matrix, diagram per role) → `dvac-security-docs`
- Roles and unpacked solutions (import for adoption or realignment, compare for differences) → `dvac-security-solution`
- Tables, columns, Choices as code → `dvac-metadata`
- Assigning roles to users or teams, business units, column security profiles → `dataverse:dv-security` (outside this model)
- Solution creation, export, pull-to-repo → `dataverse:dv-solution`
- Role design and least-privilege reviews → the project's best practices
- Promotion to UAT/prod → the project's ALM pipeline
