# Migrating to dvac 1.0

The Python scripts of the plugins are replaced by one command, `dvac`. The model files and their folders stay valid (metadata and data accept more, see [below](#what-the-models-accept-now)); neither do the exit codes and the `STATUS` / `NEXT` footer. What does change is how the tool is installed and called, and which environments it accepts.

It applies to the plugins published before 1.0.0 whatever number they carried (up to 5.0.0 for `dataverse-metadata-as-code` and `dataverse-plugins-as-code`, 3.0.0 for `dataverse-data-as-code`, 2.0.0 for `dataverse-security-as-code`). There is no compatibility mode.

From 1.0.0 on, the command, the four plugins, their skills and the marketplace carry the same version number. It is lower than the numbers the plugins had: an agent that compares versions may not see 1.0.0 as an update. Uninstall the four plugins and install them again once (Claude Code: `/plugin uninstall <plugin>@dataverse-as-code`, `/plugin marketplace update dataverse-as-code`, `/plugin install <plugin>@dataverse-as-code`).

## To do once in each project

1. **Install the command** at the root of the repo, with `node_modules/` in `.gitignore`, and commit `package.json` and `package-lock.json`. The other ways are in the [README](../README.md#installation).

   ```sh
   npm install --prefix . --save-dev --save-exact @tchinnin/dataverse-as-code@1.0.0
   ```

2. **Update the plugins** in your agent.
3. **Regenerate the committed documents.** Their first line now names `dvac`, so `--check` fails until you do. Use your own paths and options:

   ```sh
   npx --no-install dvac metadata doc dataverse/metadata --out docs/dataverse/data-model.md
   npx --no-install dvac security doc dataverse/security --out docs/dataverse/security-roles.md
   npx --no-install dvac plugins doc . --out docs/dataverse/plugins.md
   ```

   The skills now suggest `dvac-erd.md`, `dvac-security.md` and `dvac-plugins.md`. It is only a suggestion: keep your names if you like them.
4. **Replace the commands** in your pipelines, scripts and permission rules (table below).
5. **Fix the `$schema` lines** of the model files that pointed into a plugin. The schemas are now at `https://raw.githubusercontent.com/tchinnin/dataverse-as-code/main/cli/schemas/<domain>/<file>`, and in the package under `schemas/`.
6. **Run `plan` again.** A plan saved by a Python script is refused as `stale-plan`.

Python and the cached environment in `~/.cache/dataverse-as-code` (`%LOCALAPPDATA%\dataverse-as-code` on Windows) are no longer used.

## Commands

| Before | Now |
|---|---|
| `python3 …/dv_metadata.py <command>` | `npx --no-install dvac metadata <command>` |
| `python3 …/dv_metadata_docs.py erd` | `npx --no-install dvac metadata doc` |
| `python3 …/dv_metadata_solution.py import`, `compare` | `npx --no-install dvac metadata import`, `compare` |
| `python3 …/dv_security.py <command>` | `npx --no-install dvac security <command>` |
| `python3 …/dv_security_docs.py doc` | `npx --no-install dvac security doc` |
| `python3 …/dv_security_solution.py import`, `compare` | `npx --no-install dvac security import`, `compare` |
| `python3 …/dv_plugin.py <command>` | `npx --no-install dvac plugins <command>` |
| `python3 …/dv_plugin_docs.py doc` | `npx --no-install dvac plugins doc` |
| `python3 …/dv_plugin_solution.py import`, `compare` | `npx --no-install dvac plugins import`, `compare` |
| `python3 …/dv_data.py <command>` | `npx --no-install dvac data <command>` |
| `python3 …/hook_validate.py` | `npx --no-install dvac hook validate` |

The options are the same. `doctor` has a new one, `--min-cli <version>`: it says whether the command suits the skills that call it.

## What the models accept now

Nothing to change in existing files. New, all optional:

- **Metadata**: custom columns, keys and status reasons of tables the project doesn't own (`existing: true`), local Choices (`options:`), status reasons (`status_reasons:`), polymorphic lookups (a list in `target:`), colors of existing options, many-to-many relationships (`relationships.dv.metadata.yaml`).
- **Metadata deletion**: `deletion: solution` in `_meta` deletes what the solution holds and the model no longer declares. The default, `none`, deletes nothing, as before.
- **Data**: lookups in the key of a table.
- **Warnings**: `metadata plan` and `compare` now list what the model can't describe (rollup columns, forms, views, columns without the prefix…), `security plan` the privileges limited by a record filter, `plugins plan` the steps that run as a chosen user. `dvac` never touches them, and they don't count as drift. An `import` can propose local Choices, status reasons, many-to-many relationships and existing tables it used to skip.

## Environments

- **Metadata, security and plug-ins no longer ask for the stage `dev`.** They ask the server for the solution of the model: unmanaged → go, managed or unknown → refused. The solutions that exist everywhere (`Default`, `Active`) are refused too.
- `--stage <stage>` now chooses the file `.env.<stage>`; the default is `.env.dev`. `--env-url` works without `--stage`.
- An environment whose URL is also in another `.env.<stage>` file is refused as soon as the target declares a stage, whatever the stages. Only `.env.uat` and `.env.prod` were checked before.
- Metadata, security and plug-ins refuse the stages `uat` and `prod`, and the URL of `.env.uat` or `.env.prod` under any other name.
- For data, dev is the URL of `.env.dev`: any other target asks for the typed URL.
- Renamed: `security adopt` → `security export`, `metadata erd` → `metadata doc`, `--root` → `--model` (plug-ins `import` and `compare`), plan files → `.dvac/<domain>/plan.json`, debug variable → `DVAC_DEBUG`.
- **Data doesn't change**: the stage is always asked for, and the URL is typed outside dev.
- `.env.<stage>` may hold an `ENVIRONMENT_ID`, and the repo a `solutions.yaml`. Both are for agents and pipelines; the command reads neither. See the [README](../README.md#environments-and-solutions).

## Agents and hooks

- The planner agents are shorter: their prompt gives the folder of the skill instead of `DV=<command>`. They still never apply.
- The hook warns when the command isn't installed, and blocks nothing.
