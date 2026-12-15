# Prerequisites for `dv_security.py`

`validate` runs offline and only needs the Python dependencies. `doctor`, `plan` and `apply` also need an Azure CLI session and the dev environment inputs.

## 1. Python + dependencies

Python ≥ 3.9. Nothing to install by hand: when `pyyaml` or `jsonschema` is missing, the script creates a cached venv on its first run (`~/.cache/dataverse-as-code/venv-<hash>`, `%LOCALAPPDATA%\dataverse-as-code\…` on Windows; with `uv` when it's installed, else `venv` + `pip`), installs `scripts/requirements.txt` into it and runs again inside it. Every dataverse-as-code tool with the same requirements shares that venv, and the validation hook reuses it.

To manage the dependencies yourself instead (offline machine, corporate mirror):

```sh
pip install -r <plugin>/skills/dvac-security/scripts/requirements.txt
```

`pyyaml` reads the model and `jsonschema` validates it. No Dataverse SDK or auth package is needed.

## 2. Azure CLI session

The tool asks the Azure CLI for a token (`az account get-access-token --resource <DATAVERSE_URL>`). It never stores credentials. Sign in once per session:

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

## 3. Dev environment inputs

The tool needs three inputs: the dev environment URL, its declared stage (must be `dev`), and optionally the Entra tenant. It takes them from **one** source, in this order:

1. **Command-line flags** on `doctor`, `plan`, `apply`: `--env-url https://<org>-dev.crm4.dynamics.com --stage dev [--tenant <tenant-guid>]`.
2. **Environment variables** `DATAVERSE_URL`, `ENVIRONMENT_STAGE=dev`, `TENANT_ID` (CI, a shell profile, a secrets manager…).
3. **A `<repo-root>/.env.dev` file** with the same keys. It holds no secrets and can be committed. One way to create it: the `ppbp-init` skill of the `powerplatform-bestpractices` marketplace.

```dotenv
ENVIRONMENT_STAGE=dev
DATAVERSE_URL=https://<org>-dev.crm4.dynamics.com
TENANT_ID=<tenant-guid>
```

URL and stage always come from the same source: a `--env-url` flag never borrows the stage of a `.env.dev`. `--tenant` overrides the tenant of any source. The tool ignores `.env`, the local file `dataverse:dv-connect` writes for its own tooling.

The tool refuses to run when:

- the stage is not `dev`
- the URL matches the one in `<repo-root>/.env.uat` or `.env.prod`, when those files exist
- the target solution is missing or managed (checked on the server)

## 4. Unmanaged solution in dev and the right to grant

- `solution` in `_meta.dv.security.yaml` must exist in the dev environment as an **unmanaged** solution. Create it with `dataverse:dv-solution`.
- The `az` account needs System Administrator (or System Customizer plus the privileges it grants): Dataverse refuses to grant a privilege at a level the caller doesn't hold.

## 5. Check

```sh
python3 <plugin>/skills/dvac-security/scripts/dv_security.py doctor dataverse/security
```

Every line must show ✓ before you run `plan`.

## 6. Offline tests (tool maintainers)

```sh
python3 -m unittest discover -s <plugin>/skills/dvac-security/tests -v
```
