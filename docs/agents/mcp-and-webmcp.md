# MCP bridges and WebMCP

Moved from CLAUDE.md. Reference notes for agents; check against the code before relying on a detail.

### MCP bridge

Two independent transports route external MCP calls into the same
`toolHandlers`/`executeToolCall` path the built-in chat uses. Both share a
transport-agnostic dispatch core, `src/lib/mcpDispatch.ts`
(`createToolDispatcher({ send })`): the unknown-tool → `tool_error` branch,
plus a per-dispatcher queue that keeps one transport's outcomes in the order
its calls arrived.

Mutual exclusion *across* surfaces is a layer below, in
`src/lib/toolCallQueue.ts` (`runToolCall`). The scene-mutating handlers —
`batch_design` above all — build from a snapshot of `useSceneStore.getState()`
and commit a whole replacement `nodesById`/`childrenById`/`rootIds`, so two in
flight at once means the second commit discards the first's nodes. That was
once prevented by arrangement (one queue per transport, and the two bridges
are mutually exclusive), but chat, WebMCP and plugins are all reachable in one
editor tab at the same time.

`runToolCall` is called from `executeToolCall` itself, so chat, both bridges
and the WebMCP surface inherit it without any of them opting in — do **not**
wrap a call site in it again, or the inner call will wait on the queue the
outer one holds. Plugins are the one path that bypasses `executeToolCall`
(`pluginApi.ts`'s `runTool` calls the handler directly, for its own allow-list
and Dev Mode gate), so they call `runToolCall` explicitly.

**Read-only tools are not queued.** `UNSERIALIZED_TOOL_NAMES` lists them, and
anything absent from it is serialized — a new tool is safe by default, since
wrongly serializing a read costs latency while wrongly parallelizing a write
loses work. The list exists because one global queue otherwise couples
transports that share nothing: `get_screenshot` in a backgrounded tab (where
`rAF` never fires) burns its whole timeout, and would stall unrelated traffic
for that window. The timeout starts *inside* the queued task, so a call that
waited still gets its full budget.

`executeToolCall` itself already never
rejects — a throwing handler resolves to a JSON `{"error": "..."}` string —
so a dispatcher failure always surfaces as a normal *outcome*, not a broken
queue.

- **WebSocket bridge** (`src/lib/mcpBridge.ts`, `McpBridge`): connects this
  tab to the backend's `/api/mcp/ws` (started once from `main.tsx` iff
  `VITE_MCP_WS_TOKEN` is set) so external MCP clients reach the editor over
  the network. See `pen-editor-backend/CLAUDE.md`'s "MCP server" section and
  `pen-editor-backend/docs/superpowers/specs/2026-07-23-mcp-server-design.md`
  for the full design.

  **`VITE_MCP_WS_TOKEN` is baked into the public JS bundle at build time —
  local/dev builds only. Never set it on a publicly deployed frontend build:**
  every visitor's tab would get the secret and silently register itself as a
  bridge session that anyone holding the token can drive.

- **Desktop IPC bridge** (`src/lib/desktopMcpBridge.ts`,
  `initDesktopMcpBridge`): registers this tab with the Electron shell's
  loopback MCP endpoint via `window.penDesktop.registerMcpBridge({ protocol,
  tools, onCall })`, guarded so it is a no-op on the web and on desktop builds
  predating this feature. `tools` is the MCP tool-name subset of
  `toolHandlers` (the 7 backend-bridged tools plus the 3 client-side static
  guideline tools), derived from `src/lib/mcpToolNames.ts` — the single
  source also imported by `toolContract.test.ts`'s `BRIDGED_MCP_TOOL_NAMES`/
  `STATIC_MCP_TOOL_NAMES`, so the two can't drift; `protocol` is a single
  integer bumped only when the call envelope itself changes — adding or
  removing a tool does not bump it. `onCall` routes through this bridge's own
  `createToolDispatcher` instance (the same serial-queue dispatch core the
  WebSocket bridge uses), so two overlapping `mcp:call` IPC messages cannot
  interleave scene mutations, and it first checks the call's tool name
  against the advertised `tools` allow-list — refusing anything outside it
  with `"Unknown tool: <name>"` before the call ever reaches
  `executeToolCall`/`toolHandlers` — so a shell bug or mismatched build can
  never reach a tool this bridge doesn't advertise. The resulting promise
  still resolves rather than rejects, matching `executeToolCall`'s contract.

