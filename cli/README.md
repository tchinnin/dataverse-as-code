# dvac

The Dataverse as Code tools as one command, `dvac`. It reconciles YAML models — metadata, security roles, plug-in registrations, data rows — with an environment: plan → confirm → apply.

```sh
npm install --prefix . --save-dev --save-exact @tchinnin/dataverse-as-code@1.0.0
npx --no-install dvac metadata plan dataverse/metadata
```

The [README of the repository](https://github.com/tchinnin/dataverse-as-code#installation) has the other ways to install it, pipelines, and the plugins for coding agents.

Needs Node.js 22 or later, and the Azure CLI (`az login`) for `doctor`, `plan`, `apply`, `export`. `dvac plugins apply` also needs the Power Platform CLI (`pac`) to send a new build. `dist/dvac.mjs` holds everything else: it has no runtime dependency.

| Command | |
|---|---|
| `dvac metadata doctor \| validate \| plan \| apply` | model → environment |
| `dvac metadata doc` | diagram of the model |
| `dvac metadata import \| compare` | unpacked solution ↔ model |
| `dvac security doctor \| validate \| plan \| apply` | roles → environment |
| `dvac security export` | role file of an existing role |
| `dvac security doc` | documentation of the roles |
| `dvac security import \| compare` | unpacked solution ↔ role files |
| `dvac plugins doctor \| validate \| plan \| apply` | plug-in registrations → environment |
| `dvac plugins export` | YAML of an existing package or assembly |
| `dvac plugins doc` | execution pipeline and Custom APIs |
| `dvac plugins import \| compare` | unpacked solution ↔ plug-in files |
| `dvac data doctor \| validate \| plan \| apply` | rows of a stage → dev, UAT or prod environment |
| `dvac hook validate` | validates the edited model file, from a hook event on stdin |
| `dvac agent-plugin install` | installs the agent plugins with the agent's own command: `--scope project` (default), `user` or `local`, `--agent claude` or `copilot`, `--plugin <domain>`, `--print` to only show the commands |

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
2. Merge, then push the tag `v<version>`. The `Release` workflow checks that both match, runs every check, publishes the package to npmjs.org with a provenance statement (trusted publishing, no token), and creates the GitHub release with the `.tgz`, `dvac.mjs` and `SHA256SUMS`.

Once, before the first tag. Trusted publishing can only be set on a package that exists, so the name is first taken with a placeholder version; `1.0.0` itself is then published by the workflow, with its provenance statement:

1. On npmjs.com, sign in with the account that owns the `@tchinnin` scope (a user or an organization named `tchinnin`), with two-factor authentication on.
2. From a clean checkout of `main`, publish the placeholder, outside the `latest` tag so nobody installs it, then discard the local change:

   ```sh
   cd cli && npm ci
   npm version 0.0.0 --no-git-tag-version
   npm publish --access public --tag placeholder
   git checkout -- package.json package-lock.json
   npm deprecate @tchinnin/dataverse-as-code@0.0.0 "placeholder: install 1.0.0 or later"
   ```

3. On the package page: *Settings* → *Trusted Publisher* → GitHub Actions, with user `tchinnin`, repository `dataverse-as-code`, workflow `release.yml`. Then, in *Publishing access*, require two-factor authentication and disallow tokens.
4. Push the tag `v1.0.0`: the workflow publishes `1.0.0` as `latest` and creates the GitHub release. A run started again for a version already on npm skips the publication.
