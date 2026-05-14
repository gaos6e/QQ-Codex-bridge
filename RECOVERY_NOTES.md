# qq-codex-bridge local recovery

This directory was rebuilt from:

- Baseline: `C:\Users\20961\Downloads\QQ-Codex-bridge-main\QQ-Codex-bridge-main`
- Local session replay: Codex JSONL sessions after the May 9 publish session

Skipped by policy: local runtime state, logs, `data/`, and `config/config.local.json`.
Those files can contain machine-specific sessions, auth state, local QQ targets, or tokens.

Recovery manifest: `_recovery_manifest.json`

Verification completed in this recovered directory:

- `npm ci`
- `npm run build`
- `npm run test:bridge-actions`
- `npm run test:group-participation`
- `npm run test:memory-store`
- `npm run test:scheduler-formatting`
