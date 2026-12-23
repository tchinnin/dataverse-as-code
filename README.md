# dataverse-as-code

Dataverse **as code**: declarative YAML models, committed with the project, reconciled with your environments through a Terraform-style **plan → confirm → apply** loop. One command, `dvac`, and plugins that teach your coding agent to use it.

## What this is

- **`dvac`**, a Node.js command: `validate`, `plan`, `apply`, `doctor`, documentation, import from unpacked solutions. Each run ends with a fixed `STATUS` / `NEXT` footer. It works the same for you, a pipeline or an agent.
- **Four plugins** for coding agents. Your agent only writes the YAML: planning and applying are commands it runs as printed, after your confirmation. The skills follow the open `SKILL.md` format and need neither hooks nor sub-agents. Claude Code and GitHub Copilot are tested; other agents should work, without guarantee.

Customizations (metadata, plug-ins, security roles) only change where their solution is **unmanaged**: `dvac` asks the server and refuses a managed or unknown solution. They never go to UAT or production with `dvac`: the stages `uat` and `prod`, and the URLs of `.env.uat` and `.env.prod`, are refused. A component that a managed solution installed is never changed either: the change is blocked, or refused for a plug-in package. The other environments receive them through the managed solution and your ALM pipeline. Data is not part of a solution, so the data commands target a named stage — dev, UAT or prod — and, outside dev, apply only after the user has typed the environment URL.

## Your conventions, not ours

dataverse-as-code is an implementation, not a set of best practices. The validators only enforce Dataverse platform rules (publisher prefix, types, references, API constraints). How you name tables and columns, design steps or structure plug-in projects is up to you: write the model following your own best practices, or none.

## Recommended companion

