# Security Policy

## Reporting a vulnerability

Please do not disclose security issues in public issues or pull requests.

Use GitHub's private vulnerability reporting: open this repository's **Security** tab and choose **Report a vulnerability**. Include the affected commit or version, a clear reproduction, and the impact you observed.

This is a small volunteer-maintained community plugin, so there is no guaranteed response SLA, but reports will be reviewed as soon as possible.

## Scope and design boundaries

- `dsh-tool-diet` is a local-only DSH plugin. It makes no network requests, runs no local models, has no runtime dependencies, and does not read conversation text.
- It reads plugin configuration from `$DSH_HOME/dsh-tool-diet.json` (or `$DSH_TOOL_DIET_CONFIG`) and stores per-session mode selection in `$DSH_HOME/storages/dsh-tool-diet/state.json`.
- Its only runtime effect is restricting which inherited tools are visible in the current DSH session, plus filtering already-denied names from the assembled tool list as a fallback.
- Vulnerabilities in DSH itself or in third-party DSH plugins are out of scope; report those to their respective maintainers.

## Notes for users and reviewers

- Install from the official repository. Forks and repackaged copies can contain different code.
- Review changes to `lib/` before updating if you depend on the plugin in a sensitive environment.
- Do not enable multiple tool-masking plugins on the same session; restrictions intersect.
- The plugin fails open: if a DSH API changes or a restriction fails, it logs a warning and leaves the session running rather than crashing the agent loop.