**Only one bridge may be active at a time.** A dev bundle built with
`VITE_MCP_WS_TOKEN` and loaded inside the desktop shell would otherwise start
both — two transports advertising the same tab as their editor session, with
duplicated status reporting and two sockets to keep alive. (Interleaved scene
mutations used to be the headline reason too; `runToolCall` now rules that out
on its own, but the mutual exclusion is still the intended arrangement.)
`main.tsx` resolves this by ordering, not locking: it awaits `initDesktopMcpBridge()` settling before even importing
`mcpBridge.ts`, and `mcpBridge.ts`'s `startMcpBridgeIfConfigured()` checks
`desktopMcpBridge.ts`'s `isDesktopMcpBridgeActive()` and no-ops if the desktop
bridge already registered — the desktop bridge always wins.

Both bridges drive the same `src/store/mcpBridgeStore.ts`
(`off | connecting | connected`), shown as a coloured dot plus label in the
**File → Settings** submenu (`Toolbar.tsx`) — no UI change was needed to
support the desktop path. It is a plain `<div>`, not `DropdownMenuLabel`:
Base UI's label part throws unless wrapped in a `Menu.Group`, which crashes
the whole menu.

### WebMCP (in-page agents)

`src/lib/webmcp/` publishes the editor's agent-facing tools on the page's
model context, so an agent that can run JavaScript in the tab — the Chrome
extension, Playwright, CDP, the Electron shell — reaches them without the
WebSocket or desktop bridge. Started from `App.tsx` (not `main.tsx`), so it
exists only where a document does; `/` must keep the editor's module graph out
of its entry bundle, and this module statically imports all of it.

- **The API is polyfilled** (`polyfill.ts`). No stable browser ships WebMCP
  yet — Chrome 152 exposes neither `document.modelContext` nor
  `navigator.modelContext` — and Electron lags Chrome by definition, so
  waiting for it would mean shipping nothing. The polyfill installs **only**
  when the browser has none, and everything else talks to `getModelContext()`,
  which prefers the native object. When Chrome ships the API the polyfill
  stops installing itself and nothing else changes. It deliberately mirrors
  the native API's awkward parts (arguments as a JSON *string*; a handler's
  error message replaced by a generic "Tool invocation failed") — being nicer
  than Chrome would let client code depend on detail Chrome will never give.
  **It publishes one object under two names** — `navigator.modelContext` and
  `document.modelContext` — because the proposal says `navigator` while the
  Chrome builds that expose the API at all put it on `document`, so an agent
  checks whichever its own reference named and concludes "unsupported" if it
  looks at the other. That is not hypothetical: it is exactly how an external
  agent reported this surface missing. The `document` write is best-effort —
  a failure there is logged and the install still succeeds, since the surface
  already exists and `getModelContext()` finds it — and the two names must
  stay the *same* object, or a caller that registers through one and executes
  through the other gets "Unknown tool".
- **21 tools**, a curated subset of the desktop bridge's
  (`DESKTOP_MCP_TOOL_NAMES`), of which eight write: `batch_design`,
  `set_variables`, `edit_embed_html`, `rename_layers`, the three comment writers
  and `attach_local_repo` (session state). The style readers
  (`get_styles`, `get_text_styles`) are read-only; the
  style writers and the component tools are on `/mcp` and the desktop bridge
  only, never here. Nothing consequential is exposed —
  `publish_to_showcase` in particular is not, and `webmcpContract.test.ts`
  fails if it drifts in.
