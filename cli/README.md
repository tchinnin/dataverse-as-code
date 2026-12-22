# dvac

The Dataverse as Code tools as one command, `dvac`. It reconciles YAML models — metadata, security roles, plug-in registrations, data rows — with an environment: plan → confirm → apply.

```sh
npm install --prefix . --save-dev --save-exact https://github.com/tchinnin/dataverse-as-code/releases/download/v1.0.0/tchinnin-dataverse-as-code-1.0.0.tgz
npx --no-install dvac metadata plan dataverse/metadata
```

The [README of the repository](https://github.com/tchinnin/dataverse-as-code#installation) has the other ways to install it, pipelines, and the plugins for coding agents.

Needs Node.js 22 or later, and the Azure CLI (`az login`) for `doctor`, `plan`, `apply`, `adopt` and `export`. `dvac plugins apply` also needs the Power Platform CLI (`pac`) to send a new build. `dist/dvac.mjs` holds everything else: it has no runtime dependency.

| Command | |
|---|---|
| `dvac metadata doctor \| validate \| plan \| apply` | model → environment |
| `dvac metadata erd` | diagram of the model |
| `dvac metadata import \| compare` | unpacked solution ↔ model |
| `dvac security doctor \| validate \| plan \| apply` | roles → environment |
| `dvac security adopt` | role file of an existing role |
| `dvac security doc` | documentation of the roles |
| `dvac security import \| compare` | unpacked solution ↔ role files |
| `dvac plugins doctor \| validate \| plan \| apply` | plug-in registrations → environment |
| `dvac plugins export` | YAML of an existing package or assembly |
| `dvac plugins doc` | execution pipeline and Custom APIs |
| `dvac plugins import \| compare` | unpacked solution ↔ plug-in files |
| `dvac data doctor \| validate \| plan \| apply` | rows of a stage → dev, UAT or prod environment |
| `dvac hook validate` | validates the edited model file, from a hook event on stdin |

`dvac <domain> <command> --help` lists the options.

## Layout

- `src/core/`: what every domain shares (YAML, schemas, connection and guards, Web API client, plan and apply, unpacked solutions, output).
- `src/metadata/`, `src/security/`, `src/plugins/`, `src/data/`: one folder per domain.
- `schemas/`: JSON Schemas of the model files.
- `test/`: tests (`npm test`). `test/core/python.jsonl` records what the former Python tools made of random inputs.
- `test/scenarios/`: whole commands against a fake Dataverse, a fake `az` and a fake `pac` (`npm run scenarios`, after a build). `golden/` records their requests, waits, plans, files, output and exit codes. A change of behaviour shows as a difference: read it, then record it with `npm run scenarios -- --update`.

`src/core/yaml/` is a port of PyYAML (MIT, see `LICENSE-PyYAML`): model files keep the meaning they had for the Python tools.

## Release

1. Set the version in `package.json` (`npm version <version> --no-git-tag-version`). When the skills need it, raise the version they ask for and the install command they give (`grep -rn "dvac CLI" plugins`).
2. Merge, then push the tag `v<version>`. The `Release` workflow checks that both match, runs every check, publishes the package to GitHub Packages, and creates the GitHub release with the `.tgz`, `dvac.mjs` and `SHA256SUMS`.

After the first publication only: in the settings of the package on GitHub, change its visibility to public.
