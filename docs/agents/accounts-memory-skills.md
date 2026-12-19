# Accounts, agent memory, user skills

Moved from CLAUDE.md. Reference notes for agents; check against the code before relying on a detail.

### Accounts (Better Auth)

Optional sign-in (Google / email link / password); anonymous use is unchanged. Backend contract: Better Auth at `<backend>/api/auth`, `GET /api/auth-config` -> `{enabled, appOrigin?, google, emailEnabled}` (accounts count as enabled ONLY when `enabled` and `appOrigin` equals `window.location.origin`, trailing slash ignored; any other host serving this build, or a backend without `appOrigin`, behaves as `enabled:false`), `POST /api/account/claim-anon`.

- **Client**: `src/lib/auth/authClient.ts` (`better-auth/react` + `magicLinkClient`, `apiKeyClient` from `@better-auth/api-key/client`, `oauthProviderClient` from `@better-auth/oauth-provider/client`). Pin these to the backend's Better Auth version. The auth client chunk is lazy: `AuthMenu` / `AuthBootstrap` fetch `/api/auth-config` first and render nothing (never load the client) when accounts are off or the request fails.
- **Credentials rule**: every backend call goes through `apiFetch(path)` / `apiFetchUrl(url)` in `src/lib/apiBase.ts` (they set `credentials: "include"` ONLY after `loadAuthConfig()` resolved `enabled:true` — module flag in `apiBase.ts`; before that, or when accounts are off, no credentials); the chat transport resolves it the same way. The auth client always includes (it loads only when enabled). Never write `fetch(resolveApiUrl(...))` — `authPlumbing.test.ts` scans `src/` and fails on it.
- **Identity**: `src/lib/auth/authState.ts` mirrors the session (written by `SessionSync`). Request bodies/queries use `getRequestUserId()` / `requestUserIdParam()` (omitted while signed in; never MINTS an anon id while accounts are on and the session is unresolved — `peekActorId()` for analytics), never `getUserId()` directly; `getUserId()` stays the single owner of `pen.userId` (with `peekUserId`/`clearUserId`). First sign-in with a stored anon id -> `claimAnonymousData()` -> clear on 200/409 -> reload skills.
- **Routes** (lazy, `AppRouter.tsx`): `/sign-in` (`?next=` restricted by `safeNext`, `?error=`, `?token=` reset), `/consent` (OAuth query forwarded by the plugin; needs a session), `/account` (API keys, connected agents). Entry points: `AuthMenu` in the editor `Toolbar` and the showcase header.
- **MCP bridge cookie mode**: `useSessionMcpBridge` (mounted in `App`) connects `/api/mcp/ws` without a token while signed in; token and desktop bridges keep precedence. The bridge sends `{type:"focus"}` on tab focus/visible in both modes. On every (re)connect it first sends `{type:"hello",capabilities:["ack"]}`. A `tool_call` with `ack:true` is answered with `{type:"ack",id}` and HELD (not executed) until `{type:"go",id}` arrives; `{type:"cancel",id}` or 30 s without `go` drops it. A `tool_call` without `ack` executes immediately (old backends never set it), so never ack unprompted: an old backend rejects the call on an unknown `ack` reply.
- **Desktop sign-in** (spec: `pen-editor-backend/docs/superpowers/specs/2026-10-20-desktop-sign-in-design.md`): the desktop shell exposes optional `window.penDesktop.auth` / `window.penAgentPanel.auth` (`signIn()`, `onToken(cb)`), read through `desktopAuth()` (`src/lib/auth/desktopAuth.ts`). `/auth/desktop` (`DesktopAuthPage`, lazy, no editor imports, skipped by `startBridges`) is the system-browser half: it validates `state`/`challenge` (`^[A-Za-z0-9_-]{43}$`, remembered in `localStorage` `pen.desktopAuth.pending` for 10 min), sends a signed-out visitor to `/sign-in?next=/auth/desktop?...`, and signed in shows a confirmation ("Sign in to Sideform Desktop as <email>?", Continue/Cancel). **There is no automatic hand-off**: any page can open this URL with its own challenge, so only a click POSTs `/api/account/desktop-token` and sets `sideform://auth?token=&state=`. `SessionBridge` (mounted by `AuthBootstrap` on every route, `/agent` included) receives `{token, verifier}` in the shell, POSTs `/api/account/desktop-exchange`, toasts the result (sonner), refetches this view's session with `authClient.$store.notify("$sessionSignal")` and tells the other views by posting `{event:"session",data:{trigger:"getSession"}}` on Better Auth's own `getGlobalBroadcastChannel()` (localStorage `better-auth.message`; its session manager refetches on it; no custom channel; no reload: canvases are in-memory). Inside the shell `AuthMenu`'s Sign in button calls `signIn()`, and `/sign-in` shows only "Continue in browser".
- Test doubles: `src/test/authMocks.ts` (mock client/session, `stubAuthConfig`).

