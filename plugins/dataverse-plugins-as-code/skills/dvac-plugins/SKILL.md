---
name: dvac-plugins
description: "Use when registering or changing Dataverse plug-in packages, steps, images or Custom APIs as code, deploying a plug-in build, writing .dv.plugin.yaml files, or checking registrations for drift."
license: MIT
compatibility: Requires the dvac CLI 1.0.0 or later (npm package @tchinnin/dataverse-as-code) in the project, Node.js 22+, the Azure CLI and the PAC CLI.
user-invocable: true
model: sonnet
allowed-tools: Read, Write, Edit, Grep, WebSearch
argument-hint: "<registration change request>"
metadata:
  author: dataverse-as-code
  version: "4.0.0"
---

## Run

Every step is one command; your only job is the YAML.

**The CLI.** Every command is `npx --no-install dvac …`, run from the repo root: the version pinned in the project's `package.json` (1.0.0 or later). When it isn't found, stop and give the user the fix; never run another version, never drop `--no-install`:

- `package.json` already lists `@tchinnin/dataverse-as-code` → `npm ci`
- otherwise → add `node_modules/` to `.gitignore`, then run this from the repo root and commit `package.json` and `package-lock.json`, even when the project has no JavaScript:

  ```sh
  npm install --prefix . --save-dev --save-exact @tchinnin/dataverse-as-code@1.0.0
  ```

1. Edit `<project>/<PluginName>.dv.plugin.yaml` next to the plug-in's `.csproj` ([format](references/format.md)). When the plug-in code changed, build it with the project's build command first.
2. Run `npx --no-install dvac plugins plan <project folder>`, adding `--stage <stage>` for another environment than `.env.dev`, or `--env-url <url> [--tenant <id>]` when the user gave a URL.
3. Show the output to the user **unchanged**, then act on its `STATUS:` line:

| STATUS | Do |
|---|---|
| `changes-pending` | Ask the user to confirm the change list — twice for each `DOUBLE CONFIRMATION` line. Then run the `NEXT` line exactly as printed. |
| `no-changes` | Done. |
| `blocked` | Fix the YAML ([blocked changes](references/plan-apply.md)), back to step 2. |
| `error` | Do what `FIX` says (often: ask the user something). Don't investigate further. |

4. After `apply`: `applied` → done, remind the user to commit the `.dv.plugin.yaml` (including the `id` the tool recorded). `stale-plan` → back to step 2. `error` → show `REASON` and `FIX`, stop.

To adopt a project registered by hand, run `npx --no-install dvac plugins export --solution <s> --package <name> --out <project folder>/<PluginName>.dv.plugin.yaml` first — never write existing registrations from memory.

