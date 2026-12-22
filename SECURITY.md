# Security policy

## Reporting a vulnerability

Please report a vulnerability privately, not in a public issue: use **Report a vulnerability** on the [Security tab](https://github.com/tchinnin/dataverse-as-code/security/advisories/new) of this repository. Describe what you found, how to reproduce it and the version of `dvac` (`npx --no-install dvac --version`).

You get an answer as soon as possible. A fix is released as a new version and the advisory is published with it.

## Supported versions

Only the latest release receives security fixes.

## What `dvac` trusts

- **Your Azure CLI session.** `dvac` asks `az` for a token of the environment and sends it only to that environment's origin. It stores no token.
- **The files of your repository.** Model files are data: they are parsed with size and depth limits and validated before any request. The `.env.<stage>` files hold no secret.
- **The `dvac` installed in the project.** The hook of the plugins runs the CLI found in `node_modules` above the edited file, like `npx --no-install` does. Install the plugins only in repositories you trust.

The confirmations of `apply` (the plan shown first, the URL and the delete count typed outside dev) protect against mistakes. They are followed by agents because the skills say so; they are not a security boundary against an agent that ignores its instructions. Keep the permission prompt of your agent on `apply`.
