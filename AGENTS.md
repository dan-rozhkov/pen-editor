# Agent instructions — pen-editor

`CLAUDE.md` imports this file; keep shared agent guidance here. Longer subsystem notes live in `docs/agents/` (pointers below).

## CI and tests

- CI (`.github/workflows/ci.yml`) runs lint (0 errors), unit tests, build, e2e and the cross-repo `contract` job on every push to `main` and every PR.
- Tool handlers are tested against the real Zustand stores (`resetStores()`/`seedScene()` from `src/test/fixtures.ts`). Test files compile under `tsconfig.test.json`, so the strict app build (`tsc -b`) never sees test code; e2e has its own `e2e/tsconfig.json` and stays out of Vitest.
- Never initialize PixiJS in unit tests. `get_screenshot` and the shader WebGL bake need WebGL and are e2e territory.
- E2E stubs `/api/chat` and `/api/models` with `page.route`, so no backend or LLM is needed; `window.__sceneStore` is exposed in dev for assertions.
- Prefer `assertDefined`/`assertOk`/`assertErr` (`src/test/assertions.ts`) over `if (!result.ok) return;` guards — lint forbids conditionals in tests.
- `npm run check:dup:tests` is a ratchet: duplicated test lines may only go down. Reuse `src/test/`, neighbouring `__tests__/*Fixtures.ts(x)` and `e2e/support/*`; a third near-identical case becomes `it.each`. Keep `expect` in the test body unless the helper is named `expect*`.
- Coverage thresholds are enforced only in the merged `coverage` job, not per shard (a shard sees half the tests).
- Details (SSE chunk format, flaky reporter, sharding, screenshot/image-fill ordering): `docs/agents/testing.md`.

## Cross-repo contracts and merge order

- `toolContract.test.ts` checks this repo's `toolHandlers` against `../pen-editor-backend/src/ai/tools.ts` in both directions (`FRONTEND_ONLY_TOOLS` must stay empty). In CI the `contract` job checks out the backend's `main` with `CONTRACT_REQUIRE_BACKEND=1`, so it cannot self-skip.
- Land a new tool's backend schema on backend `main` first, then merge the handler here, back-to-back. Handler-first turns the `contract` job red for every push here until the backend lands, and needs a re-run.
- Desktop menu items in `../pen-editor-desktop` reference `PaletteCommand.id` values (`file-open`, `file-export-pen`, `file-export-json`, `file-export-tokens`, `file-import-tokens`). Renaming or removing one breaks the desktop menu: update `pen-editor-desktop/src/main/menu.ts` (and its CLAUDE.md) in the same change. `desktopMenuContract.test.ts` enforces it, with the same merge-order caveat (`CONTRACT_REQUIRE_DESKTOP=1`).
- WebMCP schemas in `src/lib/webmcp/schemas.ts` are a second copy of the backend's zod shapes; `webmcpContract.test.ts` requires them to be tighter, never looser.

## Code style

- Imports: React → third-party → `@/` aliases → relative.
- Naming: components PascalCase, hooks `useX`, stores `xStore`, utils camelCase.
- Styling: theme tokens from `src/index.css` (`bg-surface-panel`, `text-text-muted`), `clsx()` for conditional classes.
- Prefer local state; Zustand for global state.

## Rendering performance

Per-frame work must stay O(changed), not O(document). Spec: `docs/superpowers/specs/2026-07-17-pixi-rendering-performance-design.md`; full notes: `docs/agents/rendering.md`.

- Call `markNodesDirty(ids)` inside the `set()` updater, after all no-op guards, right before returning changed state. Zustand skips notification on a same-reference return, and marking before a guard leaks the armed flag into the next unrelated mutation. An unmarked mutation falls back to a full scan — safe but slow, and structural ops rely on that.
- Code that mutates Pixi containers outside a store flush must call both `requestCanvasRender()` and `rasterCacheManager.onDirectContainerMutation(ids, state)` (async renderers use `notifyAsyncContainerMutation`). Skipping the second call brings back frozen-texture bugs.
- The culling index stores store coordinates, which diverge from live sizes for auto-layout `fit_content` frames. A new node type or sizing mode with that divergence must be added to the hit-test and raster-cache exclusion lists.
- Kill switches: `localStorage pen.rasterCache=off`, `pen.diffCheck=off`. Perf harness: `?perf=N`, `window.__perfStats.summary()`; `e2e/pixi-large-document-performance.spec.ts` enforces frame-time budgets in CI.
- Screenshot capture must await pending image-fill loads in a specific order, and every frame wait must be bounded and skipped when `document.hidden` (rAF never fires in a background tab, which is where the MCP/desktop bridge drives it). See `docs/agents/testing.md`.

## Routes and what they may import

- `/` is the showcase and must keep the editor's module graph out of its entry bundle.
- The embed entry (`embed.html` → `src/embed/`) must never import the router, chat, showcase, auth, analytics, WebMCP, desktop bridge or the token/cookie bridge (`boot.test.tsx` enforces part of this). `dist/embed/loader.js` is the one non-hashed file; `/assets/*` and `/embed/*` need `Access-Control-Allow-Origin`, set in the Render static-site headers (a `public/_headers` file does nothing there).
- `/agent` must not import `App.tsx` or mount a Pixi `Application`; it only renders where `isAgentPanelHost()` is true, otherwise tool calls would hit an empty scene and the work would vanish.
- `/doc` and `/workflow` must not import App, Pixi, the scene stores or the chat. `startBridges()` skips `/agent`, `/doc`, `/workflow` and `/auth/desktop`.