Not in this loop: `validate` (plan validates; where the plugin's hook runs, it also validates on save), `doctor --min-cli 1.0.0` (only to diagnose an `error`: tooling, sessions, environment, and whether the CLI suits this skill), `--json`, and any other read of Dataverse or ad-hoc script — the plan is the only read of the environment.

**Large changes.** For many steps or Custom APIs at once, delegate steps 1–2 to the `dvac-plugins-planner` agent (or, where it isn't available, to a general sub-agent, or do them here): the YAML and its corrections stay out of this conversation. It starts with nothing, so its prompt holds the path of this skill's folder, the request, the registrations to describe, the conventions to apply, and the environment flags. It returns the files it changed and the last plan output, unchanged; steps 3–4 stay here, because only you can ask the user. For a small change, delegating costs more than it saves.

## Official skill

No official Microsoft skill covers plug-in registration. Two parts of the official `dataverse` plugin are relevant, load them only when you need that know-how:

- `dataverse:dv-overview` states the rule this tool implements: the first registration goes through the Web API, later updates through `pac plugin push`.
- `dataverse:dv-connect` owns PAC CLI authentication and the privileges registration needs.

If the `dataverse` plugin is not installed, **strongly recommend the user install it** before proceeding.

## Best practices

This skill defines the registration format and the tooling, **not** how to design or build plug-ins. Project structure, base classes, step and image design, Custom API design, versioning and build are the project's best practices. The validator only enforces Dataverse platform rules (publisher prefix, stages, images, Custom API constraints) and checks that the registered classes exist.

Apply the conventions already in your context (the project's instructions, loaded skills) — don't search for them. If there are none, follow the user's request and the format rules; best-practice skills such as the `powerplatform-bestpractices` marketplace (`ppbp-*`) can be added.

## Connection

- **The tool needs the environment URL**, plus the tenant when the account spans several. It takes them from one source: `--env-url/--tenant` flags, else the `DATAVERSE_URL` / `ENVIRONMENT_STAGE` / `TENANT_ID` environment variables, else `<repo-root>/.env.<stage>` (`--stage`, default `dev`). The stage only names the environment: what decides is the solution, which must be unmanaged there. Details in [`references/prerequisites.md`](references/prerequisites.md#3-environment).
- If none is available, ask the user for the URL and tenant, and offer to create the committed `.env.<stage>` file ([format](references/prerequisites.md#3-environment)).
- **Which solution?** Read `solutions.yaml` at the repo root when it exists: it lists the project's solutions and their publisher. If it doesn't, ask the user, and offer to create it ([format](references/prerequisites.md#4-solution)). The CLI doesn't read it.
- **The Web API uses the Azure CLI token** (`az login`, with `--tenant <TENANT_ID>` when the account spans several tenants).
- **Wrong active `az` tenant ≠ new login.** When `az account show` is on another tenant or the tool reports an `az` failure, first run `az account list --all --query "[?tenantId=='<TENANT_ID>']" -o table`. If a row exists, pass `--tenant <TENANT_ID>`: the tool reuses that session. Ask the user for `az login --tenant <TENANT_ID>` only when no row exists. Details in [`references/prerequisites.md`](references/prerequisites.md#2-azure-cli-session-web-api).
- **`pac plugin push` uses the active PAC CLI profile.** The tool always passes it the environment URL explicitly.

## Repository layout

```
<repo-root>/
├── .env.<stage>                          # optional — URL and tenant of each environment
├── solutions.yaml                        # optional — the project's solutions, for agents and pipelines
├── .dvac/plugins/                           # plan files (gitignored)
└── …/<PluginName>/                       # the plug-in project, anywhere in the repo
        ├── <PluginName>.csproj
        └── <PluginName>.dv.plugin.yaml   # REGISTRATIONS AS CODE — package, steps, images, Custom APIs
```

- **`<PluginName>.dv.plugin.yaml` is the source of truth for what is registered.** Commit it with the code, including the `id` the tool records.
- **The only location rule: the `.dv.plugin.yaml` sits in the same folder as the plug-in's `.csproj`.** Where plug-in projects live is the project's choice; the tool takes any file or folder and only needs the `.csproj` folder and its build output.

## What this skill adds

A declarative model (`<PluginName>.dv.plugin.yaml` next to each plug-in project) and the workflow of `dvac plugins` (every subcommand is in [`references/plan-apply.md`](references/plan-apply.md#subcommands)). A hook validates the files an agent edits, on the platforms that run it; nothing depends on it.

## Workflow: plan → confirm → apply

The loop is the one in [Run](#run). The user confirms the target (environment, `az` account, solution) and the exact change list, and **twice** each `DOUBLE CONFIRMATION` line:

- `create package` or `create assembly` — the name is permanent
- each `delete` of a step or an image — the logic stops running
- `create customapi` — binding, function/action and allowed steps are permanent

Never run `apply` without a plan the user has just seen, and never edit the `NEXT` line.

## Model file

```yaml
version: "1.0"
publisher: {prefix: prfx, solution: prfx_crm_Core}
package:
  name: prfx_Contoso.Crm.Plugins    # publisher prefix + NuGet package id — permanent
  nupkg: bin/Release/*.nupkg
  id: 3f2a…                         # written by apply on the first upload — commit it, never edit it
steps:
  - plugin: Contoso.Crm.Plugins.OrderStatusChanged
    message: Update
    table: prfx_crm_order
    stage: post-operation
    mode: async
    filtering_attributes: [prfx_statuscode]
    images:
      - {name: PreImage, type: pre, attributes: [prfx_statuscode]}
custom_apis:
  prfx_crm_RecalculateOrder: {plugin: Contoso.Crm.Plugins.RecalculateOrderApi, display_name: Recalculate order, binding: entity, bound_table: prfx_crm_order}
```

- **A step's name is its identity.** It defaults to `<plugin>: <message> of <table>`, the format the Plugin Registration Tool uses. Renaming a step is a delete plus a create.
- **The plan deletes steps the model doesn't list.** A step of the package that isn't in the YAML is planned as `- delete`. To adopt an existing project, run `export` first (or `dvac-plugins-solution` `import` from an unpacked solution) so that every live step is in the model.
- **`id` is the only field the tool writes.** `apply` records it after the first upload, and you commit it with the model.
- **Optional attributes you leave out are not managed.** This covers `configuration`, `description` and `async_auto_delete`. The others have a managed default: `mode: sync`, `rank: 1`, `enabled: true`, an empty filter, and an image alias equal to its name.
- **Custom API descriptions are length-limited by Dataverse:** 300 characters for the Custom API and its request parameters, but only **100 for a response property**. The validator rejects longer text: shorten it rather than splitting it.
- Every key is listed in [`references/format.md`](references/format.md). Annotated samples are in [`references/samples/`](references/samples/).

## Deployment lifecycle

1. **First apply.** The tool uploads the built `.nupkg` as base64 to `pluginpackages` (or the `.dll` to `pluginassemblies`) and records the returned `id` in the YAML.
2. **Every later build.** `plan` compares the SHA-256 of the build output with the server content. When they differ, `apply` runs `pac plugin push --pluginId <id> --environment <environment URL>`.
   - The tool always passes the environment URL to `pac`, whatever environment the active pac profile points to.
   - The package version is **not** a deployment signal. Dataverse does not use it to decide an update, and a package's version cannot be changed after creation.
3. **Solution membership.** Every component lands in `publisher.solution`:
   - **On create**, the request carries the `MSCRM.SolutionUniqueName` header. This covers the package or assembly, steps, the Custom API, its parameters and its response properties.
   - **An existing component outside the solution** is planned as `~ update … solution: absent → <solution>` and added with `AddSolutionComponent`. A step registered through the Plugin Registration Tool is a typical case.
   - **A package unit** adds the package, never its assemblies: Dataverse refuses them, and the package carries them. An assembly unit adds the assembly.
   - **Step images are not solution components.** They travel with their step and are never added to the solution.

The phase order and the exact payloads are in [`references/plan-apply.md`](references/plan-apply.md).

## Safety model

- **Only where the solution is unmanaged, enforced by the tool.** Before any plan or apply, the server is asked for every target solution: unmanaged → go; managed, unknown, or a built-in one (`Default`, `Active`) → refused. The tool never creates a solution. It also refuses an environment whose URL is declared by two `.env.<stage>` files. The stages `uat` and `prod` are refused, and so is the URL of `.env.uat` or `.env.prod` under any other name: `plan` included. There is no flag to override the guard. The environments where the solution is managed (UAT, prod) receive changes through the project's ALM pipeline.
- **A managed package or assembly is refused.** Its registrations change in the environment where it is unmanaged.
- **Two sessions.** The Web API uses the developer's `az login` token, and `pac plugin push` uses the active PAC CLI profile. `doctor` shows both. Setup is in [`references/prerequisites.md`](references/prerequisites.md).
- **Limited deletes.** Only steps and step images are ever deleted, after double confirmation. Packages, assemblies, Custom APIs, request parameters and response properties are never deleted; they are reported as `? unmanaged`.

## Common issue: push rejected because a type is still in use

Dataverse rejects a package update that removes a class still used by a step or a Custom API. Remove those steps from the YAML in the same change: `apply` runs deletes before the push. See [`references/plan-apply.md`](references/plan-apply.md).

## Common issue: blocked Custom API change

Some Custom API fields are fixed at creation. A change to one of them is `! blocked`:

- on the API: binding, bound table, function/action, allowed steps, workflow flag
- on a parameter: type, optional flag, table

Revert the YAML, or create a new Custom API and migrate its callers. The list is in [`references/plan-apply.md`](references/plan-apply.md).

## Common issue: Custom API implementation step

Dataverse registers a stage-30 step (`CustomApi '<name>' implementation`) for every Custom API that has a plug-in type. The tool ignores it: never declare it in `steps:` (`validate` refuses `main-operation`), and never delete it. See [`references/plan-apply.md`](references/plan-apply.md).

## Anti-patterns (DO NOT DO)

| Anti-pattern | Correct approach |
|---|---|
| Registering steps, images or Custom APIs in the Plugin Registration Tool or the maker portal | Describe them in the `.dv.plugin.yaml` and run plan → apply |
| Running `pac plugin push` by hand, or an ad-hoc registration script | `apply` pushes, with the environment URL passed explicitly |
| Writing a model for an existing project from memory | `export` the live registrations first — otherwise the steps you leave out are planned as deletes |
| Editing or removing the `id:` in the YAML | Leave it to the tool; a wrong id is blocked, a missing one is recorded again |
| Secrets in `configuration` | Unsecure configuration only; secrets go to a vault or environment variables, never the YAML |
| Bumping the package version to force a deployment | Rebuild; the tool compares content, not versions |
| Editing the CLI in `node_modules/`, or running another version of it | Edit only the model files; update the version pinned in `package.json`; propose tooling changes upstream |

## Skill boundaries

- Documentation of the execution pipeline and the Custom APIs → `dvac-plugins-docs`
- Registrations and unpacked solutions (import for adoption or realignment, compare for differences) → `dvac-plugins-solution`
- Dataverse schema as code → `dvac-metadata`
- Project scaffolding, plug-in code, step and Custom API design, versioning and build → the project's best practices
- PAC CLI authentication, connection diagnostics → `dataverse:dv-connect`
- Solution creation, export → `dataverse:dv-solution`
- Promotion to UAT/prod → the project's ALM pipeline