- **Schemas live in `schemas.ts`** because they must ship in the bundle, which
  makes them a second copy of contracts owned by the backend's zod shapes.
  `__tests__/webmcpContract.test.ts` imports the sibling backend checkout the
  same way `toolContract.test.ts` does and asserts the copy is *tighter*,
  never looser: no property the backend does not declare, nothing required
  the backend does not accept. `batch_design` is the one deliberate
  tightening — the backend shape carries three alias keys for models that emit
  the wrong name, and this surface publishes canonical `operations` alone.
- **A failed tool call comes back as a result, not a rejection.** A rejection
  loses its message — the WebMCP layer replaces it with a generic "Tool
  invocation failed", which the polyfill mirrors on purpose — so tool-level
  failures return `{isError: true, error, ...}` instead, MCP's own convention
  for the split. The handler's other fields ride along, which is what makes
  `batch_design`'s resume point (`completedOperations`, `truncated`) reach a
  caller that needs to continue a long script rather than restart it. Only
  protocol-level problems still throw: an unknown tool, or arguments that are
  not a JSON string.
- **Input is validated at execute time** (`validateInput.ts`, a small
  JSON-Schema subset) and unknown keys are *rejected, not stripped*: a closed
  schema whose runtime quietly accepts extras is a decorative contract. If the
  schemas ever outgrow that subset, replace the validator rather than
  extending it — one that ignores a keyword it does not understand is worse
  than none.
- **The read-only gate is the safety-critical part, and it is two-layered.**
  `sharedViewStore.ts` is explicit that tool handlers mutate the scene stores
  *below* every UI-level guard, so hiding entry points is the only real
  protection — and WebMCP is a new entry point. Mutating tools are therefore
  withheld from registration when the canvas is not editable, **and** refused
  again inside `execute`. Both are needed: registration alone races
  (`/c/:shareId` sets its flag from a parent effect while the editor mounts
  lazily underneath, and editability can change after registration), while
  refusal alone would advertise tools that always fail. Editability is read
  from the app's own rules — `isSharedView` plus `canEditScene(mode)`, the
  latter being what also covers `/app?view`, which never sets the shared-view
  flag. Note what each is worth: `isSharedView` is a real boundary (the
  viewer refuses to leave view mode — `keyboardCommands.ts:209`), while
  `?view` on your own document is a UI mode, not a security control — Escape
  exits it by design, and a synthetic `KeyboardEvent` can do the same. Gating
  on it is honesty about what the page currently is, not a defence.
  **The `startWebMcp()` effect in `App.tsx` is declared after the
  `?view` effect on purpose**: passive effects run in declaration order, so
  registering first would advertise the editing tools a moment before view
  mode is entered.
- **Registration re-runs on every editor mount, and the surface is torn down
  on unmount.** Neither is optional. Forking a shared canvas
  (`SharedCanvasBar`) navigates `/c/:shareId` → `/app` client-side, so a
  result memoized from the read-only mount would leave the forked, editable
  document advertising read-only tools for the rest of the tab session. In the
  other direction, browser Back to the showcase unmounts the editor while the
  tools stay published (nothing can unregister one), so `stopWebMcp()` marks
  the surface unowned and `execute` refuses everything until an editor mounts
  again.
- **On someone else's canvas, reads are narrowed to what the viewer can see**
  (`sharedViewRedaction.ts`). This answers a threat that needs no XSS: on
  `/c/:shareId` the read tools stay published, so anyone who can send a share
  link can write instructions into a document that a stranger's agent will
  read. The rule is provenance — an agent must see what the victim's screen
  can show — so hidden nodes keep only id/type/name (the layers panel shows
  those anyway) and embed source HTML is removed, since it is never
  rendered as text and is the densest hiding place in the format. Redaction is
  marked, never silent, or the agent would describe an embed as empty. **Its
  honest limit: it removes the invisible channels, not the inattentive ones** —
  text that is genuinely drawn, just far from the viewport, still reaches the
  agent, and only refusing to publish the tools at all would change that.
  `untrustedContentHint` does not help here; nothing enforces it.
