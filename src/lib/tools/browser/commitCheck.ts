import { createCommitObserver, type CommitCandidate, type CommitObserver } from "@sideform/browser-agent/agent/session";
import { apiFetch, resolveApiUrl } from "@/lib/apiBase";

/**
 * Shadow mode of the irreversible-click check. When browse_act is about to use a
 * control with a commit-like label (buy, send, delete, publish...), the backend asks
 * a decision model if the goal asks for that step and LOGS the answer
 * (pen-editor-backend src/routes/browseCommitCheck.ts). The request is not awaited
 * and its answer carries no verdict, so it cannot block, change or delay a run.
 */

/** One run may ask this many times: a loop on one button must not flood the log. */
const MAX_CHECKS_PER_RUN = 20;
const REQUEST_TIMEOUT_MS = 12_000;
/** The backend said the check is off, or has no such route: do not ask again for this long. */
const OFF_TTL_MS = 10 * 60_000;

const offUntil = new Map<string, number>();

/** Exported for tests. */
export function resetCommitCheck(): void {
  offUntil.clear();
}

async function send(goal: string, candidate: CommitCandidate): Promise<void> {
  const base = resolveApiUrl("");
  if ((offUntil.get(base) ?? 0) > Date.now()) return;
  try {
    const res = await apiFetch("/api/browse/commit-check", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        goal: goal.slice(0, 8000),
        url: candidate.url.slice(0, 8000),
        title: candidate.title.slice(0, 1024),
        label: candidate.label.slice(0, 1024),
        ...(candidate.enterField !== undefined ? { enterField: candidate.enterField.slice(0, 1024) } : {}),
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const missing = res.status === 404 || res.status === 405 || res.status === 501;
    const disabled = res.ok && ((await res.json()) as { disabled?: unknown } | null)?.disabled === true;
    if (missing || disabled) offUntil.set(base, Date.now() + OFF_TTL_MS);
  } catch {
    // Shadow mode: a lost sample is not an error of the run.
  }
}

export function createShadowCommitCheck(goal: string): CommitObserver {
  let sent = 0;
  return createCommitObserver((candidate) => {
    if (sent >= MAX_CHECKS_PER_RUN) return;
    sent++;
    void send(goal, candidate);
  });
}
