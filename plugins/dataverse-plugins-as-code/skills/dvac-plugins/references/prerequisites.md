# Prerequisites of `dvac plugins`

| Command | Needs |
|---|---|
| `validate` | Runs offline; only needs the CLI (step 1). |
| `doctor`, `plan`, `export` | Steps 1 to 4. |
| `apply` | Steps 1 to 5, including the build output and the PAC CLI. |

## 1. The CLI

Node.js ≥ 22. The CLI is pinned in the `package.json` at the root of the project, even when the project has no JavaScript, so everyone and every pipeline runs the same version. From the repo root:

```sh
npm install --prefix . --save-dev --save-exact https://github.com/tchinnin/dataverse-as-code/releases/download/v1.0.0/tchinnin-dataverse-as-code-1.0.0.tgz
npx --no-install dvac --version
```

- `package.json` and `package-lock.json` are created when they don't exist: commit both. `node_modules/` goes in `.gitignore`.
- On another machine, or after a `git pull` that changes the version: `npm ci`.
- The other ways to install it (GitHub Packages, single file) are in the [README](https://github.com/tchinnin/dataverse-as-code#installation).

## 2. Azure CLI session (Web API)

The tool asks the Azure CLI for a token (`az account get-access-token --resource <DATAVERSE_URL>`) and never stores credentials. Sign in once per session:

```sh
az login --tenant <TENANT_ID>
```

When a tenant is given (`--tenant` or `TENANT_ID`), the tool reuses a session that already exists in that tenant before anything else: the active account when it belongs to the tenant, else an account of `az account list` in that tenant (`--subscription <id>`, which also picks the right signed-in user), else `--tenant`. The active `az` account (`az account show`) can stay on another tenant.

**Before asking the user to sign in again**, look for an existing session in the target tenant:

```sh
az account show --query "{user:user.name, tenant:tenantId}"
az account list --all --query "[?tenantId=='<TENANT_ID>'].{name:name, id:id, user:user.name, default:isDefault}" -o table
```

- A row is listed → a session exists. Re-run the tool with `--tenant <TENANT_ID>` (or `TENANT_ID`): it picks that session up. If the user wants that account active for other tools, `az account set --subscription <id>` switches to it without a new login.
- No row → only then ask the user to run `az login --tenant <TENANT_ID>` (interactive, the user runs it). Never run `az login` or `az logout` on the user's behalf, and never suggest it only because `az account show` shows another tenant.

## 3. Environment

The tool needs the environment URL, and optionally its stage and Entra tenant. It takes them from **one** source, in this order:

1. **Command-line flags** on `doctor`, `plan`, `apply` and `export`: `--env-url https://<org>-dev.crm4.dynamics.com [--stage <stage>] [--tenant <tenant-guid>]`.
2. **Environment variables** `DATAVERSE_URL`, `ENVIRONMENT_STAGE`, `TENANT_ID` (CI, a shell profile, a secrets manager…).
3. **A `<repo-root>/.env.<stage>` file** with the same keys, chosen with `--stage <stage>` (default: `dev`). One file per environment, committed: it holds no secrets.

```dotenv
# .env.dev
ENVIRONMENT_STAGE=dev
DATAVERSE_URL=https://<org>-dev.crm4.dynamics.com
TENANT_ID=<tenant-guid>
ENVIRONMENT_ID=<environment-guid>
```

- `ENVIRONMENT_STAGE` is the suffix of the file; it names the environment (`dev`, `sandbox`, `uat`, `prod`…).
- `TENANT_ID` is needed when the account spans several tenants. `ENVIRONMENT_ID` is optional and not read by the CLI: it keeps the id at hand.

URL and stage always come from the same source. `--tenant` overrides the tenant of any source. The tool ignores `.env`, the local file `dataverse:dv-connect` writes for its own tooling.

The tool refuses to run when:

- the source declares another stage than the one asked for
- the URL is also the one of another `<repo-root>/.env.<stage>` file
- the target solution is missing or managed in that environment (checked on the server)

## 4. Solution

`publisher.solution` must exist in the environment as an **unmanaged** solution whose publisher uses `publisher.prefix`. Create it with `dataverse:dv-solution`.

An optional `solutions.yaml` at the repo root lists the solutions of the project, so that agents and pipelines use the right names. The CLI doesn't read it: it only takes `publisher.solution` and `publisher.prefix` of each `.dv.plugin.yaml`.

```yaml
# solutions.yaml — unique names, not display names
publisher:
  name: contoso
  prefix: prfx
solutions:
  - name: prfx_crm_Core
  - name: prfx_crm_Sales
    dependsOn: [prfx_crm_Core]   # optional — import order
```

## 5. PAC CLI profile and build output (apply)

- **PAC CLI.** `apply` pushes new content with `pac plugin push` and always passes `--environment <environment URL>`. The active pac profile must therefore have access to that environment. `dataverse:dv-connect` owns PAC CLI installation and authentication.
- **Build output.** The `.nupkg` (or `.dll`) that the model points to must exist. Build the project before planning.

## 6. Check

```sh
npx --no-install dvac plugins doctor dataverse/plugins/ --min-cli 1.0.0
```

Every line must show ✓ before you run `plan`. `--min-cli` is the CLI version these skills were written for: `doctor` says so when the pinned one is older, or of another major version.
