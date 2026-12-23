---
name: dvac-metadata-solution
description: "Use when adopting the tables of an existing Dataverse solution as code, or comparing an unpacked solution with the .dv.metadata.yaml model. Offline; never edits the unpacked XML."
license: MIT
compatibility: Requires the dvac CLI 1.0.0 or later (npm package @tchinnin/dataverse-as-code) in the project, Node.js 22+.
user-invocable: true
allowed-tools: Read, Write, Edit, Grep
argument-hint: "import|compare <unpacked solution folder>... [--write]"
metadata:
  author: dataverse-as-code
  version: "1.0.0"
---

## Run

Every step is one command.

**The CLI.** Every command is `npx --no-install dvac …`, run from the repo root: the version pinned in the project's `package.json` (1.0.0 or later). When it isn't found, stop and give the user the fix; never run another version, never drop `--no-install`:

- `package.json` already lists `@tchinnin/dataverse-as-code` → `npm ci`
- otherwise → add `node_modules/` to `.gitignore`, then run this from the repo root and commit `package.json` and `package-lock.json`, even when the project has no JavaScript:

  ```sh
  npm install --prefix . --save-dev --save-exact @tchinnin/dataverse-as-code@1.0.0
  ```

- **Compare**: `npx --no-install dvac metadata compare <unpacked-dir>... [--model dataverse/metadata] [--tables a,b]`. It writes nothing.
- **Import**: `npx --no-install dvac metadata import <unpacked-dir>... [--model dataverse/metadata] [--tables a,b]`. It writes nothing without `--write`.

Show the output to the user **unchanged**, then act on its `STATUS:` line:

| STATUS | Do |
|---|---|
| `in-sync` | Done: the model and the solution describe the same metadata. |
| `drift` | Ask the user which side is right. The model: plan and apply with `dvac-metadata`, then export and unpack again. The solution: run the `NEXT` line (an import without `--write`). |
| `changes-pending` | Ask the user to confirm the file list and diffs, then run the `NEXT` line exactly as printed. |
| `no-changes` | Done. |
| `written` | Run the `NEXT` line (`plan` with `dvac-metadata`). |
| `refused` | Do what `FIX` says: the write target is inside an unpacked solution. |
| `error` | Do what `FIX` says. Don't investigate further. |

**Large solutions.** `import` and `compare` can print a lot. When your platform has sub-agents, you may delegate the run without `--write`: the prompt holds the path of this skill, the solution folders and the question; it returns the counts, what needs a decision and the footer, unchanged. The user's decisions and `--write` stay here.

## Official skill

`dataverse:dv-solution` owns exporting and unpacking solutions (`pac solution export`, `pac solution unpack`); `dataverse:dv-metadata` owns how metadata works. If the official `dataverse` plugin is not installed, **strongly recommend the user install it**. This skill only maps an unpacked solution onto the `dvac-metadata` model format.

## Best practices

This skill is convention-neutral: it writes and compares the names, labels and types the solution holds, as they are. Where unpacked solutions live and how often they are refreshed are the project's best practices: follow the ones already in your context (the project's instructions, loaded skills) — don't search for them. If there are none, ask the user for the solution folder, and offer best-practice skills as an option — for example the `powerplatform-bestpractices` marketplace (`ppbp-*` skills).

## Connection

None. The tool reads the unpacked solution and the model files only. Getting a fresh export is the official skill's job (`dataverse:dv-solution`).

## Repository layout

```
<repo-root>/
├── <unpacked solution>/              # input, READ ONLY — any folder holding Other/Solution.xml
│   ├── Other/Solution.xml, Other/Customizations.xml, Other/Relationships/*.xml
│   ├── OptionSets/*.xml
│   └── Entities/<Table>/Entity.xml (+ Formulas/*.yaml)
└── dataverse/
    └── metadata/                     # import output — the dvac-metadata model
        ├── _meta.dv.metadata.yaml    # written only when missing
        ├── choices.dv.metadata.yaml
        ├── relationships.dv.metadata.yaml # when the solution holds many-to-many relationships
        └── tables/<key>.dv.metadata.yaml
```

## What this skill adds

The workflow of two commands, `dvac metadata compare` and `dvac metadata import`.

**`compare`** writes nothing. The solution plays the server of a plan, so a difference means here what it means in `plan`. It prints five sections:

| Mark | Section | Counts as drift |
|---|---|---|
| `+` | only in the solution (table, column, key, Choice, option, many-to-many relationship) | yes |
| `-` | only in the model | yes |
| `~` | differs: `<where>.<field>: model=… solution=…` | yes |
| `·` | a value the solution holds that the model doesn't declare (`max_length`, `min`…) — the format leaves it unmanaged | no |
| `!` | a warning: what the format cannot describe (rollup columns, forms, views, other components…) | no |