### The agent's self-improvement, seen from the frontend

The backend (v0.38.0+) lets the design agent keep per-user memory and write its
own skills. Everything here is the *visibility* half of that: the rule is that
the agent never changes itself invisibly. All of it is inert when the backend
has `MEMORY_ENABLED` / `SELF_SKILLS_ENABLED` off — the tools simply never
appear in a turn and the activity endpoint returns nothing.

- **`src/lib/userId.ts`** — `pen.userId`, an anonymous id generated once and
  kept in `localStorage`, sent in every `/api/chat` body by `useDesignChat`.
  It is what the backend scopes **memory** to. Not an account: another browser
  or a cleared storage is a different identity with empty memory. Learned
  **skills are global**, not scoped to it — a difference that surprises people.
- **In-turn rows** (`MessageList.tsx` -> `MemoryActivityRow`, which replaced
  `MemoryToolIndicator` / `SkillToolIndicator`). `memory` and `skill_manage`
  are backend-executed, so they arrive as ordinary tool parts. **Neither ever
  throws**: a refused write (over capacity, ambiguous match, circuit breaker, a
  guard rejection) comes back as normal output carrying `ok: false`. So a row is
  rendered *only* for a parsed, genuine success — anything else must fall
  through to `ToolCallIndicator`, which shows the output and therefore the
  error. Parse defensively; the output may be a JSON string, an object, or a
  shape nobody anticipated. The row is English ("Memory updated", brain icon),
  collapsed by default, with a chevron like `ToolCallIndicator`; expanded, it
  lists WHAT changed. In-turn details come from the tool INPUT
  (`memoryChangesFromInput`: `target` + `operations[{action, content, old_text}]`;
  for `skill_manage`: action, name, description, old_string, new_string,
  absorbed_into). All change shapes and their English line texts live in the
  pure `src/lib/memoryActivity.ts` (`ChangeDetail`, `formatChange`), shared with
  the background path. No details (older backend, or input we could not read)
  means no chevron, just the label.
