import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toolHandlers, type ToolHandler } from "@/lib/toolRegistry";
import { sse, textTurn } from "@/test/sseStream";
import { cleanupBrowseAgentTest, setPenDesktop, stubBrowser, stubBrowseOpenSnapshot } from "./helpers";
import { browseAgent } from "../browseAgent";
import { resetCommitCheck } from "../commitCheck";

// The shadow-mode check of irreversible clicks: reported to the backend, never felt by the run.

const SNAPSHOT = {
  snapshotId: "s1",
  url: "https://shop.test/cart",
  title: "Cart",
  elements: [
    { index: 0, tag: "a", label: "Home", ops: ["CLICK"] },
    { index: 1, tag: "button", label: "Place your order", ops: ["CLICK"] },
  ],
};
const ctx = { sessionId: "chat-1", toolCallId: "tc-c" };

let checks: Array<Record<string, unknown>>;
let checkAnswer: () => Response | Promise<Response>;
let restoreHandlers: () => void;
let savedAct: ToolHandler | undefined;
let act: ReturnType<typeof vi.fn<ToolHandler>>;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const actTurn = (index: number, id: string) =>
  sse([
    { type: "start" },
    { type: "start-step" },
    { type: "tool-input-available", toolCallId: id, toolName: "browse_act", input: { action: "click", index, snapshotId: "s1" } },
    { type: "finish-step" },
    { type: "finish" },
  ]);

/** One run whose nested model clicks the given elements, then answers. */
async function runClicking(...indexes: number[]) {
  const turns = [...indexes.map((index, i) => actTurn(index, `c${i}`)), textTurn("All good")];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes("/api/browse/commit-check")) {
        checks.push(JSON.parse(String(init?.body)));
        return checkAnswer();
      }
      return turns.shift() ?? textTurn("All good");
    }),
  );
  return JSON.parse(await browseAgent({ goal: "Find the total", url: "https://shop.test/cart" }, ctx));
}

beforeEach(() => {
  resetCommitCheck();
  checks = [];
  checkAnswer = () => json({ mode: "shadow" });
  setPenDesktop(stubBrowser());
  restoreHandlers = stubBrowseOpenSnapshot();
  toolHandlers.browse_open = vi.fn(async () => JSON.stringify({ url: SNAPSHOT.url, title: SNAPSHOT.title, snapshot: SNAPSHOT }));
  savedAct = toolHandlers.browse_act;
  act = vi.fn<ToolHandler>(async () => JSON.stringify({ ok: true, changed: true }));
  toolHandlers.browse_act = act;
});

afterEach(() => {
  cleanupBrowseAgentTest(restoreHandlers);
  if (savedAct) toolHandlers.browse_act = savedAct;
});

describe("browse_agent commit check (shadow mode)", () => {
  it("reports a commit-like click with the goal, the label and the page", async () => {
    expect(await runClicking(1)).toMatchObject({ status: "done" });
    expect(checks).toEqual([{ goal: "Find the total", url: SNAPSHOT.url, title: "Cart", label: "Place your order" }]);
    expect(act).toHaveBeenCalledTimes(1);
  });

  it("sends nothing for a harmless click", async () => {
    await runClicking(0);
    expect(checks).toEqual([]);
  });

  it("does not wait for the answer and does not change the run", async () => {
    checkAnswer = () => new Promise<Response>(() => {});
    expect(await runClicking(1)).toMatchObject({ status: "done" });
    expect(act).toHaveBeenCalledTimes(1);
  });

  it("ignores a failed request", async () => {
    checkAnswer = () => Promise.reject(new Error("offline"));
    expect(await runClicking(1)).toMatchObject({ status: "done" });
  });

  it.each([
    ["disabled", () => json({ disabled: true })],
    ["missing (an older backend)", () => json({}, 404)],
  ])("stops asking when the check is %s", async (_name, answer) => {
    checkAnswer = answer;
    await runClicking(1);
    await vi.waitFor(() => expect(checks).toHaveLength(1));
    await runClicking(1);
    expect(checks).toHaveLength(1);
  });
});