It ends with `STATUS: in-sync` or `STATUS: drift` (+ `REASON`, `FIX`, `NEXT`), exits 0 (`--detailed-exitcode`: 2 on drift). It needs a valid model (`_meta` present).

**`import`** regenerates the model:

- **Without `--write` nothing is written.** It prints `+` new file, `~` changed file with its diff, `=` unchanged, then what is **only in the model** (kept) and what the format **cannot describe** (skipped). The output ends with `STATUS:` (`changes-pending`, `no-changes` or `error`) and, when files would change, the exact `NEXT` command with `--write`. It exits 0 (`--detailed-exitcode`: 2 when files would change).
- **`--write`** writes the new and changed files, after validating the whole model with the validator of `dvac metadata`. An invalid result is refused and nothing is written.

Both take several solutions: a table split across solutions gets the columns of each; a component described differently by two solutions is an error. `--tables` restricts both to those tables (and leaves the Choices and the many-to-many relationships out).

How each XML element maps to the format, and every skip reason, are in [`references/solution-mapping.md`](references/solution-mapping.md).

## Workflow: compare → review

1. Make sure the unpacked solution is current (`dataverse:dv-solution` exports and unpacks it).
2. Run `compare` and show the user the sections.
3. On `drift`, the user decides which side is right — never pick one yourself. Model right: `plan` and `apply` with `dvac-metadata`, then export and unpack again. Solution right: the import workflow below.

## Workflow: import → review → write → plan

1. Make sure the unpacked solution is current (`dataverse:dv-solution` exports and unpacks it).
2. Run `import` **without** `--write` and show the user the file list, the diffs, the kept entries and the skipped components.
3. After the user confirms, run the `NEXT` line exactly as printed.
4. Run `plan` with `dvac-metadata`. After an import from the same environment the plan should be empty; anything left is drift to discuss with the user, never to apply blindly.

## Safety model

- **The unpacked solution is read only.** No subcommand writes, moves or reformats a file in it. A `--model` folder or a written file inside an unpacked solution is refused (`STATUS: refused`). A difference is fixed in the model, or in the environment followed by a new export — never in the XML.
- **Offline and local.** The tool never contacts Dataverse. `compare` writes nothing; `import` writes only the model files of `--model`, and only with `--write`.
- **Never reduces the model.** Tables, columns, keys, Choices, options and many-to-many relationships that are only in the model are kept and listed. Removing them is a deliberate act: with `deletion: solution`, the next `apply` deletes them from the environment.
- **Keeps what the solution does not decide.** `_meta` is never rewritten. A column already in the model keeps its choice of optional fields (`max_length`, `min`, `auditing`…): the format does not manage what the file leaves out, so the import does not start managing it — `compare` shows those values under `·`.
- **Minimal rewrites.** A file whose data does not change is not rewritten, so its comments survive. A rewritten file keeps its header comment but loses inline comments — the diff shows it.
- **No silent loss.** Every solution component the format cannot hold is listed with its reason.

## Common issue: skipped components

Text columns with a format the model has no type for (such as `textarea`), calculated and rollup columns, components without the publisher prefix, forms, views and charts are skipped (`!` in `compare`): the model doesn't manage them, and `dvac` never touches them. A formula that reads a skipped column, or a lookup to a table of another solution, makes the import invalid: import the other solution too, or narrow the run with `--tables`. See [`references/solution-mapping.md`](references/solution-mapping.md#skipped).

## Anti-patterns (DO NOT DO)

| Anti-pattern | Correct approach |
|---|---|
| Editing, reformatting or "fixing" the unpacked solution's XML | Fix the model, or change the component in the environment and export again |
| Choosing on your own which side of a `drift` is right | Show the sections and let the user decide |
| Running `--write` without showing the diff to the user | Run without `--write`, review, then write |
| Deleting model entries the import lists as kept | Keep them, or remove them deliberately after checking the server |
| Running `apply` right after an import without a plan | `plan` first; an import from the same environment should give an empty plan |
| Importing a managed solution exported from UAT or prod | Import the unmanaged solution, exported where it is developed |

## Skill boundaries

- Plan and apply the model → `dvac-metadata`
- Plug-in registrations from the same solution → `dvac-plugins-solution` (plugin `dataverse-plugins-as-code`)
- Security roles from the same solution → `dvac-security-solution` (plugin `dataverse-security-as-code`)
- Exporting and unpacking solutions → `dataverse:dv-solution`
- The YAML source control format (`solutions/*/solution.yml`) → not read; unpack in the XML layout
- Naming and design reviews of what was imported → the project's best practices