- **`useAgentActivityNotes`** — the background review runs server-side *after*
  the stream closes, so the model cannot mention it. This schedules two delayed
  checks of `GET /api/memory/activity` per finished turn and records a note when
  a `background_review` event of subsystem `memory` **or** `skill` was written
  (FIR-71, which kept memory writes silent, is reversed: they are shown). Each
  event may carry `detail` (`{kind:"memory", target, operations[]}` or
  `{kind:"skill", action, name, ...}`); the note's `changes: ChangeDetail[]`
  is built from them (`changesFromEventDetail`); memory detail may carry
  `moreOperations` (operations beyond the backend's 10, cut), shown as a last
  line "…and N more changes" for that event. A skill patch with an empty
  `new_string` is a deletion ("removed <old>"), a new string alone is an
  addition. An event without `detail` still triggers the row but adds no line.
  A duplicate memory add (a backend no-op) is still listed. In-turn
  "Forgot/Updated" lines show the model's `old_text` match string, not the full
  stored entry. It reads by **event-id cursor**
  kept in `localStorage`, never a timestamp — the endpoint filters on Postgres
  `created_at`, so a browser clock a few minutes off would silently suppress or
  repeat every note. A baseline against a server with no rows records a zero
  cursor: "checked, saw nothing" has to be distinguishable from "never checked",
  or the very first review is swallowed. The note (`ChatActivityNote`:
  `{ id, changesByEvent?, afterMessageId | turnMessageId }`) is **UI-only**:
  it lives in `chatStore.activityNotes[chatId]`
  (in-memory, like the chats and their messages, so it does not survive a
  reload), is **never added to the AI SDK `messages`** (that would reach the
  backend and break the model's history and prompt caching), and `MessageList`
  renders it as the same `MemoryActivityRow` inside the anchored assistant
  message (nothing if that message was rolled back). `afterMessageId` is the
  last assistant message when the turn finished (read once, when the checks are
  scheduled) — not at detection time, or a message sent during the 20-60s wait
  would carry the row, possibly the user's own bubble.
  The note id is stable per turn/event and `addActivityNote` finds it across all
  chats. A repeat of a known id **merges** instead of being dropped: new changes
  are merged per EVENT: `changesByEvent` is keyed by `String(eventId)` (or
  `noid:<its own content>` for an event without a numeric id), the merge is a
  union by key and existing keys win. An event seen twice is listed once, but a
  later event with identical text (add X, remove X, add X) is its own entry. The
  row lists the values flattened (`noteChangeList`: numeric ids ascending, then
  id-less ones). So the 20s and 60s checks, and several mounted chats, give one row
  whose list is the union. Separate browser tabs have separate stores and can
  each show it. **Anchoring:** newer
  backends put `chatId` (the chat's id = `sessionId`) and `messageId` (the
  USER message that started the reviewed turn) on each event. Events
  are grouped per (chatId, messageId); one note `{ id, turnMessageId }` per
  group goes to *that* chat's list (whichever chat scheduled the check). Its id
  is the turn (`memory-activity-turn-["chatId","messageId"]`), so writes of one
  turn seen by the 20s and the 60s checks still give one row. A chatId this tab
  does not hold (closed, or open in another browser tab) is skipped: the shared
  cursor still advances, so that row is lost rather than shown in the wrong
  chat. `MessageList` renders it under the last
  assistant message between that user message and the next one (nothing if the
  message was rolled back or has no reply). So a late review stays under the
  turn it reviewed. Events without both fields (older backend) fall back to
  `{ id, afterMessageId }` in the scheduling chat, anchored at turn end as
  above; `ChatActivityNote` has exactly one of the two anchors.

### User-authored skills (the Skills page)

Three kinds of skill now exist and they are easy to confuse. **Curated** skills
are git-owned Markdown in the backend repo, read-only, listed by
`GET /api/skills`. **Learned** skills are the ones the agent writes for itself
(the section above) and have no frontend surface at all. **User** skills are the
Figma-style custom ones the user writes, uploads as a `.md`, or has the agent
draft — Postgres rows behind `/api/user-skills`, scoped to the same anonymous
`pen.userId` as memory, and the only kind the editor can create or edit.

- **`src/lib/userSkills.ts`** — the typed client, plus frontmatter parse and
  serialize for upload/export. Every function returns an `ApiResult` union and
  **never throws**, the same contract as `showcasePublish.ts`; the base URL
  comes from `resolveApiUrl` (`apiBase.ts`), never a hardcoded `/api`.
- **`src/store/userSkillStore.ts`** — modeled on `pluginStore.ts`: lazy
  idempotent `ensureHydrated` with a shared in-flight promise, write-through
  mutators, failures in `error` rather than exceptions. Two invariants worth
  keeping: an `error` status must **not** short-circuit hydration (a single
  failed request has to stay retryable — only success settles it), and
  `pendingUpdates` gates a skill's row while a write is in flight, or a
  double-clicked enable switch resolves out of order and leaves the toggle
  lying about state.
- **`available: false`** (the backend has no user-skills store configured) is
  not an error — it renders as "the feature is off here", distinct from a
  request that failed, which offers a Retry. Both live in `SkillsManager.tsx`,
  rendered by `SkillsPage.tsx` (a page inside the chat panel: it replaces the
  chat list / open-chat header while shown, not a modal) and by Settings →
  Skills (`mode="embedded"`, mounted only once `useIdentityKey()` resolved).
  Because Settings is another document, every successful write posts on
  `BroadcastChannel("pen.userSkills")` and hydrated stores elsewhere run a
  silent `refreshFromRemote()` (keeps state on failure, drops a result that a
  local write overtook).
- **`SlashCommandMenu.tsx`** merges the user's *enabled* skills under "Your
  skills" alongside the hardcoded built-ins, so `/my-skill` is discoverable
  where every other skill already was. Only user skills are slash-invocable;
  the panel's built-in list is display-only.