We suggest pairing these plugins with [`powerplatform-bestpractices`](https://github.com/tchinnin/powerplatform-bestpractices-skills) (`ppbp-*` skills), which provides opinionated conventions for Dataverse schema and plug-ins. It is optional: nothing here depends on it.

## Plugins

| Plugin | Skill / agent | Model |
|---|---|---|
| `dataverse-metadata-as-code` | `dvac-metadata` / `dvac-metadata-planner`, `dvac-metadata-docs`, `dvac-metadata-solution` | `dataverse/metadata/**/*.dv.metadata.yaml` — tables, columns (on standard tables too), global and local Choices, status reasons, lookups (polymorphic too), many-to-many relationships, alternate keys. Deletes only on opt-in (`deletion: solution`), within the solution. `dvac-metadata-docs` generates a Mermaid ERD of the model; `dvac-metadata-solution` imports the model from an unpacked solution or compares the two. |
| `dataverse-plugins-as-code` | `dvac-plugins` / `dvac-plugins-planner`, `dvac-plugins-docs`, `dvac-plugins-solution` | `<PluginName>.dv.plugin.yaml`, in the same folder as the plug-in's `.csproj` — plug-in package or assembly, steps, images, Custom APIs. First upload via the Web API, then `pac plugin push`. `dvac-plugins-docs` documents the execution pipeline and the Custom APIs with Mermaid diagrams; `dvac-plugins-solution` imports the files from an unpacked solution or compares the two. |
| `dataverse-data-as-code` | `dvac-data` / `dvac-data-planner` | `dataverse/data/<table>.dv.data.yaml` + `dataverse/data/<stage>/` overlays — configuration and reference rows, identified by alternate key, for dev, UAT or prod. Deactivates or deletes only on opt-in, within a `delete_filter`. |
| `dataverse-security-as-code` | `dvac-security` / `dvac-security-planner`, `dvac-security-docs`, `dvac-security-solution` | `dataverse/security/roles/*.dv.security.yaml` — security roles of the root business unit, each with its complete privilege set (table privileges per access level, miscellaneous privileges). Grants, changes levels and revokes (double confirmation); never deletes a role. `dvac-security-docs` documents the roles functionally: a tables × roles access matrix and a Mermaid diagram per role. `dvac-security-solution` imports the roles from an unpacked solution or compares the two. |

## Example

A short walk through metadata and plug-ins: describe the change in YAML, review the plan, apply it. You normally just ask your agent (*"add an Order table linked to Customer"*); with the skill loaded it writes the YAML, runs `plan`, shows you the result and runs the printed `apply` command only after you confirm. The commands below are what it runs. Names follow one example scheme — use your own.

### 1. Describe the metadata

`dataverse/metadata/_meta.dv.metadata.yaml` — the publisher and the solution:

```yaml
version: "1.0"
publisher:
  prefix: prfx
  solution: prfx_crm_Core
locale: en
```

`dataverse/metadata/choices.dv.metadata.yaml` — global Choices:

```yaml
choices:
  prfx_crm_choice_OrderStatus:
    label: Order Status
    options:
      - {value: 100000000, label: Draft,     color: "#9EA6B3"}
      - {value: 100000001, label: Confirmed, color: "#1B8ED4"}
      - {value: 100000002, label: Shipped,   color: "#37B400"}
```

`dataverse/metadata/tables/prfx_crm_Order.dv.metadata.yaml` — a table, its columns and a lookup to an existing `prfx_crm_Customer` table:

```yaml
key: prfx_crm_Order
label: Order
label_plural: Orders
ownership: user
table_type: standard

columns:
  prfx_OrderNumber:
    label: Order Number
    type: autonumber
    primary: true
    format: "ORD-{SEQNUM:6}"

  prfx_CustomerId:
    label: Customer
    type: lookup
    target: prfx_crm_Customer
    cascade: restrict
    required: true

  prfx_StatusCode:
    label: Status
    type: choice
    choice: prfx_crm_choice_OrderStatus
    default: 100000000

  prfx_Amount:
    label: Amount
    type: decimal
    min: 0
    max: 1000000000
    precision: 2
```

### 2. Describe the plug-ins

`dataverse/plugins/Contoso.Crm.Plugins/Contoso.Crm.Plugins.dv.plugin.yaml` — next to the `.csproj` (the only location rule; the folder is an example):

```yaml
version: "1.0"
publisher:
  prefix: prfx
  solution: prfx_crm_Core
package:
  name: prfx_Contoso.Crm.Plugins
  nupkg: bin/Release/*.nupkg
  id: null                           # written by apply after the first upload

steps:
  - plugin: Contoso.Crm.Plugins.OrderPreCreate
    message: Create
    table: prfx_crm_order
    stage: pre-operation

  - plugin: Contoso.Crm.Plugins.OrderStatusChanged
    message: Update
    table: prfx_crm_order
    stage: post-operation
    mode: async
    filtering_attributes: [prfx_statuscode]
    images:
      - name: PreImage
        type: pre
        attributes: [prfx_statuscode, prfx_customerid]
```

### 3. Plan

The metadata plan is a read-only diff against the environment, saved to `.dvac/metadata/plan.json`:

```
$ npx --no-install dvac metadata plan dataverse/metadata
Dataverse metadata plan
  env      : https://contoso-dev.crm4.dynamics.com (dev, /repo/.env.dev)
  solution : prfx_crm_Core (unmanaged)
  az user  : dev@contoso.com (tenant 0000…)

  + create  choice  prfx_crm_choice_OrderStatus  3 options
  + create  table   prfx_crm_Order  primary prfx_OrderNumber: autonumber
  + create  column  prfx_crm_Order.prfx_StatusCode  choice
  + create  column  prfx_crm_Order.prfx_Amount  decimal
  + create  lookup  prfx_crm_Order.prfx_CustomerId  → prfx_crm_Customer (cascade restrict)

Summary: 5 to create, 0 to update, 0 to delete, 0 blocked, 0 unmanaged.

STATUS: changes-pending
PLAN FILE: /repo/.dvac/metadata/plan.json
DOUBLE CONFIRMATION: none
NEXT (only after the user confirms): npx --no-install dvac metadata apply /repo/dataverse/metadata --plan-file /repo/.dvac/metadata/plan.json
```

Every `plan` ends with this footer. The agent shows the output to you as is, asks for your confirmation (twice for each `DOUBLE CONFIRMATION` line) and then runs the `NEXT` line — no interpretation, no rebuilt command.

The plug-in plan compares the build output and the registrations, saved to `.dvac/plugins/plan.json`:

```
$ npx --no-install dvac plugins plan dataverse/plugins/Contoso.Crm.Plugins
Dataverse plug-in plan
  env      : https://contoso-dev.crm4.dynamics.com (dev, /repo/.env.dev)
  az user  : dev@contoso.com (tenant 0000…)
  package  : prfx_Contoso.Crm.Plugins → prfx_crm_Core (unmanaged)  dataverse/plugins/Contoso.Crm.Plugins/Contoso.Crm.Plugins.dv.plugin.yaml
             dataverse/plugins/Contoso.Crm.Plugins/bin/Release/Contoso.Crm.Plugins.1.0.0.nupkg  sha256 1f0c9a7e5b21

  + create  package    prfx_Contoso.Crm.Plugins  Contoso.Crm.Plugins.1.0.0.nupkg version 1.0.0
  + create  step       Contoso.Crm.Plugins.OrderPreCreate: Create of prfx_crm_order  Create prfx_crm_order pre-operation sync
  + create  step       Contoso.Crm.Plugins.OrderStatusChanged: Update of prfx_crm_order  Update prfx_crm_order post-operation async
  + create  image      Contoso.Crm.Plugins.OrderStatusChanged: Update of prfx_crm_order / PreImage  pre (prfx_statuscode, prfx_customerid)

Summary: 4 to create, 0 to update, 0 to push, 0 to delete, 0 blocked, 0 unmanaged.

STATUS: changes-pending
PLAN FILE: /repo/.dvac/plugins/plan.json
DOUBLE CONFIRMATION:
  - create package prfx_Contoso.Crm.Plugins
NEXT (only after the user confirms): npx --no-install dvac plugins apply /repo/dataverse/plugins/Contoso.Crm.Plugins --plan-file /repo/.dvac/plugins/plan.json
```

A plan can also show `~ update` (changed in place), `↑ push` (new package content), `- delete` (a step or image removed from the model, or a table, column… with `deletion: solution` — asks for a second confirmation), `!` blocked changes that Dataverse cannot make in place, and `?` unmanaged components: a warning, never touched. See each skill's `references/plan-apply.md`.

### 4. Apply

Once you have confirmed the plan, `apply` runs exactly that plan — it aborts if the model or the server changed since — then plans again and expects no difference:

```
$ npx --no-install dvac metadata apply dataverse/metadata --plan-file .dvac/metadata/plan.json
Applying 5 change(s) to https://contoso-dev.crm4.dynamics.com (prfx_crm_Core)
  ✓ create choice  prfx_crm_choice_OrderStatus
  ✓ create table   prfx_crm_Order
  ✓ create column  prfx_crm_Order.prfx_StatusCode
  ✓ create column  prfx_crm_Order.prfx_Amount
  ✓ create lookup  prfx_crm_Order.prfx_CustomerId
  ✓ publish

5/5 change(s) applied.
Post-apply plan is empty — the environment matches the model.

STATUS: applied
```

```
$ npx --no-install dvac plugins apply dataverse/plugins/Contoso.Crm.Plugins --plan-file .dvac/plugins/plan.json
Applying 4 change(s) to https://contoso-dev.crm4.dynamics.com
  ✓ create package    prfx_Contoso.Crm.Plugins
  ✓ create step       Contoso.Crm.Plugins.OrderPreCreate: Create of prfx_crm_order
  ✓ create step       Contoso.Crm.Plugins.OrderStatusChanged: Update of prfx_crm_order
  ✓ create image      Contoso.Crm.Plugins.OrderStatusChanged: Update of prfx_crm_order / PreImage

4/4 change(s) applied.
Post-apply plan is empty — the environment matches the model.

STATUS: applied
```

After the first upload, `apply` writes the package `id` into the YAML; commit it with the model. Every component lands in `prfx_crm_Core`, ready to export with your ALM pipeline.

## Installation

Two things to install: the `dvac` command in the project, and the plugins in your agent. `dvac` needs Node.js 22 or later, and the Azure CLI (`az login`) for the commands that reach an environment. Plug-ins also need the PAC CLI.

### The command

The project pins one version in a `package.json` at its root, **even when it has no JavaScript**: you, your agent and your pipelines then run the same one. Commit `package.json` and `package-lock.json`, and add `node_modules/` to `.gitignore`. Then, everywhere: `npm ci`, and `npx --no-install dvac …` from the root of the repo. `--no-install` makes sure that npm never downloads another version.

There are two ways to get it. They give the same program.

**1. The npm package**, from npmjs.org — no account, no token. Recommended:

```sh
npm install --prefix . --save-dev --save-exact @tchinnin/dataverse-as-code@1.0.0
npx --no-install dvac --version
```

It creates `package.json` when there is none. `package-lock.json` records the hash of the package, which `npm ci` checks. Each version is published by the release workflow of this repository, with a provenance statement: `npm audit signatures` verifies it. The same `.tgz` is attached to the GitHub release.

**2. A single file**, `dvac.mjs`, run with Node.js — for a pipeline or a machine without npm. The skills don't use it, and the `NEXT` lines it prints assume the npm package:

```sh
curl -fsSLO https://github.com/tchinnin/dataverse-as-code/releases/download/v1.0.0/dvac.mjs
curl -fsSLO https://github.com/tchinnin/dataverse-as-code/releases/download/v1.0.0/SHA256SUMS
sha256sum --check --ignore-missing SHA256SUMS
node dvac.mjs metadata validate dataverse/metadata
```

### In a pipeline

GitHub Actions (the versions come from `package-lock.json`):

```yaml
steps:
  - uses: actions/checkout@v7
  - uses: actions/setup-node@v7
    with:
      node-version: 22
  - run: npm ci
  - run: npx --no-install dvac metadata validate dataverse/metadata
  - run: npx --no-install dvac metadata doc dataverse/metadata --out docs/dataverse/dvac-erd.md --check
```

Azure Pipelines:

```yaml
steps:
  - task: UseNode@1
    inputs:
      version: 22.x
  - script: npm ci
  - script: npx --no-install dvac metadata validate dataverse/metadata
```

With the single file, in either: the four commands above in place of `npm ci`, then `node dvac.mjs …`.

A pipeline that compares the model with an environment also needs an `az` session (`azure/login`, or the `AzureCLI@2` task) whose identity is an application user of that environment. `plan --detailed-exitcode` then exits 0 without changes, 2 with pending changes, 1 when something is blocked.

### The plugins

Once the command is in the project, it installs the four plugins with your agent's own command line:

```sh
npx --no-install dvac agent-plugin install
```

| Option | Effect |
|---|---|
| `--scope project` (default) | For everyone who works in this repository. Commit the settings file the agent changes (`.claude/settings.json`); each collaborator runs the command once in their clone. |
| `--scope user` | For you, in every project. |
| `--scope local` | For you, in this repository only. |
| `--agent claude` or `copilot` | One agent. By default, each one found on `PATH`. |
| `--plugin metadata`, `plugins`, `data` or `security` | One plugin. By default, the four. |
| `--print` | Shows the commands without running them. |

It never runs by itself, and `npm install` doesn't trigger it. GitHub Copilot CLI installs plugins for the user only: use `--scope user` with it.

By hand, the same thing. Claude Code:

```sh
/plugin marketplace add tchinnin/dataverse-as-code
/plugin install dataverse-metadata-as-code@dataverse-as-code
/plugin install dataverse-plugins-as-code@dataverse-as-code
/plugin install dataverse-data-as-code@dataverse-as-code
/plugin install dataverse-security-as-code@dataverse-as-code
```

GitHub Copilot CLI:

```sh
copilot plugin marketplace add tchinnin/dataverse-as-code
copilot plugin install dataverse-metadata-as-code@dataverse-as-code
copilot plugin install dataverse-plugins-as-code@dataverse-as-code
copilot plugin install dataverse-data-as-code@dataverse-as-code
copilot plugin install dataverse-security-as-code@dataverse-as-code
```

Another agent that reads `SKILL.md` files: point it at `plugins/<plugin>/skills/`.

Also install the official Microsoft `dataverse` plugin — the foundation these skills build on.

Coming from the Python tools? See the [migration note](docs/migration-1.0.md).

## Environments and solutions

`dvac` takes the environment from one source, first match wins:

1. flags: `--env-url <url> [--stage <stage>] [--tenant <id>]`
2. environment variables: `DATAVERSE_URL`, `ENVIRONMENT_STAGE`, `TENANT_ID`
3. `<repo-root>/.env.<stage>`, chosen with `--stage` (default `dev`, except for data, where the stage is always asked for)

```dotenv
# .env.dev — committed, no secrets
ENVIRONMENT_STAGE=dev
DATAVERSE_URL=https://contoso-dev.crm4.dynamics.com
TENANT_ID=<tenant-guid>
ENVIRONMENT_ID=<environment-guid>   # optional, not read by dvac
```

The solution named by the model must exist, unmanaged, in that environment: create it first. An optional `solutions.yaml` at the root lists the solutions of the project, for agents and pipelines; `dvac` doesn't read it:

```yaml
publisher:
  name: contoso
  prefix: prfx
solutions:
  - name: prfx_crm_Core
  - name: prfx_crm_Sales
    dependsOn: [prfx_crm_Core]
```

Details are in each skill's `references/prerequisites.md`.

## Fewer permission prompts

The skills pre-approve no shell command, and a plugin can't ship permission rules, so allow the read-only commands yourself — `plan`, `validate`, `doctor` — and keep the prompt on `apply`: it is one more barrier before a write.

- **Claude Code** (`.claude/settings.json` or `~/.claude/settings.json`):

  ```json
  {"permissions": {"allow": [
    "Bash(npx --no-install dvac metadata plan *)", "Bash(npx --no-install dvac metadata validate *)", "Bash(npx --no-install dvac metadata doctor *)",
    "Bash(npx --no-install dvac security plan *)", "Bash(npx --no-install dvac security validate *)", "Bash(npx --no-install dvac security doctor *)",
    "Bash(npx --no-install dvac plugins plan *)", "Bash(npx --no-install dvac plugins validate *)", "Bash(npx --no-install dvac plugins doctor *)",
    "Bash(npx --no-install dvac data plan *)", "Bash(npx --no-install dvac data validate *)", "Bash(npx --no-install dvac data doctor *)"
  ]}}
  ```
- **GitHub Copilot CLI:** approve `plan` once with "always allow" when prompted.
- **VS Code** (`settings.json`):

  ```json
  {"chat.tools.terminal.autoApprove": {"/^npx --no-install dvac \\w+ (plan|validate|doctor)\\b/": true}}
  ```

## Repository map

```
.
├── AGENTS.md                      # Authoring and consistency rules (read by every agent)
├── .claude-plugin/
│   └── marketplace.json           # Marketplace registry (Claude Code + Copilot)
├── cli/                           # The dvac command: sources, JSON Schemas, tests
├── docs/                          # Migration notes
└── plugins/
    └── dataverse-<domain>-as-code/
        ├── .claude-plugin/plugin.json   # manifest for Claude Code
        ├── .github/plugin/plugin.json   # manifest for GitHub Copilot
        ├── agents/dvac-<domain>-planner.agent.md
        ├── hooks/                       # hooks.json, validate.mjs — optional validation on save
        └── skills/                      # the same files for every agent
            ├── dvac-<domain>/SKILL.md (+ references/)
            ├── dvac-<domain>-docs/SKILL.md (+ references/)     # optional, offline documentation
            └── dvac-<domain>-solution/SKILL.md (+ references/) # optional, import/compare with an unpacked solution
```

Authoring standards, naming, versioning and commit conventions are in [AGENTS.md](./AGENTS.md).