## Chatless mode and agent entry points

`/app?chat=off` is the full editor without chat; the desktop app loads canvas tabs this way. Gate any new agent entry point (button, palette command, context-menu item, deep link, chat-only startup fetch) on `canLaunchAgent()` (`src/lib/canvasLink/agentLaunch.ts`), or `isChatDisabled()` for chat-only work with no panel equivalent. Never parse the URL ad hoc — the mode is sticky once seen on. `loadModels()` still runs in chatless mode because the response carries image-ops capabilities.

Desktop panel, canvas link, chat persistence and the desktop shell bridge: `docs/agents/desktop-and-panel.md` (protocol: `docs/canvas-link.md`).

## Documents, workflows, traces

`/doc` (markdown docs), canvas disk persistence, `/workflow`, scheduled workflows and trace tools: `docs/agents/docs-and-workflows.md`. Key rules:

- Sync between tabs is ordered by `rev` alone; `updatedAt` is display only.
- `doc_*`, `workflow_*` and `trace_*` tools are panel-local and unserialized, and are not in `mcpToolNames.ts`, WebMCP or plugins.
- Never overwrite a canvas or document that could not be read; a delete tombstone is never cleared because a listing no longer shows the item.

## Tool execution and bridges

Full notes: `docs/agents/mcp-and-webmcp.md`.

- `executeToolCall` calls `runToolCall` (`src/lib/toolCallQueue.ts`) itself. Don't wrap a call site in it again, or the inner call waits on the queue the outer one holds. Plugins bypass `executeToolCall` and call `runToolCall` explicitly.
- Scene-mutating handlers commit a whole replacement scene from a snapshot, so two in flight lose work. `UNSERIALIZED_TOOL_NAMES` lists read-only tools; anything absent is serialized, so a new tool is safe by default.
- `executeToolCall` never rejects; a throwing handler resolves to `{"error": "..."}`.
- `VITE_MCP_WS_TOKEN` is baked into the public JS bundle — local/dev builds only. Never set it on a publicly deployed build: every visitor's tab would register as a bridge session anyone with the token can drive.
- Only one MCP bridge may be active; the desktop bridge always wins (ordering in `main.tsx`).
- WebMCP must never expose `publish_to_showcase` or anything else consequential. Mutating tools are both withheld from registration and refused in `execute` when the canvas is not editable; both layers are needed. The `startWebMcp()` effect in `App.tsx` is declared after the `?view` effect on purpose (effects run in declaration order).
- A failed WebMCP tool call returns `{isError: true, ...}` rather than rejecting, because a rejection's message is replaced by a generic one.
- The bridge status label in File → Settings is a plain `<div>`, not `DropdownMenuLabel`: Base UI's label throws outside a `Menu.Group` and crashes the menu.

## Accounts and backend calls

Full notes: `docs/agents/accounts-memory-skills.md`.

- Every backend call goes through `apiFetch` / `apiFetchUrl` (`src/lib/apiBase.ts`), which add credentials only once accounts are enabled. Never write `fetch(resolveApiUrl(...))` — `authPlumbing.test.ts` fails on it.
- Request bodies use `getRequestUserId()` / `requestUserIdParam()`, never `getUserId()` directly.
- Pin the Better Auth client packages to the backend's Better Auth version.
- MCP bridge `ack`: never ack a `tool_call` unprompted — an old backend rejects the call on an unknown `ack` reply.
- `/auth/desktop` has no automatic hand-off on purpose: any page can open it with its own challenge, so only a user click may issue the desktop token.
- Agent memory notes are UI-only and must never be added to the AI SDK `messages` (that would reach the backend and break history and prompt caching). The activity endpoint is read by event-id cursor, never by timestamp, because client clocks drift.

## Service worker

The app ships no service worker, and `public/sw.js` is a permanent tombstone. Never delete it: a 404 does not unregister an old worker, it freezes every client that still has one, and there is no request log to tell when the last one is gone. Don't add a `fetch` handler, and never call `serviceWorker.register()` (`serviceWorkerRemoval.test.ts` enforces both). Reasoning and how to verify a change: `docs/agents/service-worker.md`.

## Analytics (PostHog)

- No PII, ever: event properties are enums, booleans, counts or bucketed numbers (`bucketLength()`), never prompt text, document content, file names, node text or user asset URLs.
- `track()` swallows all errors; a broken analytics call must never break a user action.
- Add new events to `AnalyticsEventMap` in `src/lib/analytics/events.ts` first; `track()` is typed against it.
- Without `VITE_POSTHOG_KEY` nothing touches the network. The distinct id is the anonymous `pen.userId`, bootstrapped without creating an identified (billed) profile.

## Dependencies

The browse_task loop comes from `@sideform/browser-agent` (`github:dan-rozhkov/browser-agent`); loop tests live in that package. Renovate opens bump PRs for it only: patch bumps automerge on green CI, minor bumps are breaking in 0.x and need a human.
