# AGENTS.md — Dataverse as Code

These are the authoring and consistency rules for this repository. Every coding agent reads this file. There is no `CLAUDE.md` and no `.github/copilot-instructions.md`, and none should be added.

## What This Repo Is

One command, `dvac` (`cli/`), that reconciles declarative YAML models with a Dataverse environment (plan → confirm → apply), and a marketplace of plugins that teach coding agents to use it. Each plugin covers one model family: skills, a short planner agent and a validation hook. All the behaviour is in the command; the plugins hold text.

This repo is a **convention-neutral implementation**. It owns the model formats, the tooling and the safety model — never design conventions. Users model Dataverse with their own best practices, or none.

**Suggested companion.** We recommend the `powerplatform-bestpractices` marketplace (`ppbp-*` skills, https://github.com/tchinnin/powerplatform-bestpractices-skills) for best practices. Suggest it to users who have none of their own — but nothing in this repo may depend on it.

**Supported agents.** The skills are platform-agnostic: open `SKILL.md` format, no variable of one agent, no need for a hook or a sub-agent. Claude Code and GitHub Copilot (CLI and VS Code) are tested. One set of files serves every agent; a platform only gets a small manifest, `.claude-plugin/plugin.json` or `.github/plugin/plugin.json`. Add another manifest (`.cursor-plugin/`, `.codex-plugin/`…) only with a test on that platform.

## Single source of truth

| Content | Only location |
|---|---|
| Skill (SKILL.md + `references/`) | `plugins/<plugin>/skills/dvac-<domain>/` |
| Samples and examples | `plugins/<plugin>/skills/dvac-<domain>/references/samples/`, `…-docs/references/examples/` |
| `dvac` command: code, JSON Schemas, tests | `cli/` |
| Migration notes | `docs/` |
| Agents | `plugins/<plugin>/agents/dvac-<domain>-planner.agent.md` |
| Hooks | `plugins/<plugin>/hooks/` (`validate.mjs` is the same file in every plugin; a test checks it) |
| Plugin manifests | `plugins/<plugin>/.claude-plugin/plugin.json`, repeated with its paths in `.github/plugin/plugin.json` (a test checks it) |
| Marketplace registry + marketplace version | `.claude-plugin/marketplace.json` |
| Naming and design conventions | The user's best practices — never this repo |
| Authoring rules | This file |

Never copy skills or manifests to another place (no per-plugin `AGENTS.md`/`CLAUDE.md`, no symlinks).

## Separation of concerns

1. **Official Microsoft skills** (`dataverse:dv-metadata`, `dataverse:dv-overview`, `dataverse:dv-connect`, `dataverse:dv-solution`) own how Dataverse works: APIs, CLI commands, procedures, error codes.
2. **`dvac-*` skills** (this repo) and `dvac` own the model format, the plan/apply workflow and the safety model.
3. **Best practices** (naming, design, reviews, project structure, ALM) belong to the user — their own, a best-practice marketplace such as `powerplatform-bestpractices`, or none.

Rules:

- **Additive only.** A `dvac-*` skill never restates what an official skill specifies. Point to it instead: *"The official skill owns <topic> — load it."*
- **Convention-neutral.** Validators, schemas, skills and agents enforce only Dataverse platform rules, tool rules (file identity, references) and safety gates (irreversible or destructive changes). Never encode a naming or design convention — no suffix rules, no required descriptions, no "prefer X" warnings. Samples may illustrate one scheme, labelled as an example.
- **Best practices at runtime.** Skills and agents apply the conventions already in their context (the project's instructions, loaded skills, or what the caller passes to an agent) and never search for them. When there are none, they may suggest a best-practice marketplace — `powerplatform-bestpractices` is the one we recommend — but must work without it.
- **Official plugin.** Every skill strongly recommends installing the official `dataverse` plugin, and loads an official skill only when it needs know-how the format doesn't give. No skill or agent spends a step checking that it is installed.

## Plugin Architecture

```
marketplace: dataverse-as-code
└── plugin: dataverse-<domain>-as-code/
    ├── .claude-plugin/plugin.json        ← manifest for Claude Code
    ├── .github/plugin/plugin.json        ← manifest for GitHub Copilot
    ├── agents/dvac-<domain>-planner.agent.md
    ├── hooks/                            ← hooks.json, validate.mjs
    └── skills/
        ├── dvac-<domain>/
        │   ├── SKILL.md
        │   └── references/               ← format.md, plan-apply.md, prerequisites.md, samples/
        ├── dvac-<domain>-docs/           ← optional documentation skill (see below)
        │   ├── SKILL.md
        │   └── references/               ← <output>.md, examples/ (generated from the model samples)
        └── dvac-<domain>-solution/       ← optional solution skill (see below)
            ├── SKILL.md
            └── references/               ← solution-mapping.md
```

One plugin = one model family = **one skill** (`dvac-<domain>`) + its optional planner agent + its hook. A plugin has no separate overview skill: the skill itself carries `## Connection` and `## Repository layout` for the files it owns. Add a second skill to a plugin only for a genuinely distinct concern of the same model; add a new plugin for a new model family (e.g. `dataverse-security-as-code` next to `dataverse-metadata-as-code`).

### Documentation skills

A plugin may add one documentation skill, `dvac-<domain>-docs`, that generates documentation (Markdown, Mermaid) from the model files. It has no agent and no hook.

- **Offline and read-only.** It never contacts an environment and never writes the model; the only file it writes is the `--out` the user gives. It owns no project path: the skill suggests one under `docs/dataverse/` (`dvac-erd.md`, `dvac-security.md`, `dvac-plugins.md`), the command never does.
- **Deterministic.** Same model, same bytes: stable sort order, no date, source paths relative to the repo root. It offers `--out <file> --check` (exit 1 when the file is stale) for CI.
- **An invalid model is refused**: the command validates it first.
- **Convention-neutral.** It shows the model as written and states only platform facts (execution order, cardinality). No design or naming judgement.
- `references/examples/` holds the output generated from the model skill's samples; a test fails when it is stale.

### Solution skills

A plugin may add one solution skill, `dvac-<domain>-solution`, that works between the model files and solutions unpacked in the repo (`pac solution unpack` XML layout). Two commands: `import` regenerates or aligns the model files from the solutions, `compare` lists what differs between them. It has no agent and no hook.

- **The unpacked solution is read only.** No subcommand writes, moves, reformats or creates a file in a solution folder given as input. A write target inside one (`--model`, `--projects-dir`, the computed path of a file) is refused with `STATUS: refused` and nothing is written; a model file found inside one is ignored. A difference is fixed in the model, or in the environment followed by a new export — never in the XML.
- **Offline.** It reads the unpacked solution and the model files, never an environment. Exporting and unpacking belong to the official `dataverse:dv-solution` skill.
- **`compare` writes nothing.** It reports, in this order: `+` only in the solution, `-` only in the model, `~` differs (`<where>.<field>: model=… solution=…`), then for information `·` values the solution holds that the model doesn't declare (the format leaves them unmanaged) and `!` what the format cannot describe or the tool cannot compare offline. Only `+`, `-` and `~` are drift. Fields are compared as `plan` compares them with the server (same normalisation, never a second set of rules). It ends with `STATUS: in-sync` or `STATUS: drift` (+ `REASON`, `FIX`, and `NEXT`: the import without `--write`).
- **`import` is diff first.** Without `--write` it writes nothing: it prints new, changed (with a diff) and unchanged files, the model entries the solution doesn't hold and the components the format cannot describe. `--write` writes only after the whole result passes the validator of the model.
- **Never reduces the model.** Entries only in the model are kept and listed, never removed — a removed step would be deleted, a removed privilege revoked by the next `apply`.
- **Keeps what the solution doesn't carry** (ids, build paths, state, optional fields the file leaves unmanaged) and never writes a GUID from the solution.
- **Minimal rewrites.** A file whose data doesn't change is not rewritten, so its comments survive.
- **No silent loss.** Every component it cannot describe is listed with its reason.
- Its tests run on a synthetic fixture in `cli/test/fixtures/<domain>/` that mirrors the samples of the model skill: importing it into the samples must report no change, `compare` must report `in-sync`, the fixture must be byte-identical after every command, and a write target inside it must be refused. Never commit an export from a real project.


### Skills

Required sections: `## Run` (first, see below), `## Official skill`, `## Best practices` (states that the skill is convention-neutral and how to pick up the project's practices), `## Connection`, `## Repository layout` (only the as-code files the tool owns), `## Workflow: plan → confirm → apply`, `## Safety model`, `## Anti-patterns (DO NOT DO)` (Wrong/Correct table), `## Skill boundaries`. A documentation skill has `## Workflow: generate → review` instead, a solution skill `## Workflow: compare → review` and `## Workflow: import → review → write → plan`; the `## Connection` of both states that they need none.

### Deterministic run

The agent's only job is the YAML; every other step is one command with a fixed output. This is what keeps runs cheap and predictable, on every agent.

- **One way to call the command: `npx --no-install dvac …`**, from the root of the repo: the version pinned in the project's `package.json`. When it is missing, the skill stops and gives the install command; it never downloads a version by itself. No `${…}` variable in SKILL.md, no path to search for.
- **Each skill says which CLI it needs**: `compatibility` in the frontmatter, the install command, and `doctor --min-cli <version>`. Tests check that the three agree and that `cli/` suits them.
- **The loop is `plan` → show → confirm → `NEXT`.** `plan` validates and checks the guard, so `validate` and `doctor` are not steps of the loop (`doctor` diagnoses an `error`). The plan is the agent's only read of the environment: no ad-hoc queries or scripts.
- **Fixed footer.** `plan`, `apply`, `import` and `compare` end with `STATUS:` (`changes-pending`, `no-changes`, `blocked`, `error`, `applied`, `stale-plan`, `refused`, `written`, `in-sync`, `drift`) and, as relevant, `REASON:`, `FIX:`, `PLAN FILE:`, `DOUBLE CONFIRMATION:` and `NEXT (only after the user confirms): <exact command>`. The command computes the double-confirmation list; the agent copies the output unchanged and never rebuilds a command.
- **Exit codes.** `plan` exits 0 once computed (VS Code shows any non-zero code as a failure); `--detailed-exitcode` gives CI 2 = pending, 1 = blocked.
- **Writing rule.** No instruction may ask an agent to search, guess or reformat. When a step needs judgement, the command should print the answer instead (a `FIX:` line, an `adopt`/`export` command).

Implementation pitfalls use the two-level pattern: a short `## Common issue: <topic>` section in SKILL.md (2–3 sentences) pointing to the full treatment in `references/<topic>.md`.

### Agents

- File `agents/dvac-<domain>-planner.agent.md`. The `.agent.md` suffix is what GitHub Copilot CLI expects; Claude Code takes the name from frontmatter.
- Frontmatter: `name` (= file name without `.agent.md`), `description` (what it does plus when to use it), `tools`, `model: sonnet`.
- The planner agent is **optional** and **short**. The skill says *when* to delegate (a large change) and *what to pass* (its folder, the request, the conventions, the environment flags); the agent fixes the role, the limits and the format of the answer, and reads the rules in the skill instead of repeating them. It writes the YAML, runs `plan`, and returns the files it changed and the plan output unchanged.
- An agent never applies and never fills in what the user must type (`--confirm-url`, `--confirm-deletes`): only the main conversation can ask the user. When something is missing, it returns a question.

### The `dvac` command

- TypeScript in `cli/`, Node.js ≥ 22, no runtime dependency: one bundled file, `dist/dvac.mjs`. Every domain shares `src/core/` — never copy code between domains.
- Authenticate with the Azure CLI token (`az login`).
- With a tenant, reuse an existing `az` session before asking for a new login: the active account when it is in the tenant, else an account of `az account list` in that tenant (`get-access-token --subscription <id>`), else `--tenant`. Only then fail with `az login --tenant <id>`.
- Take the environment (URL, stage, tenant) from **one** source, first match wins: `--env-url/--stage/--tenant` flags, then the `DATAVERSE_URL` / `ENVIRONMENT_STAGE` / `TENANT_ID` environment variables, then `<repo-root>/.env.<stage>`. URL and stage never mix sources; `--tenant` may override any source; a URL that another `.env.<stage>` file declares is refused. These files are one option, never a requirement.
- **Customizations change only where their solution is unmanaged** (metadata, security, plugins). The server decides: unmanaged → go; managed, unknown or built into every environment (`Default`, `Active`) → refused. The command never creates a solution. The stage only names the environment (default: `dev`).
- **Data targets a named stage**: rows are not solution-aware, so the command runs against dev, UAT or prod. `--stage` is always required and never defaults; the source must declare that stage; the organization id is pinned in the plan and checked at apply. Outside `dev`, `apply` refuses unless the user — never the agent — typed the environment URL (`--confirm-url`) and, when the plan deletes rows, their count (`--confirm-deletes`).
- There is never a flag to override a guard.
- **What a model manages is managed end to end**: created, changed and deleted, so that a pipeline can trust it. **What it doesn't manage is never touched, and always shown as a warning** by `plan` and `compare`, never dropped in silence.
- Never destructive by default. Any delete a command can perform must be listed in the skill's safety model and require double confirmation.
- Commands never write GUIDs into model files unless the format has no other identity. Data rows are identified by alternate key and the model is never written.
- `solutions.yaml` and `ENVIRONMENT_ID` are for agents and pipelines: skills mention them, the command never reads them.

### Hooks

- `dvac agent-plugin install` (`cli/src/agent-plugin.ts`) installs the plugins by calling the agent's own command line (`claude plugin …`, `copilot plugin …`); dvac writes no agent settings itself. A new plugin or agent is added to its lists.
- `hooks/hooks.json` in Claude Code format calls `hooks/validate.mjs`, which runs `dvac hook validate` with the version the project pins.
- A hook exits immediately (code 0) for files it doesn't own. Without the command it warns and never blocks.
- Hook formats differ between agents, so a skill never *depends* on its hook: `plan` validates the model before anything else.

### Compatibility

The model file names (`*.dv.<domain>.yaml`), project paths (`dataverse/metadata/`, `dataverse/data/[<stage>/]`, `dataverse/security/roles/`, a `<Name>.dv.plugin.yaml` in the same folder as its `.csproj`), plan directories (`.dv-<domain>/`), the environment inputs (flags, variables, `.env.<stage>` keys) the plan file format, the solution tool subcommands (`import`, `compare`), and the `plan` exit codes and status footer are a public contract with the projects that use them. Changing one is a MAJOR version bump of the package and of the plugins it concerns, with a migration note in `docs/`.

## Skill Authoring Standards

- **Language:** English everywhere.
- **Naming:** skills `dvac-<domain>` (documentation skills `dvac-<domain>-docs`, solution skills `dvac-<domain>-solution`), agents `dvac-<domain>-planner`, plugins `dataverse-<domain>-as-code`. Lowercase, hyphens only; directory name = `name`.
- **Frontmatter:**

```yaml
---
name: dvac-<domain>
description: "Use when <trigger>. <What it does, if the trigger doesn't say it.>"
license: MIT
compatibility: Requires the dvac CLI <version> or later (npm package @tchinnin/dataverse-as-code) in the project, Node.js 22+, the Azure CLI.
user-invocable: true
allowed-tools: Read, Write, Edit, Grep, WebSearch
argument-hint: "<change request>"
metadata:
  author: dataverse-as-code
  version: "1.0.0"
---
```

A skill sets no `model`: it runs in the user's conversation, with the model they chose. The planner agents may set one, since their task is bounded.

`allowed-tools` never lists `Bash`: where an agent reads this field as a pre-approval, it would let every shell command run without a prompt, `apply` included. Users allow the read-only commands themselves (see the README).

- **Token budgets:** description under 250 characters, trigger first (agents too); SKILL.md body ≤5,000 tokens; `references/` unlimited.
- **Code examples** are complete and runnable (YAML models validate against the schemas; samples pass `validate`).

## Version Management

- **One version for everything**: `cli/package.json`, every `plugin.json`, every skill's `metadata.version` and the marketplace's `metadata.version` hold the same SemVer number. Raise them together in the change that prepares a release; a test fails when one differs.
- A skill that needs a newer command raises the version it asks for and the install command it gives. `doctor --min-cli` checks it.
- **Release** — the maintainer pushes the tag `v<version>`; the `Release` workflow does the rest (see `cli/README.md`). An agent never creates a tag and never publishes.
- **Marketplace** — bump `metadata.version` in `marketplace.json` when a plugin is added, removed or renamed, or the repo structure changes.

SemVer: **MAJOR** — breaking model format, path or CLI change, skill/agent removal or rename. **MINOR** — new model attribute, subcommand, skill or plugin. **PATCH** — fixes, clarifications, reference additions.

## Verification before committing

```sh
cd cli && npm ci
npm run lint && npm run typecheck && npm test
npm run build && npm run test:package   # installs the package in an empty repo, with the command of the skills
npm run scenarios                       # every command against a fake Dataverse, compared with its record
```

`npm test` also checks the plugins: descriptions, versions, commands and links in the documents, manifests, samples and generated examples. When a scenario differs on purpose, read the difference, then record it with `npm run scenarios -- --update`.

For a change to a manifest: `claude plugin validate plugins/<plugin>`.

## Commit Conventions

Use prefixes: `feat:`, `fix:`, `refactor:`, `add:`, or `docs:` (no scopes).
