# AgentMesh v3 Development Rules

## Workspace Architecture
AgentMesh v3 is a full-stack TypeScript npm-workspaces monorepo (Node 22+):
- `packages/shared` (`@agentmesh/shared`): Shared Zod schemas, event types, runner RPC contracts, and cross-harness handoff brief builder.
- `apps/server` (`@agentmesh/server`): Fastify control plane, Drizzle Postgres migrations (`apps/server/drizzle/`), ModelRouter, RunnerHub WebSocket server, SSE streaming, ShipRunner, and BatchDispatcher.
- `apps/runner` (`@agentmesh/runner`): Always-warm pooled runner daemon, isolated git worktrees, unified CLI harness adapters (`agy`, `copilot`, `claude`, `codex`), Ship handler, and read-only Homelab K8s context.
- `apps/web` (`@agentmesh/web`): Mobile-first React 19 + Vite 6 + Tailwind CSS 4 PWA.
- `deploy/`: Dockerfiles (`deploy/docker/`) and Helm chart (`deploy/helm/agent-mesh/`).

## Verification Commands
Always validate changes before committing:
```bash
npm run typecheck
npm run build
npm test
helm lint deploy/helm/agent-mesh
```
When editing `@agentmesh/shared`, rebuild it (`npm run build -w @agentmesh/shared`) before typechecking downstream apps.