- **A published tool's name cannot be silently taken over.** `registerTool`
  replaces by name (remounts, hot reload), so `polyfill.ts` requires a claim
  token to replace a name the page already claimed. This is not a defence
  against script that already runs in the page — that script can do worse
  directly — it exists because `getTools()` omits `execute`, which makes a
  substituted tool byte-identical to the real one for the agent, the one party
  with no way to detect it.
- **The context is installed from the entry bundle; the tools arrive later.**
  `installModelContextForEditorRoute()` runs in `main.tsx` (`earlyInstall.ts`),
  route-gated to `/app` and `/c/`, and never on the showcase. Registration
  still happens from `App.tsx`, which is a lazily imported chunk — measured on
  production, that chunk does not begin downloading until *after* the `load`
  event (entry 432-767ms, `load` 1312ms, editor chunk 1311-1656ms), and the
  effect runs later still. An agent that waits for `load` and looks once —
  the default behaviour of every browser-driving agent — used to find no
  model context at all and conclude the page does not support WebMCP. It now
  finds an empty `getTools()`, which means "not yet, ask again". Keep
  `earlyInstall.ts` cheap enough for the entry bundle: `polyfill.ts`'s only
  import is type-only, and nothing here may reach the tool registry or the
  stores.
  **Recipe for an agent author:** poll `getTools()` until it is non-empty
  (a second or two is normal on a cold load) rather than sampling once. There
  is no readiness event, in this implementation or in the native API.
- **The surface announces itself, because nothing else does.** WebMCP is
  passive: a page that publishes tools looks exactly like one that does not,
  so an agent finds them only by already knowing to look — which is the whole
  problem for the audience this surface exists for. Two signals close that,
  aimed at the two ways an agent meets the page.
  **Console** (`announce.ts`): one banner when the context is installed
  (`earlyInstall.ts`) saying the tools are still loading, and one when
  registration finishes, listing them plus a copy-pastable
  `executeTool("name", "{}")` call. Every line carries the literal `[webmcp] `
  prefix on its own — no `%c`, no `console.group`, both of which some
  harnesses fail to unwrap before regex-matching. The method name comes from
  `keyof ModelContextLike`, so renaming it breaks the typecheck instead of
  leaving the snippet quietly wrong. The registered banner is deduplicated on
  the registered+withheld set, since registration re-runs on every mount, and
  the whole body is guarded: `startWebMcp` calls it outside its own `try`, and
  `App.tsx` invokes that as `void startWebMcp()`, so an escaping throw would
  become an unhandled rejection.
  **Static** (`manifest.ts` + `vite/webmcpManifest.ts`): `/webmcp.json`, for
  an agent that only fetched the URL and got an empty SPA shell. It is built
  from `WEBMCP_TOOL_SPECS` and emitted by a Vite plugin rather than committed,
  so it cannot become a third copy of the contract that drifts — which is also
  why `manifest.ts` and everything it imports must stay free of the `@/` alias
  and of DOM globals (`vite.config.ts` is loaded by esbuild with neither), a
  rule `manifest.test.ts` enforces against the module *source*. `index.html`
  points at it with `<link rel="mcp-tools">` plus a `<meta name="webmcp">`;
  both name the editor routes rather than claiming tools exist on the current
  page, because that same HTML also serves the showcase at `/`. Routes in the
  manifest are written under the configured `base` (the Pages build is not at
  the origin root). This used to need two workbox carve-outs — keeping `json`
  out of the precache so the manifest could not go stale, and denylisting
  `/webmcp.json` from the navigation fallback so `page.goto` got the manifest
  rather than the precached SPA shell. Both are gone with the service worker
  (see "No service worker" below): nothing precaches, and the host's
  single-page-application fallback only applies to paths with no real file,
  which `/webmcp.json` is not.
- `webmcp.e2e.json` at the repo root is the expectation manifest — risk class,
  annotations and a safe fixture input per tool. Nothing executes it; it is
  what a person checks a running editor against.
