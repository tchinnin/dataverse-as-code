# dvac

The Dataverse as Code tools as one command, `dvac`. It replaces the Python scripts of the plugins, with the same model files, plans, guards and exit codes.

**In progress.** Every domain is ported. The plugins still call the Python scripts, and the package isn't published yet.

```sh
npm ci && npm run build
node dist/dvac.mjs metadata plan dataverse/metadata
```

Needs Node.js 22 or later, and the Azure CLI (`az login`) for `doctor`, `plan`, `apply`, `adopt` and `export`. `dvac plugins apply` also needs the Power Platform CLI (`pac`) to send a new build. `dist/dvac.mjs` holds everything else: it has no runtime dependency.

| Command | |
|---|---|
| `dvac metadata doctor \| validate \| plan \| apply` | model → dev environment |
| `dvac metadata erd` | diagram of the model |
| `dvac metadata import \| compare` | unpacked solution ↔ model |
| `dvac security doctor \| validate \| plan \| apply` | roles → dev environment |
| `dvac security adopt` | role file of an existing role |
| `dvac security doc` | documentation of the roles |
| `dvac security import \| compare` | unpacked solution ↔ role files |
| `dvac plugins doctor \| validate \| plan \| apply` | plug-in registrations → dev environment |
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
- `test/`: tests. [`MAPPING.md`](test/MAPPING.md) gives the equivalent of each Python test (`npm run test-map`).
- `test/equivalence/`: runs the Python tools and `dvac` on the same inputs, against a fake Dataverse, a fake `az` and a fake `pac`, and compares requests, waits, plans, files, output and exit codes (`npm run equivalence`).

`src/core/yaml/` is a port of PyYAML (MIT, see `LICENSE-PyYAML`), so that a model file means the same thing in both versions.
