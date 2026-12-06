# ADR: Server-Editable Runner Labels & `computer-use` Routing

- **Status**: Accepted (2026-12-06)
- **Scope**: `packages/shared`, `apps/server`, `apps/web`

## Context

Runners advertise free-form capability labels (`RUNNER_LABELS=godot,windows`) in `.env` via `runner_hello`. Projects can require a subset of labels (`requiredLabels`), and `RunnerHub.selectLeastLoadedRunner` only dispatches turns to online, accepting-work runners that satisfy every required label.

With the introduction of `computer-use` desktop and browser automation, users need to add or remove capability labels (such as `computer-use`) from the Web UI without SSHing/RDPing into the Windows workstation to edit `.env` and restart the runner binary.

## Decision

1. **Per-Token Server Override (`runner_tokens.labels`)**:
   - `runner_tokens` gains a nullable `jsonb` column `labels` (`string[] | null`).
   - `null` (the default for newly created tokens unless specified) means **"inherit the runner's `.env` / `runner_hello` labels"**.
   - Any non-null array (including `[]`) explicitly overrides the runner's reported labels on the server.
2. **Precedence & Live Propagation**:
   - `resolveEffectiveRunnerLabels(reportedLabels, tokenLabelsOverride)` selects `tokenLabelsOverride` when non-null, otherwise `reportedLabels`.
   - `RunnerInfo` exposes `labels` (effective), `reportedLabels` (raw from `.env`/`runner_hello`), and `labelSource` (`'token' | 'runner'`).
   - Updating a token via `PATCH /api/runner-tokens/:id` calls `RunnerHub.applyTokenLabelsOverride(tokenId, labels)`, updating every connected runner authenticated by that token immediately without dropping its WebSocket or restarting the runner process.
3. **`computer-use` Session Routing**:
   - When a session has `computerUse: true`, `SessionOrchestrator` merges `'computer-use'` into `requiredLabels` at dispatch time alongside any project `requiredLabels`.
   - Combined with the local runner's paused-by-default `acceptingWork: false` state, computer-use turns can only land on explicitly labeled, un-paused workstation runners.

## Consequences

- Operators can promote or demote a workstation's `computer-use` capability remotely in seconds from **Routing Console -> Runners -> Local Runner Tokens**.
- Legacy runners authenticating with `RUNNER_SHARED_SECRET` or env-only `RUNNER_TOKENS` continue using their `runner_hello` labels with `labelSource: 'runner'`.
