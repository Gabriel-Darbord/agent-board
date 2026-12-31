import assert from "node:assert/strict";
import { test } from "node:test";
import { cardStatus } from "../src/dispatcher.ts";
import { type House, isPosting, rulesFor, toPost } from "../src/prompts.ts";
import type { CardRecord, Column } from "../src/types.ts";
import { at, CHANGES, DONE, fakes, PASS, RESET } from "./fakes.ts";

const columns = (f: ReturnType<typeof fakes>) => f.cards.map((c) => c.column);

test("a limit stops the queue instead of draining it, and the card follows its thread after the reset", async () => {
  const f = fakes();
  for (let n = 1; n <= 6; n++) f.card(n, "accounts: codex");
  await f.tick();
  assert.deepEqual(columns(f), ["Working", "Working", "Ready", "Ready", "Ready", "Ready"]);
  for (const t of f.threads.values()) f.limit(t, "codex-1");
  for (let i = 0; i < 5; i++) await f.tick();
  assert.deepEqual(columns(f), ["Limited", "Limited", "Ready", "Ready", "Ready", "Ready"]);
  assert.equal(f.started.length, 2);

  f.clock.now = at(RESET);
  f.resume(f.titled("#1"));
  await f.tick();
  assert.equal(f.column(1), "Working");
  f.finish(f.titled("#1"), "card-result", DONE);
  await f.tick();
  assert.equal(f.titled("Review of #1").status, "running");
  assert.equal(f.sent.length, 0, "T3 restarted it, so the dispatcher said nothing");
});

test("restarts a thread T3 left stopped after the reset, but not every minute", async () => {
  const f = fakes();
  f.card(1, "accounts: codex");
  await f.tick();
  f.limit(f.titled("#1"), "codex-1");
  await f.tick();
  f.clock.now = at(RESET);
  await f.tick(5);
  assert.equal(f.sent.length, 0);
  await f.tick(10);
  assert.equal(f.sent.length, 1);
  // It fails again at once, and T3 gives no reset time.
  Object.assign(f.titled("#1"), { status: "failed", errorClass: "usage_limit", limitResetAt: null });
  const limit = () => {
    if (f.titled("#1").status === "running") Object.assign(f.titled("#1"), { status: "failed", errorClass: "usage_limit", limitResetAt: null });
  };
  for (let i = 0; i < 10; i++) await f.tick();
  assert.equal(f.sent.length, 1);
  assert.equal(f.column(1), "Limited");
  await f.tick(30);
  assert.equal(f.sent.length, 2);
  for (let i = 0; i < 3 * 60; i++) {
    limit();
    await f.tick(1);
  }
  assert.ok(f.sent.length <= 5, `${f.sent.length} attempts`);
  assert.equal(f.comments.length, 1, "and it is told");
});

test("a thread goes on when its account is refilled before the reset, each time", async () => {
  const f = fakes();
  f.card(1, "accounts: codex");
  await f.tick();
  const windows = f.usage.get("codex-1")!;
  const reads = async (usedPercent: number) => {
    windows[0] = { ...windows[0]!, usedPercent };
    await f.tick(1);
  };
  f.limit(f.titled("#1"), "codex-1");
  await reads(97);
  assert.equal(f.sent.length, 0, "a reading from just before the limit is no refill");
  await reads(100);
  f.usage.delete("codex-1");
  await f.tick(1);
  assert.equal(f.sent.length, 0, "and neither is no reading");
  f.usage.set("codex-1", windows);
  await reads(0);
  assert.equal(f.sent.length, 1);
  await f.tick(1);
  assert.equal(f.column(1), "Working");
  // Again at the limit soon after, and refilled again.
  f.limit(f.titled("#1"), "codex-1");
  await reads(3);
  assert.equal(f.sent.length, 1);
  await reads(100);
  assert.equal(f.column(1), "Limited");
  await reads(3);
  assert.equal(f.sent.length, 2);
});

test("a refill that no reading at the limit came before is seen, and believed once", async () => {
  const f = fakes();
  f.card(1, "accounts: codex");
  await f.tick();
  const reads = (usedPercent: number) => {
    f.usage.set("codex-1", f.usage.get("codex-1")!.map((w) => ({ ...w, usedPercent, checkedAt: new Date(f.clock.now).toISOString() })));
  };
  const limit = () => {
    f.limit(f.titled("#1"), "codex-1");
    f.titled("#1").updatedAt = new Date(f.clock.now).toISOString();
  };
  reads(5);
  limit();
  f.usage.get("codex-1")![0]!.usedPercent = 5;
  await f.tick(1);
  assert.equal(f.sent.length, 0, "a reading from before the limit is no refill");
  reads(80);
  await f.tick(1);
  assert.equal(f.sent.length, 0, "nor is one that shows much use");
  reads(0);
  await f.tick(1);
  assert.equal(f.sent.length, 1);
  // The limit was another one, which no reading shows.
  for (let i = 0; i < 60; i++) {
    limit();
    f.clock.now += 1000;
    reads(0);
    await f.tick(1);
  }
  assert.equal(f.sent.length, 1);
});

test("the usage of each account is read again, more often at a limit", async () => {
  const f = fakes();
  const readings = (instance: string) => f.refreshed.filter((r) => r === instance).length;
  f.card(1, "accounts: codex");
  await f.pass(1);
  assert.deepEqual([readings("claude-1"), readings("codex-1")], [1, 1]);
  await f.pass(30);
  assert.deepEqual([readings("claude-1"), readings("codex-1")], [4, 4]);
  // T3's last reading is older than the limit: the thread tells.
  f.limit(f.titled("#1"), "codex-1");
  f.usage.get("codex-1")![0]!.usedPercent = 80;
  await f.pass(2);
  assert.equal(readings("codex-1"), 5);
  f.usage.get("codex-1")![0]!.usedPercent = 100;
  await f.pass(10);
  assert.equal(readings("codex-1"), 10);
  f.usage.get("codex-1")![0]!.usedPercent = 0;
  await f.pass(2);
  assert.equal(f.column(1), "Working");
  const before = readings("codex-1");
  await f.pass(10);
  assert.equal(readings("codex-1"), before + 1);
});

test("the usage of an account at a limit is read more often without a card on it too", async () => {
  const f = fakes();
  f.usage.get("codex-1")![0]!.usedPercent = 100;
  await f.pass(10);
  assert.deepEqual(["claude-1", "codex-1"].map((i) => f.refreshed.filter((r) => r === i).length), [1, 5]);
});

test("usage that cannot be read again is told once, and stops nothing", async () => {
  const f = fakes();
  f.trouble.refresh = true;
  f.usage.get("codex-1")![0]!.usedPercent = 100;
  f.card(1, "accounts: claude");
  await f.pass(10);
  assert.equal(f.column(1), "Working");
  assert.equal(f.lines.filter((l) => l.includes("usage of codex was not read again")).length, 1);
});

test("a turn Claude holds open at the limit shows as Limited, then as Working", async () => {
  const f = fakes();
  f.card(1, "accounts: claude");
  await f.tick();
  f.usage.get("claude-1")![0]!.usedPercent = 100;
  await f.pass(4 * 60);
  assert.equal(f.column(1), "Limited");
  f.clock.now = at(RESET);
  await f.tick();
  assert.equal(f.column(1), "Working");
  assert.equal(f.comments.length, 0, "the hours it waited are not a sign of trouble");
});

test("two open cards with the same subject get two branches", async () => {
  const f = fakes();
  f.card(1);
  f.card(2);
  for (const c of f.cards) c.title = `Project ${c.number}: Say why it failed`;
  await f.tick();
  assert.deepEqual(f.started.map((s) => s.branch).sort(), ["say-why-it-failed-1", "say-why-it-failed-2"]);
});

test("work, review by the other provider, fixes, second review, then ready to merge", async () => {
  const f = fakes();
  f.card(1);
  await f.tick();
  assert.equal(f.started[0]!.instance, "claude-1", "its week ends first");
  f.finish(f.titled("#1"), "card-result", DONE);
  await f.tick();
  assert.deepEqual({ ...f.started[1], message: "" }, { title: "Review of #1: Card 1", instance: "codex-1", base: "tip of card-1", branch: "card-1-review", message: "" });
  f.finish(f.titled("Review of #1"), "card-review", CHANGES);
  await f.tick();
  assert.equal(f.sent[0]!.thread, f.titled("#1").id);
  assert.match(f.sent[0]!.message, /breaks on empty/);
  f.finish(f.titled("#1"), "card-result", DONE);
  await f.tick();
  assert.equal(f.sent[1]!.thread, f.titled("Review of #1").id);
  f.finish(f.titled("Review of #1"), "card-review", PASS);
  await f.tick();
  assert.equal(f.column(1), "To merge");
  assert.equal(f.comments.length, 4);
});

test("a review that still finds problems after the last round goes to a person", async () => {
  const f = fakes((c) => (c.reviewRounds = 1));
  f.card(1);
  await f.tick();
  for (let i = 0; i < 2; i++) {
    f.finish(f.titled("#1"), "card-result", DONE);
    await f.tick();
    f.finish(f.titled("Review of #1"), "card-review", CHANGES);
    await f.tick();
  }
  assert.equal(f.column(1), "Needs you");
});

test("the author's provider reviews when the other one is at a limit", async () => {
  const f = fakes();
  f.card(1, "accounts: claude");
  await f.tick();
  f.usage.get("codex-1")![0]!.usedPercent = 100;
  f.finish(f.titled("#1"), "card-result", DONE);
  await f.tick();
  assert.equal(f.started[1]!.instance, "claude-1");
  assert.equal(f.column(1), "Working");
});

test("a review waits for the reset when every account is at a limit", async () => {
  const f = fakes();
  f.card(1, "accounts: claude");
  await f.tick();
  for (const account of ["codex-1", "claude-1"]) f.usage.get(account)![0]!.usedPercent = 100;
  f.finish(f.titled("#1"), "card-result", DONE);
  await f.pass(2);
  assert.equal(f.column(1), "Limited");
  assert.equal(f.comments.length, 1);
  f.clock.now = at(RESET);
  await f.tick();
  assert.equal(f.started[1]!.instance, "codex-1");
});

test("a second review goes to another account when the first reviewer is at a limit, once a slot is free", async () => {
  const f = fakes();
  f.card(1, "accounts: claude");
  await f.tick();
  await answer(f, "#1", "card-result", DONE);
  await answer(f, "Review", "card-review", CHANGES);
  f.usage.get("codex-1")![0]!.usedPercent = 100;
  f.card(2, "accounts: claude");
  f.tips.set("card-1", "fixed");
  f.config.maxThreads = 0;
  await answer(f, "#1", "card-result", DONE);
  assert.equal(f.started.length, 2, "no slot, so the first reviewer is kept");
  assert.equal(f.column(1), "Working", "it waits for no reset");
  f.config.paused = true;
  f.config.maxThreads = 4;
  await f.tick();
  assert.equal(f.started.length, 2, "nor does another start while the board is paused");
  assert.equal(f.settled.length, 0, "and the first one is kept");
  f.config.paused = false;
  await f.tick();
  assert.deepEqual(f.started.slice(2).map((s) => [s.title, s.instance]), [["Review of #1: Card 1", "claude-1"]]);
  assert.match(f.started[2]!.message, /This is not the first review/);
  assert.match(f.started[2]!.message, /breaks on empty[^]*The author answered:\s+Did it/);
  assert.ok(f.settled.includes("Review of #1: Card 1"));
  f.clock.now = at(RESET);
  await f.pass(3);
  assert.equal(f.sent.length, 1, "the first reviewer is not written to");
});

/** Card 1 with a review of codex under way, and codex then at its limit. */
async function underReview(when: (f: ReturnType<typeof fakes>) => Promise<void> | void, change?: Parameters<typeof fakes>[0]) {
  const f = fakes(change);
  f.card(1, "accounts: claude");
  await f.tick();
  await answer(f, "#1", "card-result", DONE);
  await when(f);
  f.usage.get("codex-1")![0]!.usedPercent = 100;
  return f;
}

test("a review a person puts back in Ready keeps its reviewer, who alone has its findings", async () => {
  const f = await underReview(async (f) => {
    f.cards[0]!.column = "Ideas";
    await f.tick(5);
    f.finish(f.titled("Review"), "card-review", CHANGES);
    await f.tick();
  });
  f.cards[0]!.column = "Ready";
  await f.pass(5);
  assert.equal(f.started.length, 2);
  f.clock.now = at(RESET);
  await f.tick();
  assert.equal(f.sent.at(-1)!.thread, f.titled("Review").id);
});

test("a reviewer whose thread a person went on with is not replaced", async () => {
  const f = await underReview((f) => answer(f, "Review", "card-review", CHANGES));
  f.tips.set("card-1", "fixed");
  f.resume(f.titled("Review"));
  await answer(f, "#1", "card-result", DONE);
  await f.pass(3);
  assert.equal(f.started.length, 2);
});

test("a review that could not start on an account now at its limit starts on another", async () => {
  const f = fakes();
  f.card(1, "accounts: claude");
  await f.tick();
  f.trouble.start = "before";
  await answer(f, "#1", "card-result", DONE);
  f.trouble.start = null;
  f.usage.get("codex-1")![0]!.usedPercent = 100;
  await f.pass(8);
  assert.deepEqual(f.started.slice(1).map((s) => s.instance), ["claude-1"]);
});

test("a review put back in Ready and a new card do not share one slot", async () => {
  const f = await underReview(
    async (f) => {
      Object.assign(f.titled("Review"), { status: "interrupted", stopRequested: true });
      await f.tick();
    },
    (c) => (c.accounts.codex!.slots = 1),
  );
  f.usage.get("codex-1")![0]!.usedPercent = 0;
  assert.equal(f.column(1), "Needs you");
  f.cards[0]!.column = "Ready";
  f.card(2, "accounts: codex");
  await f.tick(5);
  assert.equal([...f.threads.values()].filter((t) => t.status === "running").length, 1);
  assert.equal(f.column(2), "Ready");
});

test("a start whose answer was lost is found again, not repeated", async () => {
  const f = fakes();
  f.card(1);
  f.trouble.start = "after";
  await f.tick();
  assert.equal(f.records()[0]!.threadId, null);
  f.trouble.start = null;
  f.restart();
  await f.tick();
  assert.equal(f.started.length, 1);
  assert.equal(f.records()[0]!.threadId, "t1");
  assert.equal(f.column(1), "Working");
});

test("a message whose answer was lost is not sent twice", async () => {
  const f = fakes();
  f.card(1);
  await f.tick();
  f.finish(f.titled("#1"), "other", {});
  f.trouble.send = "after";
  await f.tick();
  f.trouble.send = null;
  f.restart();
  await f.pass(6);
  assert.equal(f.sent.length, 1);
  assert.equal(f.records()[0]!.pending, null);
  assert.equal(f.column(1), "Working");
});

test("a T3 that starts nothing, or prepares no worktree, holds the queue instead of draining it", async () => {
  for (const what of ["start", "worktree"] as const) {
    const f = fakes();
    for (let n = 1; n <= 8; n++) f.card(n, "accounts: claude");
    if (what === "start") f.trouble.start = "before";
    const breakIt = () => {
      for (const t of f.threads.values()) if (what === "worktree" && t.status === "running") Object.assign(t, { status: "failed", errorClass: "validation_error", error: "T3 said no", worktree: null });
    };
    for (let i = 0; i < 5 * 60; i++) {
      await f.tick(1);
      breakIt();
    }
    assert.deepEqual(columns(f), ["Needs you", ...Array(7).fill("Ready")], what);
    assert.equal(f.comments.length, 1);
    assert.match(f.comments[0]!.text, /T3 said no/);
    assert.ok(f.threads.size <= 7, `${f.threads.size} threads`);
    f.trouble.start = null;
    const before = f.started.length;
    f.cards[0]!.column = "Ready";
    await f.tick();
    assert.equal(f.column(1), "Working", "Ready tries at once");
    assert.equal(f.started.length, before + 1);
    f.finish([...f.threads.values()].at(-1)!, "card-result", DONE);
    await f.tick();
    assert.equal(f.started.length, before + 3, "its review and the next card");
  }
});

test("a blocked card keeps its thread and goes on from it once back in Ready", async () => {
  const f = fakes();
  f.card(1);
  await f.tick();
  f.finish(f.titled("#1"), "card-result", { status: "blocked", summary: "Which licence?" });
  await f.tick();
  assert.equal(f.column(1), "Needs you");
  await f.tick();
  assert.equal(f.sent.length, 0);
  f.cards[0]!.column = "Ready";
  await f.tick();
  assert.equal(f.started.length, 1);
  assert.match(f.sent[0]!.message, /put back to Ready/);
  assert.equal(f.column(1), "Working");
});

test("work that is not committed is sent back, and only so many times", async () => {
  const f = fakes();
  f.card(1);
  await f.tick();
  f.problems.set("/w/t1", "Your worktree has changes that are not committed");
  for (let i = 0; i < 3; i++) {
    f.finish(f.titled("#1"), "card-result", DONE);
    await f.tick();
  }
  assert.equal(f.sent.length, 2);
  assert.equal(f.column(1), "Needs you");
});

test("an agent that dies is restarted later and later, and says so, without giving up its slot", async () => {
  const f = fakes();
  for (let n = 1; n <= 5; n++) f.card(n, "accounts: claude");
  const die = () => {
    if (f.titled("#1").status === "running") Object.assign(f.titled("#1"), { status: "failed", errorClass: "provider_error", error: "529 overloaded" });
  };
  await f.tick();
  for (let i = 0; i < 10 * 60; i++) {
    die();
    await f.tick(1);
  }
  assert.equal(f.started.length, 1, "a night without the provider starts no other card");
  assert.ok(f.sent.length >= 8 && f.sent.length <= 12, `${f.sent.length} attempts in ten hours`);
  assert.equal(f.column(1), "Needs you");
  assert.equal(f.comments.length, 1);
  await f.pass(61);
  assert.equal(f.titled("#1").status, "running");
  assert.equal(f.column(1), "Working");
  for (let i = 0; i < 24 * 60; i++) {
    die();
    await f.tick(1);
  }
  assert.equal(f.started.length, 2, "after a day, it leaves its place");
});

test("a question shows as Needs you and clears once answered; background work is waited for", async () => {
  const f = fakes();
  f.card(1);
  await f.tick();
  f.titled("#1").asks = true;
  await f.tick();
  assert.equal(f.column(1), "Needs you");
  f.titled("#1").asks = false;
  f.titled("#1").status = "completed";
  f.titled("#1").waits = true;
  await f.tick();
  assert.equal(f.column(1), "Working");
  assert.equal(f.sent.length, 0);
});

test("a GitHub that takes no writes delays what is said, never the work", async () => {
  const f = fakes();
  f.card(1);
  await f.tick();
  Object.assign(f.trouble, { comment: "before", move: Infinity });
  f.finish(f.titled("#1"), "card-result", DONE);
  await f.pass(60);
  assert.equal(f.started.length, 2, "the review runs");
  f.finish(f.titled("Review"), "card-review", PASS);
  await f.pass(60);
  assert.equal(f.comments.length, 0);
  Object.assign(f.trouble, { comment: null, move: 0 });
  f.restart();
  await f.pass(61);
  assert.deepEqual(f.comments.map((c) => /^\*\*(\w+)/.exec(c.text)![1]), ["Work", "Review"]);
  assert.equal(f.column(1), "To merge");
});

test("a comment posted by a call that seemed to fail is not posted again", async () => {
  const f = fakes();
  f.card(1, "acounts: claude");
  f.trouble.comment = "after";
  await f.pass(60);
  assert.equal(f.comments.length, 1);
  assert.equal(f.column(1), "Needs you");
});

test("dependencies, shared files, slots, the reserve and a pause each hold a card, and say so", async () => {
  const f = fakes((c) => (c.accounts.claude!.slots = 3));
  f.card(1, "accounts: claude\ntouches: src/a");
  f.card(2, "accounts: claude\ndepends: #1");
  f.card(3, "accounts: claude\ntouches: src/a/b.ts");
  f.card(4, "accounts: claude\ntouches: src/ab");
  await f.tick();
  assert.deepEqual(columns(f), ["Working", "Ready", "Ready", "Working"]);
  assert.match(f.dispatcher.waiting.get(2)!, /waits for #1/);
  assert.match(f.dispatcher.waiting.get(3)!, /same files/);
  f.cards[0]!.open = false;
  f.usage.get("claude-1")![1]!.usedPercent = 90;
  await f.tick();
  assert.equal(f.column(1), "Done");
  assert.match(f.dispatcher.waiting.get(2)!, /weekly limit 90% used/);
  f.usage.get("claude-1")![1]!.usedPercent = 20;
  f.config.paused = true;
  await f.tick();
  assert.match(f.dispatcher.waiting.get(2)!, /paused/);
  f.config.paused = false;
  await f.tick();
  assert.equal(f.column(2), "Working");
});

test("a card that cannot be read goes back with the reason", async () => {
  const f = fakes();
  f.card(1, "acounts: claude");
  f.card(2, "accounts: nobody");
  await f.tick();
  assert.deepEqual(columns(f), ["Needs you", "Needs you"]);
  assert.match(f.comments[0]!.text, /acounts/);
  assert.match(f.comments[1]!.text, /nobody/);
});

test("a card put aside and taken again keeps its one thread, running or not", async () => {
  const f = fakes();
  f.card(1);
  await f.tick();
  const put = async (column: "Ideas" | "Ready") => {
    f.cards[0]!.column = column;
    await f.tick();
  };
  await put("Ideas");
  await f.pass(5);
  assert.equal(f.column(1), "Ideas");
  await put("Ready");
  assert.equal(f.column(1), "Working");
  assert.equal(f.started.length + f.sent.length, 1);
  await put("Ideas");
  f.finish(f.titled("#1"), "card-result", DONE);
  await put("Ready");
  assert.equal(f.started.length, 1);
  assert.equal(f.sent.length, 1);
});

test("a move GitHub refused is made at the next look, and its comment is not repeated", async () => {
  for (const [block, value, column] of [["card-result", { status: "blocked", summary: "?" }, "Needs you"], ["card-review", PASS, "To merge"]] as const) {
    const f = fakes();
    f.card(1);
    await f.tick();
    if (block === "card-review") {
      f.finish(f.titled("#1"), "card-result", DONE);
      await f.tick();
    }
    const before = f.comments.length;
    f.finish(f.titled(block === "card-review" ? "Review" : "#1"), block, value);
    f.trouble.move = 3;
    await f.pass(10);
    assert.equal(f.column(1), column);
    assert.equal(f.comments.length, before + 1);
  }
});

test("a card that cannot start says why once, whatever GitHub does, and leaves the others alone", async () => {
  const f = fakes();
  f.card(1, "accounts: claude", "Ready", "/typo");
  f.card(2, "acounts: claude");
  f.card(3, "accounts: claude");
  f.trouble.move = 5;
  await f.pass(20);
  assert.deepEqual(columns(f), ["Needs you", "Needs you", "Working"]);
  assert.equal(f.comments.length, 2);
  assert.match(f.comments.find((c) => c.card === 1)!.text, /not a Git repository/);
});

test("an error that stays goes to a person instead of the log", async () => {
  const f = fakes();
  f.card(1);
  await f.tick();
  await f.tick();
  f.finish(f.titled("#1"), "card-result", DONE);
  f.trouble.reply = true;
  await f.pass(29);
  assert.equal(f.column(1), "Working");
  await f.pass(3);
  assert.equal(f.column(1), "Needs you");
  assert.match(f.comments[0]!.text, /no such message/);
  assert.equal(f.lines.filter((l) => /tried again/.test(l)).length, 1);
});

test("a thread that shows no sign of life is told to a person, and followed on", async () => {
  const f = fakes();
  f.card(1);
  await f.tick();
  await f.pass(200);
  assert.equal(f.column(1), "Needs you");
  assert.equal(f.comments.length, 1);
  f.finish(f.titled("#1"), "card-result", DONE);
  await f.tick();
  assert.equal(f.column(1), "Working");
  assert.equal(f.started.length, 2);
});

test("a deleted thread, or one in the wrong place, starts afresh from Ready", async () => {
  for (const loss of ["thread", "place"]) {
    const f = fakes();
    f.card(1);
    if (loss === "place") f.strays.add("/w/t1");
    await f.tick();
    if (loss === "thread") f.threads.clear();
    await f.pass(10);
    assert.equal(f.column(1), "Needs you");
    assert.equal(f.sent.length, 0);
    f.cards[0]!.column = "Ready";
    await f.pass(3);
    assert.equal(f.started.length, 2, loss);
    assert.equal(f.column(1), "Working");
  }
});

test("a run cut by a restart of T3 gets time to go on alone; one a person stopped waits for them", async () => {
  const f = fakes();
  f.card(1);
  await f.tick();
  f.titled("#1").status = "cancelled";
  await f.pass(5);
  assert.equal(f.column(1), "Working");
  assert.equal(f.sent.length, 0);
  await f.pass(10);
  assert.equal(f.sent.length, 1);
  Object.assign(f.titled("#1"), { status: "interrupted", stopRequested: true });
  await f.tick();
  assert.equal(f.column(1), "Needs you");
});

test("a card missing from a few reads of the board is not lost, and an unknown one in Working is told", async () => {
  const f = fakes();
  f.card(1);
  await f.tick();
  const [card] = f.cards.splice(0);
  await f.pass(5);
  f.cards.push(card!);
  await f.tick();
  assert.equal(f.records().length, 1);
  f.card(2, "", "Working");
  await f.pass(5);
  assert.equal(f.column(2), "Needs you");
  assert.equal(f.comments.length, 1);
});

test("a card back in Ready waits for a slot and for the files, like any other", async () => {
  const f = fakes();
  f.card(1, "accounts: claude\ntouches: src");
  f.card(2, "accounts: claude\ntouches: src");
  await f.tick();
  f.finish(f.titled("#1"), "card-result", { status: "blocked", summary: "?" });
  await f.tick();
  await f.tick();
  assert.deepEqual(columns(f), ["Needs you", "Working"]);
  f.cards[0]!.column = "Ready";
  await f.pass(5);
  assert.deepEqual(columns(f), ["Ready", "Working"]);
  assert.match(f.dispatcher.waiting.get(1)!, /same files/);
});

test("a message T3 refused is sent again even when another run came between", async () => {
  const f = fakes();
  f.card(1);
  await f.tick();
  f.finish(f.titled("#1"), "other", {});
  f.trouble.send = "before";
  await f.tick();
  f.trouble.send = null;
  f.resume(f.titled("#1"));
  await f.pass(6);
  assert.equal(f.sent.length, 1);
});

test("fixes wait for a slot, before any new card", async () => {
  const f = fakes((c) => (c.accounts.codex!.slots = 4));
  for (let n = 1; n <= 4; n++) f.card(n, "accounts: claude");
  await f.tick();
  f.finish(f.titled("#1"), "card-result", DONE);
  await f.tick();
  await f.tick();
  assert.equal(f.column(2), "Working");
  f.finish(f.titled("Review of #1"), "card-review", CHANGES);
  await f.pass(10);
  assert.equal(f.sent.length, 0, "the one slot of the author is taken");
  f.finish(f.titled("#2"), "card-result", DONE);
  await f.tick();
  await f.tick();
  assert.equal(f.sent[0]!.thread, f.titled("#1").id);
  assert.equal(f.column(3), "Ready");
  const running = [...f.threads.values()].filter((t) => t.status === "running" && t.title.startsWith("#"));
  assert.equal(running.length, 1);
});

test("a lost review is done again without another turn of the author", async () => {
  const f = fakes();
  f.card(1);
  await f.tick();
  f.finish(f.titled("#1"), "card-result", DONE);
  await f.tick();
  f.threads.delete(f.titled("Review").id);
  await f.pass(5);
  assert.equal(f.column(1), "Needs you");
  f.cards[0]!.column = "Ready";
  await f.pass(3);
  assert.equal(f.sent.length, 0);
  assert.equal(f.started.length, 3);
  f.finish(f.titled("Review"), "card-review", CHANGES);
  await f.tick();
  f.threads.delete(f.titled("Review").id);
  f.finish(f.titled("#1"), "card-result", DONE);
  await f.tick();
  assert.equal(f.started.length, 4, "nor is a lost reviewer written to");
});

test("what a person moved and what the dispatcher moved in one look are not confused", async () => {
  const f = fakes();
  f.card(1);
  await f.tick();
  f.finish(f.titled("#1"), "card-result", DONE);
  await f.tick();
  f.titled("Review").asks = true;
  await f.pass(3);
  assert.equal(f.column(1), "Needs you");
  f.cards[0]!.column = "Ready";
  f.titled("Review").asks = false;
  f.finish(f.titled("Review"), "card-review", PASS);
  await f.pass(5);
  assert.equal(f.column(1), "To merge");
  assert.equal(f.sent.length, 0);
});

test("a run cut again and again is told", async () => {
  const f = fakes();
  f.card(1);
  await f.tick();
  for (let i = 0; i < 6 * 60; i++) {
    if (f.titled("#1").status === "running") f.titled("#1").status = "cancelled";
    await f.tick(1);
  }
  assert.ok(f.sent.length <= 7, `${f.sent.length} attempts`);
  assert.equal(f.comments.length, 1);
});

test("editing an issue does not free the files its agent writes", async () => {
  const f = fakes((c) => (c.accounts.claude!.slots = 3));
  f.card(1, "accounts: claude\ntouches: src");
  await f.tick();
  f.cards[0]!.body = "gone";
  f.card(2, "accounts: claude\ntouches: src/a");
  await f.tick();
  assert.equal(f.column(2), "Ready");
});

test("a card that could wait forever is told", async () => {
  const f = fakes();
  f.card(1, "depends: #77");
  f.card(2, "accounts: codex");
  f.card(3, "accounts: codex");
  f.usage.delete("codex-1");
  await f.pass(400);
  assert.deepEqual(columns(f), ["Needs you", "Needs you", "Ready"], "one card says it for all");
  assert.match(f.comments[0]!.text, /#77, which does not exist/);
  assert.equal(f.comments.length, 2);
  assert.match(f.comments[1]!.text, /no usage for codex/);
});

test("a blocked agent answered in its T3 thread is followed again", async () => {
  const f = fakes();
  f.card(1);
  await f.tick();
  f.finish(f.titled("#1"), "card-result", { status: "blocked", summary: "Which licence?" });
  await f.pass(5);
  assert.equal(f.column(1), "Needs you");
  f.resume(f.titled("#1"));
  await f.tick();
  assert.equal(f.column(1), "Working");
  f.finish(f.titled("#1"), "card-result", DONE);
  await f.tick();
  assert.equal(f.titled("Review").status, "running");
  assert.equal(f.sent.length, 0);
});

test("a card put back in Ready waits while its account is at the reserve", async () => {
  const f = fakes();
  f.card(1, "accounts: claude");
  await f.tick();
  f.finish(f.titled("#1"), "card-result", { status: "blocked", summary: "?" });
  await f.tick();
  await f.tick();
  f.usage.get("claude-1")![1]!.usedPercent = 95;
  f.cards[0]!.column = "Ready";
  await f.tick();
  assert.equal(f.column(1), "Ready");
  assert.match(f.dispatcher.waiting.get(1)!, /limit reached/);
  f.usage.get("claude-1")![1]!.usedPercent = 0;
  await f.tick();
  assert.equal(f.column(1), "Working");
});

test("a review that waits for an account without usage says so after some hours", async () => {
  const f = fakes();
  f.card(1, "accounts: claude");
  await f.tick();
  f.usage.delete("codex-1");
  f.finish(f.titled("#1"), "card-result", DONE);
  await f.pass(200);
  assert.equal(f.column(1), "Needs you");
  assert.equal(f.comments.length, 2);
  assert.match(f.comments.at(-1)!.text, /The review cannot start/);
  assert.equal(f.started.length, 1);
  f.usage.set("codex-1", structuredClone(f.usage.get("claude-1")!));
  await f.tick();
  assert.equal(f.started.length, 2);
});

test("a dependency closed outside the board counts as done", async () => {
  const f = fakes();
  f.card(1, "depends: #900");
  f.card(2, "depends: #800");
  await f.tick();
  assert.deepEqual(columns(f), ["Working", "Ready"]);
});

test("a move by a person right after one of the dispatcher is kept", async () => {
  const f = fakes();
  f.card(1);
  await f.tick();
  f.cards[0]!.column = "Ideas";
  await f.tick(0.5);
  assert.equal(f.column(1), "Ideas");
  assert.equal(f.records()[0]!.parked, true);
});

test("cards that wait for an exhausted account leave the others at work", async () => {
  const f = fakes((c) => Object.assign(c, { maxThreads: 2 }));
  f.card(1, "accounts: claude");
  await f.tick();
  f.finish(f.titled("#1"), "card-result", DONE);
  f.card(2, "accounts: claude");
  await f.tick();
  assert.equal(f.column(2), "Working");
  f.limit(f.titled("#2"), "claude-1");
  f.finish(f.titled("Review of #1"), "card-review", CHANGES);
  f.card(3, "accounts: codex");
  await f.tick();
  assert.deepEqual(columns(f), ["Limited", "Limited", "Working"]);
});

test("the author's provider reviews when the slots of the other are taken, and only then", async () => {
  for (const [slots, instance] of [[1, "claude-1"], [2, "codex-1"]] as const) {
    const f = fakes((c) => (c.accounts.codex!.slots = slots));
    f.card(1, "accounts: claude");
    f.card(2, "accounts: codex");
    await f.tick();
    await answer(f, "#1", "card-result", DONE);
    assert.equal(f.started.at(-1)!.title, "Review of #1: Card 1");
    assert.equal(f.started.at(-1)!.instance, instance);
  }
});

test("a later round waits a while for its reviewer's slot, then goes to another account", async () => {
  const f = fakes((c) => {
    c.accounts.codex!.slots = 1;
    c.accounts.claude!.slots = 3;
    c.reviewRounds = 3;
  });
  const reviews = () => f.started.filter((s) => s.title.startsWith("Review of #1")).map((s) => s.instance);
  f.card(1, "accounts: claude");
  await f.tick();
  await answer(f, "#1", "card-result", DONE);
  f.finish(f.titled("Review of #1"), "card-review", CHANGES);
  f.card(2, "accounts: codex");
  await f.pass(3);
  assert.equal(f.column(2), "Working");
  f.finish(f.titled("#1"), "card-result", DONE);
  await f.pass(12);
  assert.deepEqual(reviews(), ["codex-1"]);
  await f.pass(8);
  assert.deepEqual(reviews(), ["codex-1", "claude-1"]);
  await f.pass(60);
  assert.equal(reviews().length, 2);
});

test("a reviewer at its limit is replaced by the author's provider when the other's slots are taken", async () => {
  const f = fakes((c) => {
    c.accounts.other = { ...c.accounts.codex!, instance: "codex-2", slots: 1 };
    c.accounts.codex!.slots = 1;
    c.accounts.claude!.slots = 3;
    c.reviewRounds = 3;
  });
  f.usage.set("codex-2", structuredClone(f.usage.get("codex-1")!));
  const reviews = () => f.started.filter((s) => s.title.startsWith("Review of #1")).map((s) => s.instance);
  f.card(1, "accounts: claude");
  await f.tick();
  await answer(f, "#1", "card-result", DONE);
  const [first] = reviews();
  f.finish(f.titled("Review of #1"), "card-review", CHANGES);
  f.card(2, `accounts: ${first === "codex-1" ? "other" : "codex"}`);
  await f.pass(3);
  f.usage.get(first!)![0]!.usedPercent = 100;
  f.finish(f.titled("#1"), "card-result", DONE);
  await f.pass(4);
  assert.deepEqual(reviews(), [first, "claude-1"]);
});

test("a review that waits for a slot goes before any new card", async () => {
  const f = fakes((c) => (c.accounts.codex!.slots = 1));
  f.card(1, "accounts: claude");
  for (let n = 2; n <= 5; n++) f.card(n, "accounts: codex");
  await f.tick();
  // No other account can take the review.
  f.usage.get("claude-1")![0]!.usedPercent = 95;
  f.finish(f.titled("#1"), "card-result", DONE);
  await f.pass(3);
  assert.equal(f.started.length, 2);
  f.finish(f.titled("#2"), "card-result", DONE);
  await f.tick();
  assert.ok(f.titled("Review of #1"));
  assert.equal(f.column(3), "Ready");
});

test("an author's thread deleted during the review is told at once, with its branch", async () => {
  const f = fakes();
  f.card(1);
  await f.tick();
  f.finish(f.titled("#1"), "card-result", DONE);
  await f.tick();
  f.threads.delete(f.titled("#1").id);
  f.finish(f.titled("Review"), "card-review", CHANGES);
  await f.pass(6);
  assert.equal(f.column(1), "Needs you");
  assert.match(f.comments.at(-1)!.text, /deleted or archived.*card-1/);
  f.cards[0]!.column = "Ready";
  await f.pass(3);
  assert.equal(f.column(1), "Working");
  assert.equal(f.started.length, 3);
});

test("failures hours apart are not failures in a row", async () => {
  const f = fakes();
  f.card(1);
  await f.tick();
  for (let n = 0; n < 5; n++) {
    Object.assign(f.titled("#1"), { status: "failed", errorClass: "provider_error", error: "529" });
    await f.pass(7);
    for (let i = 0; i < 90; i++) {
      f.titled("#1").updatedAt = String(f.clock.now);
      await f.tick(1);
    }
  }
  assert.equal(f.sent.length, 5);
  assert.equal(f.comments.length, 0);
});

test("a card taken back while GitHub refused to move it goes where the person put it", async () => {
  for (const [to, end] of [["Ready", "Working"], ["Ideas", "Ideas"], ["Done", "Done"]] as const) {
    const f = fakes();
    f.card(1);
    await f.pass(3);
    f.finish(f.titled("#1"), "card-result", { status: "blocked", summary: "?" });
    f.trouble.move = 4;
    await f.pass(9);
    assert.equal(f.column(1), "Working", "the comment is there, the move is not");
    assert.equal(f.comments.length, 1);
    f.cards[0]!.column = to;
    await f.pass(30);
    assert.equal(f.column(1), end);
    assert.equal(f.sent.length, to === "Ready" ? 1 : 0);
  }
});

test("a card that a person puts in Done has its issue closed", async () => {
  for (const when of ["working", "limited", "to merge"]) {
    const f = when === "to merge" ? await reviewed((f) => (f.remote.owner = null)) : fakes();
    if (when !== "to merge") {
      f.card(1);
      await f.pass(3);
    }
    if (when === "limited") Object.assign(f.titled("#1"), { status: "failed", errorClass: "usage_limit", limitResetAt: "2026-12-27T08:00:00Z" });
    await f.pass(3);
    f.cards[0]!.column = "Done";
    await f.pass(6);
    assert.equal(f.cards[0]!.open, false, when);
    assert.equal(f.column(1), "Done", when);
    assert.ok(!f.dispatcher.active.some((r) => r.number === 1), when);
  }
});

test("a card in Done whose issue GitHub does not close yet has its threads put away, and can be taken back", async () => {
  const f = fakes();
  f.card(1);
  await f.pass(3);
  Object.assign(f.titled("#1"), { status: "failed", errorClass: "usage_limit", limitResetAt: "2026-12-27T08:00:00Z" });
  f.cards[0]!.column = "Done";
  f.trouble.move = 9;
  await f.pass(2);
  assert.equal(f.cards[0]!.open, true);
  assert.deepEqual(f.settled, ["#1 Card 1"]);
  const g = fakes();
  g.card(1);
  await g.pass(3);
  g.cards[0]!.column = "Done";
  g.trouble.move = 9;
  await g.pass(2);
  g.cards[0]!.column = "Ready";
  g.trouble.move = 0;
  await g.pass(70);
  assert.equal(g.column(1), "Working");
  assert.equal(g.cards[0]!.open, true);
  assert.ok(!g.dispatcher.active[0]!.close);
});

test("cards that wait for each other are told", async () => {
  const f = fakes();
  f.card(1, "depends: #2");
  f.card(2, "depends: #1");
  f.card(3, "depends: #3");
  await f.tick();
  assert.deepEqual(columns(f), Array(3).fill("Needs you"));
});

test("an agent that stops with parts left goes on in its thread, as long as it advances", async () => {
  const f = fakes();
  f.card(1);
  await f.tick();
  for (let part = 1; part <= 6; part++) {
    f.tips.set("card-1", `commit ${part}`);
    f.finish(f.titled("#1"), "card-result", { ...DONE, status: "more" });
    await f.tick();
  }
  assert.equal(f.sent.length, 6);
  assert.equal(f.started.length, 1, "no review between the parts");
  assert.equal(f.comments.length, 6, "the issue says what each part gave");
  assert.equal(f.column(1), "Working");
  for (let i = 0; i < 3; i++) {
    f.finish(f.titled("#1"), "card-result", { ...DONE, status: "more" });
    await f.tick();
  }
  assert.equal(f.column(1), "Needs you");
});

/** A card whose work and review are over, in a repository of the board's owner. */
async function reviewed(change = (_: ReturnType<typeof fakes>) => {}, spec = "") {
  const f = fakes((c) => (c.reviewRounds = 2));
  f.remote.owner = "O";
  change(f);
  f.card(1, spec);
  f.card(2, "depends: #1");
  await f.tick();
  await answer(f, "#1", "card-result", DONE);
  await answer(f, "Review", "card-review", PASS);
  return f;
}
async function answer(f: ReturnType<typeof fakes>, title: string, block: string, value: object) {
  f.finish(f.titled(title), block, value);
  await f.tick();
}
const TIP = "tip of card-1";

test("authors and reviewers read in parts, including when the card itself reviews a pull request", async () => {
  for (const spec of ["", "review: 12"]) {
    const f = fakes();
    f.card(1, spec);
    await f.tick();
    await answer(f, "#1", "card-result", DONE);
    assert.equal(f.started.length, 2);
    for (const { message } of f.started) {
      assert.match(message, /Read the parts you need of files and logs/);
      if (spec) assert.match(message, /read the whole diff first/);
    }
  }
});

test("the board waits for the reported commit without holding a slot or waking its author on success", async () => {
  const f = fakes((c) => (c.maxThreads = 1));
  f.remote.owner = "o";
  f.remote.checks = "none";
  f.card(1);
  await f.tick();
  assert.match(f.started[0]!.message, /finish without waiting for CI/);
  await answer(f, "#1", "card-result", DONE);
  assert.match(cardStatus(f.records()[0]!), /waits for checks on tip of car$/);
  assert.equal(f.records()[0]!.slot, null);
  f.restart();
  f.remote.checks = "running";
  await f.pass(12);
  assert.equal(f.started.length, 1);
  assert.equal(f.sent.length, 0);
  f.remote.checks = "passed";
  await f.tick();
  assert.equal(f.started[1]!.base, TIP);
  assert.match(f.started[1]!.message, /npm test → 3 pass/);
  await answer(f, "Review", "card-review", PASS);
  assert.match(cardStatus(f.records()[0]!), /waits for checks/);
  await f.pass(3);
  assert.equal(f.sent.length, 0);
  assert.equal(f.column(1), "Done");
});

test("a failed check goes to the author once before review and preserves the earlier report", async () => {
  const f = fakes();
  f.remote.owner = "o";
  f.remote.checks = "running";
  f.card(1);
  await f.tick();
  await answer(f, "#1", "card-result", { ...DONE, notes: "First report", next: ["Add a guide."] });
  f.remote.checks = { failed: ["Linux", "Windows"] };
  await f.pass(3);
  assert.equal(f.started.length, 1);
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0]!.thread, f.titled("#1").id);
  assert.match(f.sent[0]!.message, /Linux, Windows/);
  assert.match(f.comments.at(-1)!.text, /Next:\n- Add a guide/);
  assert.doesNotMatch(f.sent[0]!.message, /passed its review|Wait for the result/);
  f.remote.checks = "passed";
  f.tips.set("card-1", "fixed");
  await answer(f, "#1", "card-result", DONE);
  assert.equal(f.started[1]!.base, "fixed");
  assert.match(f.started[1]!.message, /First report/);
  assert.equal(f.records()[0]!.rounds, 0);
});

test("red checks before review have their own budget, even after an unreadable answer", async () => {
  const f = fakes((c) => (c.reviewRounds = 5));
  f.remote.owner = "o";
  f.card(1);
  await f.tick();
  await answer(f, "#1", "card-result", {});
  for (let n = 1; n <= 5; n++) {
    f.remote.checks = { failed: [`job${n}`] };
    f.tips.set("card-1", `fix${n}`);
    await answer(f, "#1", "card-result", DONE);
    assert.equal(f.column(1), "Working");
    assert.match(f.sent.at(-1)!.message, new RegExp(`job${n}`));
    f.restart();
  }
  assert.equal(f.records()[0]!.badAnswers, 0);
  assert.equal(f.records()[0]!.rounds, 0);
  f.remote.checks = { failed: ["last"] };
  await answer(f, "#1", "card-result", DONE);
  assert.equal(f.column(1), "Needs you");
  assert.match(f.comments.at(-1)!.text, /still fail after 5 rounds of fixes: last/);
  assert.doesNotMatch(f.comments.at(-1)!.text, /did not finish|Read their logs/);
});

for (const checks of ["passed", "running"] as const) {
  test(`a behind branch with checks ${checks} waits until after review to rebase`, async () => {
    const f = fakes();
    Object.assign(f.remote, { owner: "o", at: "behind", checks });
    f.card(1);
    await f.tick();
    await answer(f, "#1", "card-result", DONE);
    assert.equal(f.sent.length, 0);
    if (checks === "running") {
      f.restart();
      await f.pass(12);
      assert.equal(f.started.length, 1);
      assert.equal(f.records()[0]!.slot, null);
      f.remote.checks = "passed";
      await f.tick();
    }
    assert.equal(f.started[1]!.base, TIP);
    assert.equal(f.sent.length, 0);
    await answer(f, "Review", "card-review", PASS);
    await f.tick();
    assert.equal(f.sent.length, 1);
    assert.match(f.sent[0]!.message, /rebase/);
  });
}

test("a behind branch with no workflows gets a rebase before its first review", async () => {
  const f = fakes();
  Object.assign(f.remote, { owner: "o", at: "behind", checks: "none" });
  f.card(1);
  await f.tick();
  for (let i = 0; i < 4; i++) {
    f.tips.set("card-1", `tip${i}`);
    await answer(f, "#1", "card-result", DONE);
    assert.match(f.sent.at(-1)?.message ?? "", /rebase/);
    assert.doesNotMatch(f.sent.at(-1)!.message, /passed its review|no open pull request/);
  }
  Object.assign(f.remote, { at: "ready", checks: "passed" });
  f.tips.set("card-1", "rebased");
  await answer(f, "#1", "card-result", DONE);
  assert.equal(f.started[1]!.base, "rebased");
  assert.doesNotMatch(f.started[1]!.message, /This is not the first review/);
});

test("a new turn while checks run supersedes the saved report", async () => {
  const f = fakes();
  f.remote.owner = "o";
  f.remote.checks = "running";
  f.card(1);
  await f.tick();
  await answer(f, "#1", "card-result", { ...DONE, summary: "Old report" });
  f.write(f.titled("#1"));
  f.remote.checks = "passed";
  await f.tick();
  assert.equal(f.started.length, 1);
  assert.equal(f.records()[0]!.slot, "claude");
  f.tips.set("card-1", "second");
  await answer(f, "#1", "card-result", { ...DONE, summary: "New report" });
  assert.equal(f.started[1]!.base, "second");
  assert.match(f.started[1]!.message, /New report/);
  assert.doesNotMatch(f.started[1]!.message, /Old report/);
});

test("missing workflows or a missing pull request go back to the author before review", async () => {
  for (const change of [{ checks: "none" }, { pull: null }] as const) {
    const f = fakes();
    Object.assign(f.remote, { owner: "o", ...change });
    f.card(1);
    await f.tick();
    await answer(f, "#1", "card-result", DONE);
    await f.pass(12);
    assert.equal(f.started.length, 1);
    assert.match(f.sent[0]!.message, /open a draft pull request/);
  }
});

test("reviewed work lands by itself in the owner's repositories, and its threads are put away", async () => {
  const f = await reviewed();
  f.remote.checks = "running";
  assert.match(f.started[0]!.message, /never push to the default branch/);
  await f.pass(5);
  assert.deepEqual(f.remote.merged, [], "not before its checks passed");
  f.remote.checks = "passed";
  await f.tick();
  assert.deepEqual(f.remote.merged, [TIP]);
  f.remote.checks = "none";
  await f.pass(3);
  assert.equal(f.column(1), "Working", "the workflows of the merge have not started");
  f.remote.checks = "passed";
  f.trouble.move = 3;
  await f.pass(12);
  assert.equal(f.column(1), "Done");
  assert.equal(f.cards[0]!.open, false);
  assert.deepEqual(f.settled, ["#1 Card 1", "Review of #1: Card 1"]);
  assert.equal(f.sent.length, 0, "no agent was needed");
  assert.equal(f.column(2), "Working", "what waited for it starts");
  assert.equal(f.records().length, 1);
});

test("work whose checks fail once it landed is fixed, and the fix is reviewed", async () => {
  const f = await reviewed();
  await f.tick();
  assert.deepEqual(f.remote.merged, [TIP]);
  f.remote.checks = { failed: ["test"] };
  await f.pass(2);
  assert.match(f.sent.at(-1)!.message, /merged as `merge of tip of card-1`, but these workflows failed on the default branch: test/);
  assert.match(f.sent.at(-1)!.message, /reset --hard/);
  f.tips.set("card-1", "fix");
  f.remote.checks = "passed";
  await answer(f, "#1", "card-result", DONE);
  assert.equal(f.sent.at(-1)!.thread, f.titled("Review").id);
  assert.match(f.sent.at(-1)!.message, /reset --hard fix/);
  await f.pass(5);
  assert.deepEqual(f.remote.merged, [TIP]);
  await answer(f, "Review", "card-review", PASS);
  await f.pass(3);
  assert.deepEqual(f.remote.merged, [TIP, "fix"]);
  assert.equal(f.column(1), "Done");
});

test("workflows that keep failing end with a person", async () => {
  const f = await reviewed();
  f.remote.checks = { failed: ["test"] };
  for (let n = 0; n < 2; n++) {
    await f.pass(3);
    f.tips.set("card-1", `fix ${n}`);
    f.remote.checks = "passed";
    await answer(f, "#1", "card-result", DONE);
    f.remote.checks = { failed: ["test"] };
    await answer(f, "Review", "card-review", PASS);
  }
  await f.pass(3);
  assert.equal(f.column(1), "Needs you");
  assert.match(f.comments.at(-1)!.text, /still fail after 2 rounds/);
  assert.deepEqual(f.remote.merged, []);
});

test("a rebase that changes nothing in the work needs no second review", async () => {
  const f = await reviewed();
  f.remote.at = "behind";
  await f.pass(2);
  assert.match(f.sent.at(-1)!.message, /rebase/);
  f.tips.set("card-1", "rebased");
  Object.assign(f.remote, { at: "ready", same: true });
  await answer(f, "#1", "card-result", DONE);
  await f.pass(3);
  assert.deepEqual(f.remote.merged, ["rebased"]);
  assert.equal(f.column(1), "Done");
  assert.equal(f.started.filter((s) => s.title.startsWith("Review of #1")).length, 1);
});

test("a commit made after the review does not land with it", async () => {
  const f = await reviewed();
  f.remote.checks = "running";
  f.tips.set("card-1", "more");
  f.remote.checks = "passed";
  await f.pass(4);
  assert.deepEqual(f.remote.merged, []);
  assert.equal(f.sent.at(-1)!.thread, f.titled("Review").id);
});

test("a landing goes on without its author's thread, and stops when a person writes there", async () => {
  const gone = await reviewed();
  gone.threads.delete(gone.titled("#1").id);
  await gone.pass(5);
  assert.equal(gone.column(1), "Done");
  const f = await reviewed();
  f.remote.checks = "running";
  f.resume(f.titled("#1"));
  f.remote.checks = "passed";
  await f.pass(3);
  assert.deepEqual(f.remote.merged, []);
  assert.equal(f.column(1), "Working");
  f.tips.set("card-1", "also X");
  await answer(f, "#1", "card-result", DONE);
  assert.equal(f.sent.at(-1)!.thread, f.titled("Review").id);
});

test("a default branch that moves often does not count against the author", async () => {
  const f = await reviewed();
  Object.assign(f.remote, { at: "behind", same: true });
  for (let n = 0; n < 6; n++) {
    await f.pass(2);
    f.tips.set("card-1", `rebased ${n}`);
    await answer(f, "#1", "card-result", DONE);
  }
  f.remote.at = "ready";
  await f.pass(3);
  assert.equal(f.column(1), "Done");
});

test("work that started elsewhere waits in To merge, with the reason", async () => {
  const f = await reviewed((f) => (f.remote.at = "foreign"));
  await f.pass(2);
  assert.equal(f.column(1), "To merge");
  assert.match(f.comments.at(-1)!.text, /started from commits/);
  assert.deepEqual(f.remote.merged, []);
});

test("once reviewed, work for a listed owner is sent there by its author, then waits for a merge", async () => {
  const f = await reviewed((f) => {
    f.remote.owner = "pharo-project";
    f.config.sends = ["Pharo-Project"];
  });
  assert.match(f.started[0]!.message, /open its pull request after the review/);
  assert.equal(f.column(1), "Working");
  assert.match(f.sent.at(-1)!.message, /Open its pull request/);
  // Forgotten, then opened after a rebase that changed nothing.
  await answer(f, "#1", "card-result", DONE);
  assert.match(f.sent.at(-1)!.message, /names no pull request/);
  f.tips.set("card-1", "rebased");
  f.remote.same = true;
  await answer(f, "#1", "card-result", { ...DONE, pullRequest: "https://github.com/pharo-project/pharo/pull/1", notes: ["One check fails without it too."] });
  assert.equal(f.column(1), "To merge");
  assert.equal(f.comments.at(-1)!.text, "**Pull request opened**: https://github.com/pharo-project/pharo/pull/1\n\nNotes:\n- One check fails without it too.");
  assert.equal(f.titled("Review").status, "completed", "no other review");
  f.remote.merged.push("rebased");
  await f.pass(3);
  assert.equal(f.column(1), "Done");
});

test("reviewed work lands by itself for the owners that `lands` names, even when everybody else is sent theirs", async () => {
  const f = await reviewed((f) => {
    f.remote.owner = "Our-Team";
    f.config.lands = ["our-team"];
    f.config.sends = true;
  });
  assert.match(f.started[0]!.message, /never push to the default branch/);
  await f.pass(3);
  assert.deepEqual(f.remote.merged, [TIP]);
  assert.equal(f.column(1), "Done");
});

test("a repository that `lands` no longer names is not merged any more, and its neighbours never were", async () => {
  const f = await reviewed((f) => {
    f.remote.owner = "Our-Team";
    f.config.lands = ["our-team/repo"];
  });
  assert.equal(f.column(1), "Working");
  f.config.lands = ["our-team/other"];
  f.remote.checks = "passed";
  await f.pass(3);
  assert.deepEqual(f.remote.merged, []);
  assert.equal(f.column(1), "To merge");
});

test("with `sends` at true, work goes to any owner on GitHub, and stays here without one", async () => {
  for (const [owner, column] of [["somebody", "Working"], [null, "To merge"]] as const) {
    const f = await reviewed((f) => {
      f.remote.owner = owner;
      f.config.sends = true;
    });
    assert.equal(f.column(1), column);
    assert.equal(/Open its pull request/.test(f.sent.at(-1)?.message ?? ""), owner !== null);
  }
});

test("the second review is limited after a pass, even after Ready or a changed rebase", async () => {
  for (const ready of [true, false]) {
    const f = await reviewed((f) => { if (ready) f.remote.owner = null; });
    if (ready) f.cards[0]!.column = "Ready";
    else f.remote.at = "behind";
    await f.pass(3);
    f.restart();
    f.remote.at = "ready";
    f.tips.set("card-1", "different");
    await answer(f, "#1", "card-result", DONE);
    assert.equal(f.records()[0]!.rounds, 0);
    assert.match(f.sent.at(-1)!.message, /This is not the first review/);
  }
});

test("from the second review, suggestions go on the card without another round", async () => {
  for (const spec of ["", "review: 12"]) {
    const f = fakes((c) => (c.reviewRounds = 5));
    f.card(1, spec);
    await f.tick();
    await answer(f, "#1", "card-result", DONE);
    assert.doesNotMatch(f.started[1]!.message, /This is not the first review/);
    await answer(f, "Review", "card-review", { ...CHANGES, next: ["Add examples."] });
    assert.match(f.comments.at(-1)!.text, /Next:\n- Add examples/);
    assert.doesNotMatch(f.sent.at(-1)!.message, /Add examples/);
    await answer(f, "#1", "card-result", DONE);
    const prompt = f.sent.at(-1)!.message;
    assert.match(prompt, /only for a wrong result, lost data, a regression, a failed check or an earlier finding still open/);
    assert.match(prompt, /The rest goes in "next"/);
    if (spec) assert.match(prompt, /wrong verdict/);
    await answer(f, "Review", "card-review", { ...PASS, next: ["Measure speed."] });
    assert.match(f.comments.at(-1)!.text, /Next:\n- Measure speed/);
    assert.equal(f.records()[0]!.rounds, 1);
    assert.equal(f.column(1), spec ? "Working" : "To merge");
  }
});

test("work that changed while it was sent is reviewed again, and sent again", async () => {
  const f = await reviewed((f) => {
    f.remote.owner = "pharo-project";
    f.config.sends = ["pharo-project"];
  });
  const opened = { ...DONE, pullRequest: "https://github.com/pharo-project/pharo/pull/1" };
  f.tips.set("card-1", "resolved a conflict");
  await answer(f, "#1", "card-result", opened);
  assert.match(f.sent.at(-1)!.message, /The author answered/);
  await answer(f, "Review", "card-review", PASS);
  assert.match(f.sent.at(-1)!.message, /update the open one/);
  await answer(f, "#1", "card-result", opened);
  assert.equal(f.column(1), "To merge");
});

test("work that changes each time it is sent goes to a person in the end", async () => {
  const f = await reviewed((f) => {
    f.remote.owner = "pharo-project";
    f.config.sends = ["pharo-project"];
  });
  for (let i = 0; i < 9 && f.column(1) === "Working"; i++) {
    f.tips.set("card-1", `change ${i}`);
    await answer(f, "#1", "card-result", { ...DONE, pullRequest: "https://github.com/pharo-project/pharo/pull/1" });
    await answer(f, "Review", "card-review", PASS);
  }
  assert.equal(f.column(1), "To merge");
  assert.match(f.comments.at(-1)!.text, /check that the open one has `change \d`/);
});

test("an author that never opens the pull request is told once on the card, in one line", async () => {
  const f = await reviewed((f) => {
    f.remote.owner = "pharo-project";
    f.config.sends = ["pharo-project"];
  });
  for (let i = 0; i < 5 && f.column(1) === "Working"; i++) await answer(f, "#1", "card-result", DONE);
  assert.equal(f.column(1), "Needs you");
  assert.match(f.comments.at(-1)!.text, /names no pull request\.$/);
});

test("changes the maintainers ask for are no round of fixes", async () => {
  const f = await reviewed((f) => {
    f.remote.owner = "pharo-project";
    f.config.sends = ["pharo-project"];
  });
  const opened = { ...DONE, pullRequest: "https://github.com/pharo-project/pharo/pull/1" };
  await answer(f, "#1", "card-result", opened);
  f.cards[0]!.column = "Ready";
  await f.pass(2);
  f.tips.set("card-1", "what they asked for");
  await answer(f, "#1", "card-result", opened);
  assert.equal(f.records()[0]!.rounds, 0);
});

const PULL = "https://github.com/pharo-project/pharo/pull/1";
const opened = { ...DONE, pullRequest: PULL };
/** A card whose pull request is open in the repository of somebody else. */
async function sent(spec = "") {
  const f = await reviewed((f) => {
    f.remote.owner = "pharo-project";
    f.config.sends = true;
  }, spec);
  await answer(f, "#1", "card-result", opened);
  assert.equal(f.column(1), "To merge");
  f.remote.open = { url: PULL, head: TIP, base: "main", closedAt: null, conflicts: false, asks: [] };
  return f;
}
const ask = (f: ReturnType<typeof fakes>, url: string) => f.remote.open!.asks.push({ url, at: new Date(f.clock.now).toISOString() });

test("what a maintainer writes brings the card back to its author, once, and the pull request is updated after a review", async () => {
  const f = await sent();
  await f.pass(40);
  assert.equal(f.column(1), "To merge");
  ask(f, `${PULL}#review-1`);
  await f.pass(20);
  assert.equal(f.column(1), "Working");
  assert.equal(f.comments.at(-1)!.text, `Its maintainers wrote on ${PULL}:\n- ${PULL}#review-1`);
  assert.match(f.sent.at(-1)!.message, /#review-1[^]*force a push[^]*Push nothing/);
  assert.equal(f.started.length, 2, "the same thread goes on");
  f.tips.set("card-1", "what they asked for");
  await answer(f, "#1", "card-result", opened);
  await answer(f, "Review", "card-review", PASS);
  assert.match(f.sent.at(-1)!.message, /update the open one/);
  await answer(f, "#1", "card-result", opened);
  assert.match(f.comments.at(-1)!.text, /^\*\*Pull request updated\*\*/);
  assert.equal(f.comments.filter((c) => c.text.includes(`: ${PULL}`)).length, 1, "its link is shown once");
  const { length } = f.sent;
  await f.pass(60);
  assert.equal(f.column(1), "To merge");
  assert.equal(f.sent.length, length, "it was heard");
  // While its author is at it, one more is for later.
  ask(f, `${PULL}#comment-2`);
  await f.pass(20);
  ask(f, `${PULL}#comment-3`);
  await answer(f, "#1", "card-result", opened);
  assert.equal(f.column(1), "To merge");
  assert.match(f.comments.at(-1)!.text, /^\*\*Pull request left as it was\*\*/);
  await f.pass(20);
  assert.equal(f.comments.at(-1)!.text, `Its maintainers wrote on ${PULL}:\n- ${PULL}#comment-3`);
});

test("reviews of what others opened are checked by another agent, posted by their author, and end the card", async () => {
  for (const owner of ["pharo-project", "O"]) {
    const f = await reviewed((f) => {
      f.remote.owner = owner;
      f.config.sends = [];
    }, "review: #12, 15");
    assert.match(f.started[0]!.message, /Review these pull requests[^]*#12, #15[^]*post nothing: you are asked/);
    assert.match(f.started[1]!.message, /Another agent wrote reviews[^]*#12, #15[^]*before they are posted/);
    // Both the agent that writes a review and the one that checks it know the verdicts, and it is posted with its own.
    for (const { message } of f.started) for (const verdict of ["REQUEST_CHANGES", "APPROVE", "COMMENT"]) assert.ok(message.includes(`\`${verdict}\`:`), verdict);
    assert.match(f.sent.at(-1)!.message, /Post them[^]*its verdict as the `event`/);
    assert.equal(f.column(1), "Working");
    await answer(f, "#1", "card-result", { ...DONE, pullRequest: "https://github.com/pharo-project/pharo/pull/12", notes: "all good" });
    assert.match(f.sent.at(-1)!.message, /do not say what became of #12, #15[^]*Post them/);
    await answer(f, "#1", "card-result", { ...DONE, notes: ["https://github.com/o/p/pull/12#pullrequestreview-9: a leak", "#15: closed"] });
    assert.equal(f.column(1), "Done");
    assert.match(f.comments.at(-1)!.text, /^\*\*Reviews done\.\*\*[^]*#pullrequestreview-9/);
    await f.pass(5);
    assert.equal(f.cards[0]!.open, false);
    assert.deepEqual(f.remote.merged, []);
  }
});

test("a review that changes before it is posted is checked again, and findings go back to its author", async () => {
  const f = fakes((c) => (c.reviewRounds = 2));
  f.card(1, "review: 12");
  await f.tick();
  await answer(f, "#1", "card-result", DONE);
  await answer(f, "Review", "card-review", CHANGES);
  assert.match(f.sent.at(-1)!.message, /breaks on empty[^]*post nothing/);
  f.tips.set("card-1", "refuted one dropped");
  await answer(f, "#1", "card-result", DONE);
  await answer(f, "Review", "card-review", PASS);
  assert.match(f.sent.at(-1)!.message, /Post them/);
  f.tips.set("card-1", "the pull request moved");
  await answer(f, "#1", "card-result", { ...DONE, notes: "#12 is there" });
  assert.equal(f.column(1), "Working");
  assert.ok(f.comments.some((c) => /#12 is there/.test(c.text)));
  await answer(f, "Review", "card-review", PASS);
  assert.match(f.sent.at(-1)!.message, /Post them/);
  await answer(f, "#1", "card-result", { ...DONE, status: "blocked", notes: "#12 is posted" });
  assert.equal(f.column(1), "Needs you");
  assert.match(f.comments.at(-1)!.text, /Blocked[^]*#12 is posted/);
  for (const column of ["To merge", "Ready"] as const) {
    f.cards[0]!.column = column;
    f.cards[0]!.body = f.cards[0]!.body.replace(/review: .*/, "review: 12, 15");
    await f.pass(3);
    assert.equal(f.column(1), "Working", column);
    assert.match(f.sent.at(-1)!.message, /put back to Ready[^]*Post them/);
    assert.doesNotMatch(f.sent.at(-1)!.message, /post nothing: you are asked/);
    assert.deepEqual(f.records()[0]!.reviews, [12, 15]);
    if (column === "To merge") await answer(f, "#1", "card-result", { ...DONE, status: "blocked" });
  }
  await answer(f, "#1", "card-result", { ...DONE, notes: "Nothing to post on #12: it was merged" });
  assert.match(f.sent.at(-1)!.message, /what became of #15:/);
  await answer(f, "#1", "card-result", { ...DONE, notes: "Nothing to post on #12 and #15: merged" });
  assert.equal(f.column(1), "Done");
  assert.match(f.comments.at(-1)!.text, /^\*\*Reviews done\.\*\*/);
});

test("reviews that nobody checks are posted by a person", async () => {
  const f = fakes((c) => (c.reviewRounds = 0));
  f.card(1, "review: 12");
  await f.tick();
  await answer(f, "#1", "card-result", DONE);
  assert.equal(f.column(1), "Needs you");
  assert.match(f.comments.at(-1)!.text, /Nobody posts these reviews/);
});

test("reviewed work that was held before its push is sent once a person puts the card back to To merge", async () => {
  for (const again of [false, true]) {
    const f = await sent();
    ask(f, `${PULL}#1`);
    await f.pass(20);
    f.tips.set("card-1", "what they asked for");
    await answer(f, "#1", "card-result", opened);
    await answer(f, "Review", "card-review", PASS);
    await answer(f, "#1", "card-result", { ...opened, status: "blocked" });
    assert.equal(f.column(1), "Needs you");
    if (again) ask(f, `${PULL}#2`);
    f.cards[0]!.column = "To merge";
    await f.pass(20);
    assert.equal(f.column(1), "Working");
    assert.match(f.sent.at(-1)!.message, again ? /pull\/1#2[^]*Push that branch alone/ : /was answered[^]*Push that branch alone/);
    assert.doesNotMatch(f.sent.at(-1)!.message, /Push nothing, even/);
    await answer(f, "#1", "card-result", opened);
    assert.match(f.comments.at(-1)!.text, /^\*\*Pull request updated\*\*/);
    f.remote.open!.head = "what they asked for";
    const { length } = f.sent;
    await f.pass(60);
    assert.equal(f.sent.length, length, "once");
  }
});

test("a question that only a person can answer, with all work pushed, does not start its author again", async () => {
  const f = await sent();
  ask(f, `${PULL}#1`);
  await f.pass(20);
  await answer(f, "#1", "card-result", { ...opened, status: "blocked" });
  f.cards[0]!.column = "To merge";
  const { length } = f.sent;
  await f.pass(60);
  assert.equal(f.column(1), "To merge");
  assert.equal(f.sent.length, length);
});

test("work that was pushed before its author stopped is not sent again when somebody else pushes to its branch", async () => {
  const f = await sent();
  ask(f, `${PULL}#1`);
  await f.pass(20);
  f.tips.set("card-1", "what they asked for");
  await answer(f, "#1", "card-result", opened);
  await answer(f, "Review", "card-review", PASS);
  f.remote.open!.head = "what they asked for";
  await answer(f, "#1", "card-result", { ...opened, status: "blocked" });
  f.cards[0]!.column = "To merge";
  const { length } = f.sent;
  await f.pass(20);
  f.remote.open!.head = "the base merged by a maintainer";
  await f.pass(60);
  assert.equal(f.column(1), "To merge");
  assert.equal(f.sent.length, length);
});

test("maintainers can ask as often as they want", async () => {
  const f = await sent();
  for (let i = 0; i < 6; i++) {
    ask(f, `${PULL}#${i}`);
    await f.pass(20);
    f.tips.set("card-1", `change ${i}`);
    await answer(f, "#1", "card-result", opened);
    await answer(f, "Review", "card-review", PASS);
    await answer(f, "#1", "card-result", opened);
    assert.equal(f.column(1), "To merge");
    assert.match(f.comments.at(-1)!.text, /updated/);
  }
});

test("a conflict goes to the author, and its merge is pushed without a review when the work is the same", async () => {
  const f = await sent();
  f.remote.open!.conflicts = true;
  await f.pass(20);
  assert.equal(f.column(1), "Working");
  assert.equal(f.comments.at(-1)!.text, `${PULL} conflicts with \`main\`.`);
  f.tips.set("card-1", "merged");
  f.remote.same = true;
  const { length } = f.started;
  await answer(f, "#1", "card-result", opened);
  assert.match(f.sent.at(-1)!.message, /update the open one/);
  await answer(f, "#1", "card-result", opened);
  assert.equal(f.column(1), "To merge");
  assert.equal(f.started.length, length);
});

test("a conflict that its author did not repair goes to a person, once", async () => {
  const f = await sent();
  f.remote.open!.conflicts = true;
  await f.pass(20);
  await answer(f, "#1", "card-result", opened);
  await f.pass(20);
  assert.equal(f.column(1), "Needs you");
  assert.match(f.comments.at(-1)!.text, /conflicts with `main`\. Its author was asked/);
  f.cards[0]!.column = "To merge";
  const { length } = f.comments;
  await f.pass(60);
  assert.equal(f.column(1), "To merge");
  assert.equal(f.comments.length, length);
  f.remote.merged.push(TIP);
  await f.pass(2);
  assert.equal(f.column(1), "Done");
});

test("what a maintainer asks waits for a slot of its author, and a detour of the card does not lose it", async () => {
  const f = await sent();
  f.config.maxThreads = 0;
  ask(f, `${PULL}#1`);
  await f.pass(30);
  const { length } = f.sent;
  f.restart();
  f.cards[0]!.column = "Ideas";
  await f.pass(30);
  assert.equal(f.sent.length, length);
  assert.equal(f.comments.filter((c) => /maintainers wrote/.test(c.text)).length, 1);
  f.config.maxThreads = 4;
  f.cards[0]!.column = "Ready";
  await f.pass(3);
  assert.match(f.sent.at(-1)!.message, /was put back to Ready[^]*pull\/1#1/);
  f.tips.set("card-1", "fixed");
  await answer(f, "#1", "card-result", opened);
  await answer(f, "Review", "card-review", PASS);
  await answer(f, "#1", "card-result", opened);
  const after = f.sent.length;
  await f.pass(60);
  assert.equal(f.sent.length, after, "and it is not asked twice");
});

test("what a maintainer writes while the pull request is being opened is heard later", async () => {
  const f = await reviewed((f) => {
    f.remote.owner = "pharo-project";
    f.config.sends = true;
  });
  f.remote.open = { url: PULL, head: TIP, base: "main", closedAt: null, conflicts: false, asks: [] };
  await f.pass(5);
  ask(f, `${PULL}#1`);
  await f.pass(5);
  await answer(f, "#1", "card-result", { status: "?" });
  assert.match(f.sent.at(-1)!.message, /no readable/);
  await answer(f, "#1", "card-result", opened);
  await f.pass(20);
  assert.match(f.sent.at(-1)!.message, /pull\/1#1/);
});

test("without its thread or its slots, what a maintainer asks goes to a person instead of a second pull request", async () => {
  for (const gone of [true, false]) {
    const f = await sent();
    if (gone) f.threads.delete(f.titled("#1").id);
    else for (const a of Object.values(f.config.accounts)) a.slots = 0;
    ask(f, `${PULL}#1`);
    await f.pass(30);
    assert.equal(f.column(1), "Needs you");
    assert.ok(f.comments.some((c) => /maintainers wrote/.test(c.text)));
    assert.match(f.comments.at(-1)!.text, gone ? /was deleted or archived/ : /no slot/);
    assert.equal(f.started.length, 2);
  }
});

test("a pull request closed without a merge ends its card after a day, unless it is opened again", async () => {
  const f = await sent();
  f.cards[1]!.open = false;
  f.remote.open!.closedAt = new Date(f.clock.now).toISOString();
  await f.pass(600);
  assert.equal(f.column(1), "To merge");
  f.remote.open!.closedAt = null;
  await f.pass(1000);
  assert.equal(f.column(1), "To merge");
  f.remote.open!.closedAt = new Date(f.clock.now).toISOString();
  await f.pass(1470);
  assert.equal(f.column(1), "Done");
  assert.ok(!f.cards[0]!.open);
  assert.match(f.comments.at(-1)!.text, /Closed there without a merge/);
});

test("a question of a maintainer waits for a person, and a merge ends the card meanwhile", async () => {
  const f = await sent();
  ask(f, `${PULL}#1`);
  await f.pass(20);
  await answer(f, "#1", "card-result", { ...DONE, status: "blocked", summary: "Is it wanted?" });
  assert.equal(f.column(1), "Needs you");
  f.remote.merged.push(TIP);
  await f.pass(2);
  assert.equal(f.column(1), "Done");
});

test("what the author did before its question is sent once a person answered", async () => {
  const f = await sent();
  ask(f, `${PULL}#1`);
  await f.pass(20);
  f.tips.set("card-1", "a part");
  await answer(f, "#1", "card-result", { ...DONE, status: "blocked", summary: "Is the other one wanted?" });
  await f.pass(30);
  assert.equal(f.column(1), "Needs you");
  f.cards[0]!.column = "To merge";
  await f.pass(20);
  assert.match(f.sent.at(-1)!.message, /finish what you were asked before/);
  await answer(f, "#1", "card-result", opened);
  await answer(f, "Review", "card-review", PASS);
  await answer(f, "#1", "card-result", opened);
  const { length } = f.sent;
  await f.pass(60);
  assert.equal(f.column(1), "To merge");
  assert.equal(f.sent.length, length);
});

test("a pull request merged without the newest commits goes to a person, once", async () => {
  const f = await sent();
  ask(f, `${PULL}#1`);
  await f.pass(20);
  f.tips.set("card-1", "a part");
  await answer(f, "#1", "card-result", { ...DONE, status: "blocked", summary: "Is the other one wanted?" });
  f.remote.merged.push(TIP);
  await f.pass(60);
  assert.equal(f.column(1), "Needs you");
  assert.equal(f.comments.filter((c) => /without the newer commits/.test(c.text)).length, 1);
});

test("what a maintainer asks waits for a card that writes the same files", async () => {
  const f = await sent("touches: src");
  f.card(3, "touches: src/core");
  await f.pass(2);
  assert.equal(f.column(3), "Working");
  ask(f, `${PULL}#1`);
  await f.pass(60);
  assert.equal(f.column(1), "To merge");
  f.finish(f.titled("#3"), "card-result", { ...DONE, status: "blocked" });
  await f.pass(3);
  assert.equal(f.column(1), "Working");
});

test("a card that waits for refused work does not start by itself", async () => {
  const f = await sent();
  f.remote.open!.closedAt = new Date(f.clock.now).toISOString();
  await f.pass(1500);
  assert.equal(f.column(1), "Needs you");
  assert.match(f.comments.at(-1)!.text, /#2 waits for this card/);
  assert.equal(f.column(2), "Ready");
});

test("what a review asked for reaches its author after a detour through Ideas or Needs you", async () => {
  for (const [through, verdict, asked] of [["Ideas", CHANGES, /breaks on empty/], ["Needs you", CHANGES, /breaks on empty/], ["Ideas", PASS, /Open its pull request/]] as const) {
    const f = await reviewed((f) => {
      f.remote.owner = "pharo-project";
      f.config.sends = ["pharo-project"];
    });
    f.tips.set("card-1", "changed");
    await answer(f, "#1", "card-result", DONE);
    if (through === "Needs you") f.config.reviewRounds = 1;
    // So that the message waits.
    f.config.maxThreads = 0;
    await answer(f, "Review", "card-review", verdict);
    f.config.maxThreads = 4;
    assert.equal(f.column(1), through === "Ideas" ? "Working" : "Needs you");
    if (through === "Ideas") {
      f.cards[0]!.column = "Ideas";
      await f.pass(3);
    }
    f.cards[0]!.column = "Ready";
    await f.pass(3);
    assert.match(f.sent.at(-1)!.message, /was put back to Ready/);
    assert.match(f.sent.at(-1)!.message, asked);
    assert.match(f.sent.at(-1)!.message, /Push nothing, even when a pull request is open/);
  }
});

test("the card gets what people need, and the agents get the rest", async () => {
  const f = fakes((c) => (c.reviewRounds = 2));
  f.card(1);
  await f.tick();
  const done = { ...DONE, summary: "It reads empty files.", notes: "Kept the old name.", friction: ["`x` answered nothing."], next: ["Read folders."] };
  await answer(f, "#1", "card-result", done);
  assert.equal(f.comments.at(-1)!.text, "**Work done by claude, on `card-1`.** It reads empty files.\n\nFriction:\n- `x` answered nothing.\n\nNext:\n- Read folders.");
  assert.match(f.started.at(-1)!.message, /# What the author says\n\nIt reads empty files\.\n\nNotes:\n- Kept the old name\./);
  await answer(f, "Review", "card-review", { verdict: "changes", summary: "", findings: [{ title: "It breaks on empty input", where: "a.ts:1", problem: "a long story", evidence: "ran it" }, { where: "b.ts:2", problem: "no title", evidence: "" }] });
  assert.equal(f.comments.at(-1)!.text, "**Review by codex: changes.**\n\n- It breaks on empty input\n- no title");
  assert.match(f.sent.at(-1)!.message, /1\. `a\.ts:1`: a long story\n {3}Evidence: ran it/);
  await answer(f, "#1", "card-result", { ...done, friction: [], next: [] });
  assert.match(f.sent.at(-1)!.message, /Notes:\n- Kept the old name\.\n\nChecks:\n- npm test → 3 pass/);
  assert.equal(f.comments.at(-1)!.text, "**Work done by claude, on `card-1`.** It reads empty files.");
});

test("a merge that GitHub refuses is tried again, then goes to a person", async () => {
  const f = await reviewed((f) => (f.remote.refusal = "the base branch policy prohibits the merge"));
  await f.pass(5);
  assert.equal(f.column(1), "Working");
  f.remote.refusal = null;
  await f.pass(3);
  assert.equal(f.column(1), "Done");
  const g = await reviewed((f) => (f.remote.refusal = "the base branch policy prohibits the merge"));
  await g.pass(32);
  assert.equal(g.column(1), "Needs you");
  assert.match(g.comments.at(-1)!.text, /policy prohibits/);
});

test("a merge that took effect without saying so is not made twice", async () => {
  const f = await reviewed((f) => Object.assign(f.remote, { refusal: "no answer in time", silent: true }));
  await f.pass(4);
  assert.deepEqual(f.remote.merged, [TIP]);
  assert.equal(f.column(1), "Done");
});

test("a branch without checks, or without its pull request, is not merged", async () => {
  for (const change of [{ checks: "none" }, { pull: null }] as const) {
    const f = await reviewed();
    Object.assign(f.remote, change);
    await f.pass(12);
    assert.match(f.sent.at(-1)!.message, /no open pull request, or no workflow/);
    assert.deepEqual(f.remote.merged, []);
    Object.assign(f.remote, { checks: "passed", pull: 7 });
    await answer(f, "#1", "card-result", DONE);
    await f.pass(3);
    assert.equal(f.column(1), "Done", "the same commit needs no second review");
  }
});

test("checks that failed for another reason than the merged work need no fix and no review", async () => {
  for (const tip of [TIP, "later main"]) {
    const f = await reviewed();
    await f.tick();
    f.remote.checks = { failed: ["test"] };
    await f.pass(2);
    f.remote.checks = "passed";
    f.remote.main = ["later main"];
    f.tips.set("card-1", tip);
    await answer(f, "#1", "card-result", DONE);
    await f.pass(3);
    assert.equal(f.column(1), "Done");
    assert.deepEqual(f.remote.merged, [TIP]);
    assert.equal(f.sent.length, 1);
  }
});

test("a card put back to Ready after its merge starts from there", async () => {
  const f = await reviewed();
  await f.pass(1);
  f.remote.checks = "running";
  await f.pass(3);
  f.cards[0]!.column = "Ideas";
  await f.pass(3);
  f.cards[0]!.column = "Ready";
  f.remote.checks = "passed";
  await f.pass(3);
  assert.match(f.sent.at(-1)!.message, /earlier work is merged, as `merge of/);
  await answer(f, "#1", "card-result", DONE);
  await f.pass(3);
  assert.equal(f.column(1), "Done");
  assert.deepEqual(f.remote.merged, [TIP]);
});

test("newer work after a merge is not wiped, and its reviewer is told where it starts", async () => {
  const f = await reviewed();
  await f.pass(1);
  f.remote.checks = "running";
  await f.pass(2);
  f.cards[0]!.column = "Ideas";
  await f.pass(3);
  f.cards[0]!.column = "Ready";
  await f.pass(3);
  assert.match(f.sent.at(-1)!.message, /reset --hard/);
  f.tips.set("card-1", "part 2");
  await answer(f, "#1", "card-result", { status: "blocked", summary: "Which one?" });
  await f.pass(3);
  f.cards[0]!.column = "Ready";
  await f.pass(3);
  assert.match(f.sent.at(-1)!.message, /holds newer work/);
  assert.doesNotMatch(f.sent.at(-1)!.message, /reset --hard/);
  f.remote.stale = true;
  await answer(f, "#1", "card-result", DONE);
  assert.match(f.sent.at(-1)!.message, /rebase --onto/);
  f.remote.stale = false;
  await answer(f, "#1", "card-result", DONE);
  f.restart();
  f.remote.checks = "passed";
  await f.tick();
  assert.match(f.sent.at(-1)!.message, /git diff base of part 2\.\.\.HEAD/);
  assert.deepEqual(f.remote.merged, [TIP]);
});

test("a person who writes as the work is merged goes on after the merge", async () => {
  const f = await reviewed();
  f.remote.checks = "running";
  f.remote.merged.push(TIP);
  f.resume(f.titled("#1"));
  f.tips.set("card-1", "also X");
  await f.tick();
  assert.equal(f.records()[0]!.merged, `merge of ${TIP}`);
});

test("a failure after the merge is told even when the author's thread is gone", async () => {
  const f = await reviewed();
  await f.tick();
  f.threads.delete(f.titled("#1").id);
  f.remote.checks = { failed: ["test"] };
  await f.pass(3);
  assert.equal(f.column(1), "Needs you");
  assert.match(f.comments.at(-1)!.text, /failed on the default branch: test\..*merged, as `merge of/);
});

test("the last comment says when the default branch is not protected", async () => {
  const f = await reviewed((f) => (f.remote.unprotected = "o/lib"));
  await f.pass(4);
  assert.equal(f.column(1), "Done");
  assert.match(f.comments.at(-1)!.text, /agent-board protect o\/lib/);
});

test("an answer is not lost when GitHub does not say whose repository it is", async () => {
  const f = fakes();
  f.card(1);
  await f.tick();
  const owner = Object.getOwnPropertyDescriptor(f.remote, "owner")!;
  const down = () => Object.defineProperty(f.remote, "owner", { configurable: true, get: () => { throw new Error("502"); } });
  down();
  await answer(f, "#1", "card-result", DONE);
  await f.pass(3);
  Object.defineProperty(f.remote, "owner", owner);
  await f.tick();
  down();
  await answer(f, "Review", "card-review", PASS);
  await f.pass(3);
  Object.defineProperty(f.remote, "owner", owner);
  await f.tick();
  assert.equal(f.column(1), "To merge");
  assert.equal(f.comments.length, 2);
  assert.equal(f.started.length, 2);
});

test("a card merged by a person has its threads put away, but not one that still runs", async () => {
  const f = fakes();
  f.card(1);
  f.card(2);
  await f.tick();
  f.finish(f.titled("#1"), "card-result", { status: "blocked", summary: "?" });
  for (const c of f.cards) c.open = false;
  await f.pass(4);
  assert.deepEqual(columns(f), ["Done", "Done"]);
  assert.deepEqual(f.settled, ["#1 Card 1"]);
});

const BOTH = ["#1 Card 1", "Review of #1: Card 1"];

test("the threads of a card that waits for its merge are put away once for each wait", async () => {
  const f = await sent();
  await f.pass(3);
  assert.equal(f.column(1), "To merge");
  assert.deepEqual(f.settled, BOTH);
  f.write(f.titled("#1"));
  await f.pass(3);
  f.titled("#1").status = "completed";
  await f.pass(3);
  assert.equal(f.settled.length, 2, "a person wrote there");
  ask(f, `${PULL}#comment-1`);
  await f.pass(20);
  assert.equal(f.column(1), "Working");
  assert.equal(f.settled.length, 2);
  await answer(f, "#1", "card-result", opened);
  await f.pass(3);
  assert.equal(f.column(1), "To merge");
  assert.deepEqual(f.settled, [...BOTH, ...BOTH]);
});

test("a thread where a person writes before it is put away stays, and goes on after a limit", async () => {
  for (const limited of [false, true]) {
    const f = await sent();
    f.write(f.titled("#1"));
    await f.pass(3);
    assert.deepEqual(f.settled, []);
    if (limited) {
      f.limit(f.titled("#1"), "codex-1");
      await f.pass(3);
      assert.deepEqual(f.settled, [], "T3 resumes it at the reset");
      f.resume(f.titled("#1"));
    }
    f.titled("#1").status = "completed";
    await f.pass(3);
    assert.deepEqual(f.settled, ["Review of #1: Card 1"]);
  }
});

test("a thread with a question stays, and a refusal of T3 is tried again and told once", async () => {
  const f = await sent();
  f.titled("Review").asks = true;
  await f.pass(3);
  assert.deepEqual(f.settled, []);
  f.titled("Review").asks = false;
  f.trouble.settle = true;
  await f.pass(3);
  assert.deepEqual(f.settled, []);
  assert.equal(f.lines.filter((l) => l.includes("put away later")).length, 1);
  f.trouble.settle = false;
  await f.pass(3);
  assert.deepEqual(f.settled, BOTH);
});

test("a card put aside keeps its thread in sight until its agent is done", async () => {
  const f = fakes();
  f.card(1);
  await f.tick();
  f.cards[0]!.column = "Ideas";
  await f.pass(3);
  assert.deepEqual(f.settled, []);
  f.finish(f.titled("#1"), "card-result", DONE);
  await f.pass(3);
  assert.deepEqual(f.settled, ["#1 Card 1"]);
  // Taken up again, then put aside again.
  f.cards[0]!.column = "Ready";
  await f.pass(3);
  assert.equal(f.column(1), "Working");
  f.cards[0]!.column = "Ideas";
  await f.pass(3);
  f.titled("#1").status = "completed";
  await f.pass(3);
  assert.deepEqual(f.settled, ["#1 Card 1", "#1 Card 1"]);
});

test("the rules of the board reach the author and the reviewer", async () => {
  const f = fakes((c) => (c.rules = "Write a README."));
  f.card(1);
  await f.tick();
  f.finish(f.titled("#1"), "card-result", DONE);
  await f.tick();
  for (const s of f.started) assert.match(s.message, /# Rules\n[^#]*\nWrite a README\./);
});

test("a rule under a heading reaches only the cards of that kind", () => {
  const rules = "Always.\n# ours\nChangelog.\n# others\nSmall.\n# reviews\nPolite.\n# all\n## Here\nWindows.";
  const kept = (house: Partial<House>) => rulesFor({ lands: false, sends: false, reviews: [], rules, ...house });
  assert.equal(kept({ lands: true }), "Always.\nChangelog.\n## Here\nWindows.");
  assert.equal(kept({ sends: true }), "Always.\nSmall.\n## Here\nWindows.");
  assert.equal(kept({ sends: true, reviews: [12] }), "Always.\nPolite.\n## Here\nWindows.");
  assert.equal(kept({}), "Always.\nChangelog.\nSmall.\n## Here\nWindows.");
});

test("what an agent says when it stops with parts left reaches the issue and the reviewer, and has an end", async () => {
  const f = fakes((c) => (c.reviewRounds = 2));
  f.card(1);
  await f.tick();
  f.finish(f.titled("#1"), "card-result", DONE);
  await f.tick();
  f.finish(f.titled("Review"), "card-review", { verdict: "changes", summary: "wrong", findings: [] });
  await f.tick();
  f.tips.set("card-1", "t1");
  f.finish(f.titled("#1"), "card-result", { ...DONE, status: "more", summary: "The first finding is mistaken." });
  await f.tick();
  assert.ok(f.comments.some((c) => /first finding is mistaken/.test(JSON.stringify(c))));
  f.finish(f.titled("#1"), "card-result", DONE);
  await f.tick();
  assert.match(f.sent.at(-1)!.message, /first finding is mistaken/);
  f.finish(f.titled("Review"), "card-review", { verdict: "changes", summary: "wrong", findings: [] });
  await f.tick();
  for (let i = 0; i < 30; i++) {
    assert.equal(f.column(1), "Working");
    f.tips.set("card-1", `u${i}`);
    f.finish(f.titled("#1"), "card-result", { ...DONE, status: "more" });
    await f.tick();
  }
  assert.equal(f.column(1), "Needs you");
});

test("a thread stops at the weekly reserve, and goes on after the reset", async () => {
  const f = fakes();
  f.card(1, "accounts: claude");
  await f.tick();
  const week = f.usage.get("claude-1")![1]!;
  week.usedPercent = 90;
  await f.pass(5);
  assert.equal(f.titled("#1").status, "interrupted");
  assert.equal(f.column(1), "Limited");
  assert.equal(f.sent.length, 0);
  // No usage for a moment is no reset.
  const reported = f.usage.get("claude-1")!;
  f.usage.delete("claude-1");
  await f.pass(2);
  assert.equal(f.sent.length, 0);
  f.usage.set("claude-1", reported);
  week.usedPercent = 0;
  await f.tick();
  assert.match(f.sent[0]!.message, /Continue where you left off/);
  assert.equal(f.column(1), "Working");
});

test("a person's run is not stopped at the reserve, and their stop is not undone", async () => {
  for (const blocked of [false, true]) {
    const f = fakes();
    f.card(1, "accounts: claude");
    await f.tick();
    if (blocked) await answer(f, "#1", "card-result", { status: "blocked", summary: "Which one?" });
    const week = f.usage.get("claude-1")![1]!;
    week.usedPercent = 90;
    await f.pass(2);
    f.resume(f.titled("#1"));
    await f.pass(3);
    assert.equal(f.titled("#1").status, "running");
    Object.assign(f.titled("#1"), { status: "interrupted", stopRequested: true });
    week.usedPercent = 0;
    await f.tick();
    assert.equal(f.sent.length, 0);
    assert.equal(f.column(1), "Needs you");
  }
});

test("a stop at the reserve that did not say it worked is still the dispatcher's", async () => {
  const f = fakes();
  f.card(1, "accounts: claude");
  await f.tick();
  f.trouble.interrupt = "after";
  f.usage.get("claude-1")![1]!.usedPercent = 90;
  await f.tick();
  f.restart();
  await f.pass(3);
  assert.equal(f.column(1), "Limited");
  f.usage.get("claude-1")![1]!.usedPercent = 0;
  await f.tick();
  assert.match(f.sent[0]!.message, /Continue where you left off/);
});

test("a message that may have arrived is not sent to an account at its reserve", async () => {
  for (const when of ["before", "after"] as const) {
    const f = fakes();
    f.card(1, "accounts: claude");
    await f.tick();
    f.trouble.send = when;
    await answer(f, "#1", "card-result", { ...DONE, status: "more" });
    f.trouble.send = null;
    f.usage.get("claude-1")![1]!.usedPercent = 90;
    await f.pass(10);
    assert.equal(f.sent.length, when === "after" ? 1 : 0);
    assert.notEqual(f.titled("#1").status, "running");
    assert.equal(f.column(1), "Limited");
    f.usage.get("claude-1")![1]!.usedPercent = 0;
    await f.pass(10);
    assert.equal(f.titled("#1").status, "running");
  }
});

test("a review that did not start is given to another account when the week ends", async () => {
  const f = fakes((c) => (c.accounts.codex!.weeklyReserve = 0));
  f.card(1, "accounts: claude");
  await f.tick();
  f.trouble.start = "before";
  await answer(f, "#1", "card-result", DONE);
  await f.tick();
  f.trouble.start = null;
  f.usage.get("codex-1")![1]!.usedPercent = 100;
  await f.pass(4);
  assert.equal(f.started.at(-1)!.instance, "claude-1");
  assert.match(f.started.at(-1)!.title, /^Review of #1/);
});

test("a finished turn is answered only once its account may go on", async () => {
  const f = fakes();
  f.card(1, "accounts: claude");
  await f.tick();
  f.usage.get("claude-1")![1]!.usedPercent = 90;
  f.finish(f.titled("#1"), "card-result", { ...DONE, status: "more" });
  await f.pass(3);
  assert.equal(f.sent.length, 0);
  assert.equal(f.column(1), "Limited");
  f.usage.get("claude-1")![1]!.usedPercent = 0;
  await f.tick();
  assert.equal(f.sent.length, 1);
});

test("the author's provider reviews when the week of the other one is over", async () => {
  for (const when of ["before", "during", "again"]) {
    const f = fakes((c) => (c.accounts.codex!.weeklyReserve = 0));
    const over = () => (f.usage.get("codex-1")![1]!.usedPercent = 100);
    f.card(1, "accounts: claude");
    await f.tick();
    if (when === "before") over();
    f.finish(f.titled("#1"), "card-result", DONE);
    await f.tick();
    if (when === "during") {
      over();
      Object.assign(f.titled("Review"), { status: "failed", errorClass: "usage_limit", limitResetAt: "2026-12-27T08:00:00Z" });
    }
    if (when === "again") {
      f.finish(f.titled("Review"), "card-review", CHANGES);
      await f.tick();
      over();
      f.tips.set("card-1", "fixed");
      f.finish(f.titled("#1"), "card-result", DONE);
    }
    await f.pass(4);
    const reviews = f.started.filter((s) => s.title.startsWith("Review"));
    assert.deepEqual(reviews.map((s) => s.instance), when === "before" ? ["claude-1"] : ["codex-1", "claude-1"], when);
    if (when === "again") assert.match(reviews.at(-1)!.message, /breaks on empty[^]*The author answered:\s+Did it/);
    else assert.doesNotMatch(reviews.at(-1)!.message, /The last findings/);
    f.finish([...f.threads.values()].at(-1)!, "card-review", PASS);
    await f.tick();
    assert.equal(f.column(1), "To merge", when);
  }
});

const flagged = { status: "failed", errorClass: "provider_error", error: "This content was flagged" };

test("safeguards that flag a message switch accounts on the first failure", async () => {
  for (const error of ["This model's safeguards flagged this message.", "Claude's safeguards flagged this message and stopped the reply"]) {
    const f = fakes();
    f.card(1);
    await f.tick();
    Object.assign(f.titled("#1"), { ...flagged, error });
    await f.tick();
    assert.equal(f.configured[0]?.instance, "codex-1");
    assert.equal(f.records()[0]!.retryAt, null);
  }
});

test("a safeguards question stops the run before changing the author or reviewer", async () => {
  for (const review of [false, true]) {
    const f = fakes();
    f.card(1);
    await f.tick();
    if (review) await answer(f, "#1", "card-result", DONE);
    const t = f.titled(review ? "Review" : "#1");
    Object.assign(t, { status: "waiting", asks: true, inputId: "q" });
    f.questions.set("q", "Opus 5.6's safeguards flagged this session. Switch to Opus 5.5 and keep going whenever this happens?");
    await f.tick();
    assert.equal(t.status, "interrupted");
    assert.equal(f.sent.length, 0, "the board never answers the provider's question");
    f.restart();
    await f.tick();
    assert.equal(f.column(1), "Working");
    if (review) {
      assert.equal(f.started.at(-1)!.instance, "claude-1");
      assert.deepEqual(f.settled, [t.title]);
    } else {
      assert.equal(f.configured[0]?.instance, "codex-1");
      assert.equal(f.sent[0]!.thread, t.id);
    }
  }
});

test("ordinary questions about filters still go to the person", async () => {
  const f = fakes();
  f.card(1);
  await f.tick();
  const t = f.titled("#1");
  Object.assign(t, { status: "waiting", asks: true, inputId: "q" });
  f.questions.set("q", "How should we display a request blocked by a safety filter?");
  await f.pass(3);
  assert.equal(f.column(1), "Needs you");
  assert.equal(t.status, "waiting");
  assert.equal(f.configured.length, 0);
});

test("a safety refusal changes the author in the same thread at once, even with one slot", async () => {
  const f = fakes((c) => (c.maxThreads = 1));
  f.card(1);
  await f.tick();
  const thread = f.titled("#1");
  Object.assign(thread, flagged);
  await f.tick();
  assert.deepEqual(f.configured, [{ id: thread.id, instance: "codex-1", model: "astra" }]);
  assert.deepEqual(f.sent.map((s) => s.thread), [thread.id]);
  assert.equal(f.started.length, 1);
  const r = f.records()[0]!;
  assert.equal(r.branch, "card-1");
  assert.equal(r.slot, "codex");
  assert.equal(r.retryAt, null);
  f.restart();
  await answer(f, "#1", "card-result", DONE);
  assert.equal(f.started[1]!.instance, "claude-1", "the refusal was for work, not review");
});

test("a refused card is finished by an account that takes no new card any more", async () => {
  const f = fakes();
  f.card(1);
  await f.tick();
  f.config.accounts.codex!.weeklyMax = 80;
  f.usage.get("codex-1")![1]!.usedPercent = 85;
  Object.assign(f.titled("#1"), flagged);
  await f.tick();
  assert.deepEqual(f.configured.map((c) => c.instance), ["codex-1"]);
  assert.equal(f.column(1), "Working");
});

test("a safety refusal replaces a reviewer at once, without returning to accounts that refused", async () => {
  const f = fakes((c) => (c.maxThreads = 1));
  f.card(1, "accounts: claude");
  await f.tick();
  await answer(f, "#1", "card-result", DONE);
  Object.assign(f.titled("Review"), flagged);
  await f.tick();
  assert.deepEqual(f.started.map((s) => s.instance), ["claude-1", "codex-1", "claude-1"]);
  assert.deepEqual(f.settled, ["Review of #1: Card 1"]);
  assert.equal(f.started.at(-1)!.base, TIP);
  f.restart();
  Object.assign([...f.threads.values()].at(-1)!, { ...flagged, error: "Request blocked by the safety filter" });
  await f.pass(10);
  assert.equal(f.column(1), "Needs you");
  assert.equal(f.started.length, 3);
  assert.equal(f.sent.length, 0);
});

test("a refused card waits through a pause or limit and keeps its model and account restrictions", async () => {
  const f = fakes();
  f.card(1, "accounts: claude, codex\nmodel: chosen");
  await f.tick();
  Object.assign(f.titled("#1"), { ...flagged, errorClass: "content_filter", error: null });
  f.config.paused = true;
  await f.pass(6);
  f.config.paused = false;
  f.usage.get("codex-1")![0]!.usedPercent = 100;
  f.restart();
  await f.pass(6);
  assert.equal(f.records()[0]!.slot, null);
  assert.equal(f.column(1), "Limited");
  assert.equal(f.sent.length, 0);
  f.usage.get("codex-1")![0]!.usedPercent = 0;
  await f.tick();
  assert.equal(f.configured[0]!.model, "chosen");
  Object.assign(f.titled("#1"), { ...flagged, error: "Your request was flagged for potential cybersecurity risk." });
  await f.pass(10);
  assert.equal(f.column(1), "Needs you");
  assert.equal(f.sent.length, 1);
});

test("the board never widens the allowed accounts or uses a review-only account after a refusal", async () => {
  for (const pinned of [true, false]) {
    const f = fakes();
    if (!pinned) f.config.accounts.codex!.weeklyMax = 0;
    f.card(1, pinned ? "accounts: claude" : "");
    await f.tick();
    Object.assign(f.titled("#1"), flagged);
    await f.pass(10);
    assert.equal(f.column(1), "Needs you");
    assert.match(f.comments.at(-1)!.text, /No other eligible account/);
    assert.equal(f.sent.length, 0);
    assert.equal(f.configured.length, 0);
  }
});

test("a refusal before a worktree exists starts another thread, and an unclear send is not repeated", async () => {
  for (const prepared of [true, false]) {
    const f = fakes();
    f.card(1);
    await f.tick();
    const thread = f.titled("#1");
    if (!prepared) thread.worktree = null;
    Object.assign(thread, { ...flagged, error: "The request violates our usage policy." });
    f.trouble.send = "after";
    await f.tick();
    f.restart();
    f.trouble.send = null;
    await f.pass(6);
    assert.equal(f.records()[0]!.account, "codex");
    assert.equal(f.configured.length, prepared ? 1 : 0);
    assert.equal(f.sent.length, prepared ? 1 : 0);
    assert.equal(f.started.length, prepared ? 1 : 2);
    assert.equal(f.records()[0]!.threadId === thread.id, prepared);
  }
});

test("a filter service outage follows the usual retry schedule", async () => {
  const f = fakes();
  f.card(1);
  await f.tick();
  Object.assign(f.titled("#1"), { ...flagged, error: "Safety filter service unavailable" });
  await f.tick();
  assert.ok(f.records()[0]!.retryAt);
  await f.pass(5);
  assert.equal(f.configured.length, 0);
  assert.equal(f.sent.length, 1);
});

test("a refused card uses a spare only after the remaining authors run out of room", async () => {
  for (const full of [false, true]) {
    const f = fakes((c) => {
      c.accounts.claude2 = { ...c.accounts.claude!, instance: "claude-2" };
      c.accounts.codex!.reviewer = true;
    });
    f.usage.set("claude-2", structuredClone(f.usage.get("claude-1")!));
    f.card(1);
    await f.tick();
    if (full) f.usage.get("claude-2")![0]!.usedPercent = 100;
    Object.assign(f.titled("#1"), flagged);
    await f.tick();
    assert.equal(f.configured[0]!.instance, full ? "codex-1" : "claude-2");
  }
});

test("a refusal can go to a free account of the same provider when the other provider is busy", async () => {
  const f = fakes((c) => (c.accounts.codex2 = { ...c.accounts.codex!, instance: "codex-2" }));
  f.usage.set("codex-2", structuredClone(f.usage.get("codex-1")!));
  f.card(1, "accounts: claude");
  await f.tick();
  await answer(f, "#1", "card-result", DONE);
  f.usage.get("claude-1")![0]!.usedPercent = 100;
  Object.assign(f.titled("Review"), { ...flagged, error: "flagged" });
  await f.tick();
  assert.deepEqual(f.started.map((s) => s.instance), ["claude-1", "codex-1", "codex-2"]);
});

test("a review that fails twice in a row goes to another account, once", async () => {
  const f = fakes();
  const refuse = () => {
    for (const t of f.threads.values()) if (t.title.startsWith("Review") && t.status === "running") Object.assign(t, { status: "failed", errorClass: "provider_error", error: "Provider unavailable" });
  };
  const reviews = () => f.started.filter((s) => s.title.startsWith("Review")).map((s) => s.instance);
  f.card(1, "accounts: claude");
  await f.tick();
  f.finish(f.titled("#1"), "card-result", DONE);
  await f.tick();
  refuse();
  await f.pass(4);
  assert.deepEqual(reviews(), ["codex-1"], "the first failure is tried again in its thread");
  await f.pass(4);
  refuse();
  await f.pass(3);
  assert.deepEqual(reviews(), ["codex-1", "claude-1"]);
  assert.equal(f.column(1), "Working");
  for (let i = 0; i < 4; i++) {
    refuse();
    await f.pass(70);
  }
  assert.deepEqual(reviews(), ["codex-1", "claude-1"], "the other one keeps it");
  f.finish([...f.threads.values()].at(-1)!, "card-review", PASS);
  await f.tick();
  assert.equal(f.column(1), "To merge");
});

test("a review that fails stays where it is while no other account has room", async () => {
  const f = fakes();
  f.card(1, "accounts: claude");
  await f.tick();
  f.finish(f.titled("#1"), "card-result", DONE);
  await f.tick();
  f.usage.get("claude-1")![0]!.usedPercent = 100;
  const fail = () => Object.assign(f.titled("Review"), { status: "failed", errorClass: "provider_error", error: "down" });
  fail();
  await f.pass(8);
  fail();
  await f.pass(3);
  assert.equal(f.started.length, 2);
  f.usage.get("claude-1")![0]!.usedPercent = 0;
  await f.pass(3);
  assert.equal(f.started.at(-1)!.instance, "claude-1", "it goes there once it has");
});

test("a review that fails leaves its provider, and comes back when the week of the other one is over", async () => {
  const f = fakes((c) => {
    c.accounts.codex2 = { ...c.accounts.codex!, instance: "codex-2" };
    c.accounts.claude!.weeklyReserve = 0;
    c.maxThreads = 1;
  });
  f.usage.set("codex-2", structuredClone(f.usage.get("codex-1")!));
  const last = () => [...f.threads.values()].at(-1)!;
  f.card(1, "accounts: claude");
  await f.tick();
  f.finish(f.titled("#1"), "card-result", DONE);
  await f.tick();
  assert.match(f.started.at(-1)!.instance, /codex/);
  for (let i = 0; i < 2; i++) {
    Object.assign(last(), { status: "failed", errorClass: "provider_error", error: "Provider unavailable" });
    await f.pass(8);
  }
  assert.deepEqual(f.started.slice(2).map((s) => s.instance), ["claude-1"], "with one thread at most, too");
  f.usage.get("claude-1")![1]!.usedPercent = 100;
  Object.assign(last(), { status: "failed", errorClass: "usage_limit", limitResetAt: "2026-12-27T08:00:00Z" });
  await f.pass(4);
  assert.match(f.started.at(-1)!.instance, /codex/);
});

test("an account kept for reviews takes a new card only while no other has room", async () => {
  const f = fakes((c) => (c.accounts.codex!.reviewer = true));
  f.card(1);
  f.card(2);
  await f.tick();
  assert.deepEqual(columns(f), ["Working", "Ready"], "the slot of the other is taken, but it has room");
  f.usage.get("claude-1")![0]!.usedPercent = 95;
  await f.tick();
  assert.deepEqual(f.started.map((s) => s.instance), ["claude-1", "codex-1"]);
});

test("above its weekly line, an account starts no card, but goes on with those it has and reviews", async () => {
  const f = fakes((c) => {
    c.accounts.claude!.weeklyMax = 80;
    c.accounts.codex!.weeklyMax = 0;
  });
  f.card(1);
  await f.tick();
  assert.deepEqual(f.started.map((s) => s.instance), ["claude-1"], "at 0, the other only reviews");
  f.usage.get("claude-1")![1]!.usedPercent = 85;
  f.card(2);
  await f.tick();
  assert.deepEqual(columns(f), ["Working", "Ready"]);
  assert.match(f.dispatcher.waiting.get(2)!, /claude: weekly limit 85% used, new cards stop at 80%; codex: it only reviews/);
  f.finish(f.titled("#1"), "card-result", DONE);
  await f.tick();
  assert.equal(f.started[1]!.instance, "codex-1", "it reviews all the same");
  f.finish(f.titled("Review of #1"), "card-review", { verdict: "changes", summary: "One.", findings: [{ where: "a:1", problem: "p", evidence: "e" }] });
  await f.tick();
  assert.equal(f.column(1), "Working");
  f.usage.get("codex-1")![0]!.usedPercent = 100;
  f.finish(f.titled("#1"), "card-result", DONE);
  await f.pass(20);
  assert.equal(f.started[2]!.instance, "claude-1", "a review starts above the line");
});

test("an account without slots here is never waited for", async () => {
  const f = fakes((c) => (c.accounts.codex!.slots = 0));
  f.card(1);
  f.card(2, "accounts: codex");
  await f.tick();
  assert.match(f.dispatcher.waiting.get(2)!, /codex: it has no slots on this computer/);
  f.usage.delete("codex-1");
  await answer(f, "#1", "card-result", DONE);
  assert.deepEqual(f.started.map((s) => s.instance), ["claude-1", "claude-1"], "its usage is not waited for either");
  f.config.accounts.codex!.slots = 1;
  f.config.accounts.claude!.slots = 0;
  await answer(f, "Review", "card-review", CHANGES);
  assert.equal(f.column(1), "Needs you", "only its author can go on with a card");
  assert.match(f.comments.at(-1)!.text, /gives claude no slot on this computer/);
});

/** A board with a planner and nothing Ready. */
function planned() {
  const f = fakes((c) => void (c.planner = { folder: "/ideas", brief: "Take the best idea.", accounts: ["claude"] }));
  return Object.assign(f, { plans: () => f.started.filter((s) => s.title.startsWith("Plan cards")) });
}

test("an idle account gets a planner, once, and its cards start when it is over", async () => {
  const f = planned();
  await f.pass(5);
  assert.equal(f.plans().length, 1);
  assert.equal(f.plans()[0]!.branch, "", "it works in the folder itself");
  assert.match(f.plans()[0]!.message, /Take the best idea/);
  f.card(1, "accounts: claude");
  await f.pass(3);
  assert.equal(f.column(1), "Ready", "the planner holds the only slot of its account");
  f.titled("Plan cards").status = "completed";
  await f.pass(2);
  assert.equal(f.column(1), "Working");
  assert.equal(f.settled.length, 1);
  f.cards[0]!.open = false;
  f.titled("#1").status = "completed";
  await f.pass(45);
  assert.equal(f.plans().length, 1, "not again so soon");
  await f.pass(15);
  assert.equal(f.plans().length, 2, "its card is over, and nothing is left to do");
});

test("while a card runs, or waits for its start or runs on another computer, the planner waits its hours", async () => {
  for (const [block, column] of [["accounts: claude", "Ready"], ["machine: pc", "Ready"], ["machine: pc", "Working"]] as const) {
    const f = planned();
    f.config.accounts.claude!.slots = 2;
    f.config.machines = { pc: {} };
    await f.tick();
    f.card(1, block, column);
    f.titled("Plan cards").status = "completed";
    await f.pass(200);
    assert.equal(f.plans().length, 1, `${block}, ${column}`);
    await f.pass(60);
    assert.equal(f.plans().length, 2, `${block}, ${column}`);
  }
});

test("the configuration says how soon the planner writes cards again", async () => {
  const f = planned();
  f.config.planner!.hours = 1;
  f.config.accounts.claude!.slots = 2;
  await f.tick();
  f.card(1, "accounts: claude");
  f.titled("Plan cards").status = "completed";
  await f.pass(2);
  assert.equal(f.column(1), "Working");
  await f.pass(50);
  assert.equal(f.plans().length, 1);
  await f.pass(15);
  assert.equal(f.plans().length, 2);
});

test("a planner that found nothing waits a day; one that failed, an hour", async () => {
  const f = planned();
  await f.tick();
  f.titled("Plan cards").status = "completed";
  await f.pass(23 * 60);
  assert.equal(f.plans().length, 1);
  await f.pass(2 * 60);
  assert.equal(f.plans().length, 2);
  Object.assign([...f.threads.values()].at(-1)!, { status: "failed", errorClass: "provider", error: "down" });
  await f.pass(50);
  assert.equal(f.plans().length, 2);
  await f.pass(20);
  assert.equal(f.plans().length, 3);
});

test("no planner while cards can start, the board is paused, enough are Ready, or no account has room", async () => {
  const busy = planned();
  busy.card(1, "accounts: claude");
  await busy.pass(5);
  assert.equal(busy.plans().length, 0);
  const paused = planned();
  paused.config.paused = true;
  await paused.pass(5);
  assert.equal(paused.plans().length, 0);
  const full = planned();
  for (const n of [1, 2, 3]) full.card(n, "depends: #800");
  await full.pass(5);
  assert.equal(full.plans().length, 0);
  const spent = planned();
  spent.usage.get("claude-1")![1]!.usedPercent = 95;
  await spent.pass(5);
  assert.equal(spent.plans().length, 0);
});

test("no new card and no planner while the computer is overloaded, and what has started goes on", async () => {
  const f = fakes();
  f.card(1, "accounts: claude");
  await f.tick();
  f.remote.machine = "the computer is overloaded";
  f.card(2, "accounts: codex");
  f.tips.set("card-1", "work");
  await answer(f, "#1", "card-result", DONE);
  assert.deepEqual(f.started.map((s) => s.title), ["#1 Card 1", "Review of #1: Card 1"], "the review starts, not the new card");
  assert.equal(f.dispatcher.waiting.get(2), "the computer is overloaded");
  assert.equal(f.column(2), "Ready");
  f.remote.machine = null;
  await f.tick();
  assert.equal(f.started.at(-1)!.title, "#2 Card 2");
  const planner = planned();
  planner.remote.machine = "the computer is overloaded";
  await planner.pass(5);
  assert.equal(planner.plans().length, 0);
  planner.remote.machine = null;
  await planner.pass(5);
  assert.equal(planner.plans().length, 1);
});

test("a planner whose start is unclear is found again, and one that never came is started again", async () => {
  const f = planned();
  f.trouble.start = "after";
  await f.tick();
  f.trouble.start = null;
  f.restart();
  await f.pass(30);
  assert.equal(f.plans().length, 1);
  const g = planned();
  g.trouble.start = "before";
  await g.pass(5);
  g.trouble.start = null;
  await g.pass(90);
  assert.equal(g.plans().length, 1);
});

test("a planner goes on when its account is refilled before the reset", async () => {
  const f = planned();
  await f.tick();
  f.limit(f.titled("Plan cards"), "claude-1");
  await f.pass(3);
  assert.equal(f.sent.length, 0);
  f.usage.get("claude-1")![0]!.usedPercent = 0;
  await f.pass(3);
  assert.equal(f.sent.length, 1);
});

test("a planner goes on after its limit, and stops at the reserve of its account or after a day", async () => {
  const f = planned();
  await f.tick();
  f.limit(f.titled("Plan cards"), "claude-1", new Date(f.clock.now + 30 * 60_000).toISOString());
  await f.pass(35);
  assert.equal(f.sent.length, 0, "T3 restarts it first");
  await f.pass(10);
  assert.equal(f.sent.length, 1);
  assert.equal(f.titled("Plan cards").status, "running");
  f.usage.get("claude-1")![1]!.usedPercent = 92;
  await f.pass(2);
  assert.equal(f.titled("Plan cards").status, "interrupted");
  assert.equal(f.settled.length, 1);
  const g = planned();
  await g.tick();
  g.titled("Plan cards").asks = true;
  await g.pass(15);
  assert.equal(g.titled("Plan cards").status, "interrupted", "nobody answers it");
  g.titled("Plan cards").asks = false;
  await g.pass(70);
  assert.equal(g.settled.length, 1);
  assert.equal(g.plans().length, 2);
});

test("the usage of the account of a stopped planner is read again", async () => {
  const f = planned();
  await f.tick();
  const { instance } = f.config.accounts.claude!;
  f.limit(f.titled("Plan cards"), instance);
  f.usage.get(instance)![0]!.usedPercent = 80;
  f.refreshed.length = 0;
  await f.pass(4);
  assert.deepEqual(f.refreshed, [instance, instance]);
});

test("a planner whose stop fails keeps its slot, and is stopped at the next look", async () => {
  const f = planned();
  await f.tick();
  f.trouble.interrupt = "before";
  await f.pass(9 * 60);
  assert.equal(f.titled("Plan cards").status, "running");
  assert.equal(f.plans().length, 1);
  f.trouble.interrupt = null;
  await f.pass(2);
  assert.equal(f.titled("Plan cards").status, "interrupted");
});

test("an idea that a planner completes counts as a card, and a question does not", async () => {
  for (const [column, plans] of [["Working", 2], ["Ideas", 1]] as const) {
    const f = planned();
    f.card(1, "accounts: codex", "Ideas");
    await f.tick();
    f.cards[0]!.column = column === "Working" ? "Ready" : column;
    await f.pass(3);
    assert.equal(f.column(1), column);
    f.titled("Plan cards").status = "completed";
    await f.pass(5 * 60);
    assert.equal(f.plans().length, plans);
  }
});

test("Dependabot's updates are merged once a day, away from the cards under way", async () => {
  const f = fakes();
  f.remote.owner = "o";
  f.card(1, "", "Done");
  f.card(2, "", "Ideas", "/elsewhere");
  await f.pass(60);
  assert.deepEqual(f.updated, ["o/r", "o/repo", "o/elsewhere"]);
  assert.ok(f.lines.includes("o/repo: merged Bump"));
  f.card(3);
  await f.pass(24 * 60);
  assert.deepEqual(f.updated.slice(3), ["o/r", "o/elsewhere"], "#3 works in the other one");
  f.cards[2]!.body = "Rewritten under way";
  f.config.board.repository = "O/Repo";
  await f.pass(24 * 60);
  assert.deepEqual(f.updated.slice(5), ["o/elsewhere"], "whatever its issue says now, and however its name is written");
  const g = fakes();
  g.remote.owner = "somebody";
  g.card(1, "", "Done");
  await g.pass(5);
  assert.deepEqual(g.updated, ["o/r"], "somebody else's repository is left alone");
});

test("a card in To merge is done once a person merged its work, and the next one starts", async () => {
  const f = await reviewed((f) => (f.remote.owner = null));
  await f.pass(5);
  assert.equal(f.column(1), "To merge");
  assert.equal(f.column(2), "Ready");
  const told = f.comments.length;
  // The agent went on with the branch after its review.
  f.tips.set("card-1", "more");
  f.remote.merged.push("tip of card-1");
  await f.pass(3);
  assert.equal(f.column(1), "To merge", "a part of the work is not merged");
  f.remote.merged.push("more");
  await f.pass(3);
  assert.equal(f.column(1), "Done");
  assert.equal(f.cards[0]!.open, false);
  assert.equal(f.comments.length, told + 1);
  assert.match(f.comments.at(-1)!.text, /as `merge of more`/);
  assert.equal(f.column(2), "Working");
  assert.deepEqual(f.records().map((r) => r.number), [2]);
});

test("merged work is not done while its agent still writes, or once a person took the card back", async () => {
  const f = await reviewed((f) => (f.remote.owner = null));
  f.remote.merged.push("tip of card-1");
  f.cards[0]!.column = "Ideas";
  await f.pass(10);
  assert.equal(f.column(1), "Ideas");
  f.cards[0]!.column = "To merge";
  f.resume(f.titled("#1"));
  await f.pass(10);
  assert.equal(f.column(1), "To merge");
  f.limit(f.titled("#1"), "claude-1");
  await f.pass(10);
  assert.equal(f.column(1), "To merge", "what a person asked for in T3 still waits");
  f.titled("#1").status = "completed";
  await f.pass(3);
  assert.equal(f.column(1), "Done");
});

test("a compaction by T3 that a limit stopped holds no merged work back", async () => {
  const f = await reviewed((f) => (f.remote.owner = null));
  await f.pass(5);
  assert.equal(f.column(1), "To merge");
  f.compact(f.titled("#1"));
  f.limit(f.titled("#1"), "claude-1");
  f.remote.merged.push("tip of card-1");
  await f.pass(3);
  assert.equal(f.column(1), "Done");
});

test("a compaction by T3 is no answer to a card that needs a person", async () => {
  for (const end of ["running", "completed", "limited", "resumed"]) {
    const f = fakes();
    f.card(1);
    await f.tick();
    await answer(f, "#1", "card-result", { status: "blocked", summary: "Which one?" });
    await f.pass(2);
    const thread = f.titled("#1");
    const told = f.comments.length;
    f.compact(thread);
    if (end === "completed") thread.status = "completed";
    if (end === "limited" || end === "resumed") f.limit(thread, "claude-1");
    await f.pass(3);
    if (end === "resumed") f.resume(thread);
    await f.pass(3);
    assert.deepEqual([f.column(1), f.comments.length], ["Needs you", told], end);
    if (end === "running") {
      // Ready reaches the agent, which T3 lets finish first.
      f.cards[0]!.column = "Ready";
      await f.pass(2);
      assert.equal(f.sent.length, 1);
    } else if (end === "completed") f.write(thread);
    else continue;
    await f.pass(2);
    assert.equal(f.column(1), "Working", end);
  }
});

test("a review whose idle thread T3 could not compact at its limit goes to another account", async () => {
  const f = fakes((c) => {
    c.accounts.other = { ...c.accounts.codex!, instance: "codex-2" };
    c.reviewRounds = 3;
  });
  f.usage.set("codex-2", structuredClone(f.usage.get("codex-1")!));
  f.card(1);
  await f.tick();
  await answer(f, "#1", "card-result", DONE);
  const first = f.started.at(-1)!.instance;
  await answer(f, "Review", "card-review", CHANGES);
  const reviewer = f.titled("Review");
  f.compact(reviewer);
  f.limit(reviewer, first);
  await answer(f, "#1", "card-result", DONE);
  await f.pass(3);
  const reviews = f.started.filter((s) => s.title.startsWith("Review"));
  assert.equal(reviews.length, 2);
  assert.notEqual(reviews[1]!.instance, first);
});

test("merged work is not done while the author still writes since the review", async () => {
  const f = fakes();
  f.card(1);
  await f.tick();
  await answer(f, "#1", "card-result", DONE);
  f.resume(f.titled("#1"));
  await answer(f, "Review", "card-review", PASS);
  f.remote.merged.push("tip of card-1");
  await f.pass(5);
  assert.equal(f.column(1), "To merge");
  f.titled("#1").status = "completed";
  await f.pass(3);
  assert.equal(f.column(1), "Done");
});

test("a merge is told once, whatever the board refuses, and a card taken back stays open", async () => {
  for (const back of [null, "Ideas", "Needs you", "Ready"] as const) {
    const f = await reviewed((f) => (f.remote.owner = null));
    const told = f.comments.length;
    f.remote.merged.push("tip of card-1");
    f.trouble.move = 3;
    await f.tick(1);
    f.restart();
    if (back) f.cards[0]!.column = back;
    f.config.paused = true;
    await f.pass(30);
    assert.equal(f.column(1), back ?? "Done");
    assert.equal(f.cards[0]!.open, back !== null);
    assert.equal(f.comments.length, told + 1);
  }
});

test("each computer takes its own cards, and leaves those of the others alone", async () => {
  const f = fakes((c) => void (c.machines = { pc: { wake: ["wake-pc", "60"] } }));
  f.card(1, "machine: pc");
  f.card(2);
  f.card(3, "machine: pc", "Working");
  await f.tick();
  assert.deepEqual(f.started.map((s) => s.title), ["#2 Card 2"]);
  assert.equal(f.dispatcher.waiting.get(1), "runs on pc");
  assert.deepEqual([f.column(1), f.column(3)], ["Ready", "Working"]);
  assert.equal(f.comments.length, 0);

  const pc = fakes((c) => void (c.machine = "pc"));
  pc.card(1, "machine: pc");
  pc.card(2);
  pc.card(3, "", "Working");
  await pc.tick();
  assert.deepEqual(pc.started.map((s) => s.title), ["#1 Card 1"]);
  assert.equal(pc.dispatcher.waiting.get(2), "runs on the computer without a name");
  assert.equal(pc.column(3), "Working");
  assert.deepEqual(pc.updated, []);
});

test("a card waits for one of another computer that writes the same files", async () => {
  const f = fakes((c) => void (c.machines = { pc: {} }));
  f.card(1, "machine: pc\ntouches: src", "Limited");
  f.card(2, "touches: src/a");
  await f.tick();
  assert.equal(f.dispatcher.waiting.get(2), "another card writes the same files");
  f.cards[0]!.column = "To merge";
  await f.tick();
  assert.equal(f.started.length, 1);
});

test("another computer is woken for its cards: at once for a new one, then once an hour", async () => {
  const f = fakes((c) => void (c.machines = { pc: { wake: ["wake-pc"] } }));
  f.card(1);
  f.card(2, "machine: pc\ndepends: 1");
  await f.pass(3);
  assert.equal(f.woke.length, 0);
  f.cards[0]!.column = "Done";
  f.cards[0]!.open = false;
  await f.pass(59);
  assert.deepEqual(f.woke, [["wake-pc"]]);
  f.cards[1]!.column = "Limited";
  await f.pass(3);
  assert.equal(f.woke.length, 2);
  f.card(3, "machine: pc");
  await f.pass(3);
  assert.equal(f.woke.length, 3);
  f.config.paused = true;
  await f.pass(120);
  assert.equal(f.woke.length, 3);
});

test("a computer stays awake while it has a card to start or under way", async () => {
  const f = fakes((c) => void (c.machine = "pc"));
  f.card(1);
  await f.tick();
  assert.equal(f.awake.on, false);
  f.card(3, "machine: pc\ndepends: 1");
  await f.tick();
  assert.equal(f.awake.on, false, "it cannot start");
  f.card(2, "machine: pc");
  await f.tick();
  assert.equal(f.awake.on, true);
  f.finish(f.titled("#2"), "card-result", { status: "blocked", summary: "no key", checks: [], pullRequest: null });
  await f.pass(3);
  assert.equal(f.column(2), "Needs you");
  assert.equal(f.awake.on, false);
});

/** What a person does to send a card on. */
const send = (f: ReturnType<typeof fakes>, column: Column | null = "Ready") => {
  const card = f.cards[0]!;
  card.body = card.body.replace("repo: /repo", "repo: /repo\nmachine: pc");
  if (column) card.column = column;
};

test("a card goes on where a person sends it, and its agent here stops", async () => {
  for (const state of ["running", "limited", "blocked", "interrupt fails"]) {
    const f = fakes((c) => void (c.machines = { pc: {} }));
    f.card(1);
    await f.tick();
    const thread = f.titled("#1");
    if (state === "limited") f.limit(thread, "claude-1");
    if (state === "blocked") f.finish(thread, "card-result", { status: "blocked", summary: "no Windows", checks: [], pullRequest: null });
    if (state === "interrupt fails") f.trouble.interrupt = "before";
    if (state !== "running") await f.pass(3);
    send(f);
    await f.tick();
    if (state === "interrupt fails") {
      assert.equal(f.records().length, 1, "tried again");
      f.trouble.interrupt = null;
    }
    await f.pass(3);
    assert.deepEqual(f.records(), [], state);
    assert.notEqual(thread.status, "running");
    assert.deepEqual(f.settled, ["#1 Card 1"], state);
    assert.equal(f.started.length, 1);
    assert.equal(f.column(1), "Ready");
  }
});

test("a computer that slept forgets a card that went on elsewhere, whatever became of it", async () => {
  const f = fakes((c) => void (c.machines = { pc: {} }));
  f.card(1);
  await f.tick();
  f.finish(f.titled("#1"), "card-result", { status: "blocked", summary: "no Windows", checks: [], pullRequest: null });
  await f.pass(3);
  send(f, "To merge");
  f.remote.merged.push("tip of card-1");
  const said = f.comments.length;
  await f.pass(3);
  assert.deepEqual(f.records(), []);
  assert.deepEqual([f.column(1), f.cards[0]!.open, f.comments.length], ["To merge", true, said]);
});

test("of two Ready cards on the same files, the higher one starts, on whichever computer", async () => {
  const f = fakes((c) => void (c.machines = { pc: {} }));
  f.card(1, "machine: pc\ntouches: src");
  f.card(2, "touches: src/a");
  f.card(3, "touches: docs");
  f.card(4, "machine: pc\ntouches: docs");
  await f.tick();
  assert.deepEqual(f.started.map((s) => s.title), ["#3 Card 3"]);
  const pc = fakes((c) => void (c.machine = "pc"));
  pc.cards.push(...structuredClone(f.cards).map((c) => ({ ...c, column: "Ready" as const })));
  await pc.tick();
  assert.deepEqual(pc.started.map((s) => s.title), ["#1 Card 1"]);
});

test("another computer counts for updates and not for the planner, and is woken once a day for a merge", async () => {
  const f = fakes((c) => {
    c.machines = { pc: { wake: ["wake-pc"] } };
    c.planner = { folder: "/ideas", brief: "Take the best idea." };
  });
  f.remote.owner = "o";
  f.card(1, "machine: pc", "Needs you");
  for (const n of [2, 3, 4]) f.card(n, "machine: pc\ndepends: 1");
  await f.tick();
  assert.deepEqual(f.updated, ["o/r"]);
  assert.match(f.dispatcher.planner, /^runs on/);
  assert.equal(f.woke.length, 0);
  f.cards[0]!.column = "To merge";
  await f.pass(23 * 60);
  assert.equal(f.woke.length, 1);
  await f.pass(120);
  assert.equal(f.woke.length, 2);
});

test("a card stays when only its block breaks, or when the computer gets another name", async () => {
  const pc = fakes((c) => void (c.machine = "pc"));
  pc.card(1, "machine: pc");
  await pc.tick();
  const { body } = pc.cards[0]!;
  pc.cards[0]!.body = body.replace("```card", "```");
  await pc.pass(3);
  assert.equal(pc.titled("#1").status, "running");
  pc.cards[0]!.body = body;
  pc.config.machine = "other";
  await pc.pass(3);
  assert.equal(pc.titled("#1").status, "running");
  assert.equal(pc.records().length, 1);
});

test("a card that lands goes on elsewhere until it is merged, and then ends here", async () => {
  for (const merged of [false, true]) {
    const f = fakes((c) => void (c.machines = { pc: {} }));
    f.remote.owner = "o";
    f.card(1);
    await f.tick();
    f.finish(f.titled("#1"), "card-result", DONE);
    await f.pass(2);
    f.finish(f.titled("Review of #1"), "card-review", PASS);
    if (!merged) f.remote.checks = "running";
    for (let i = 0; i < 10 && !(merged ? f.records()[0]!.merged : f.records()[0]!.landing); i++) {
      if (merged && f.remote.merged.length) f.remote.checks = "running";
      await f.tick();
    }
    assert.equal(f.records()[0]!.landing, true);
    send(f, null);
    f.remote.checks = "running";
    await f.pass(3);
    assert.equal(f.records().length, merged ? 1 : 0);
    f.remote.checks = "passed";
    await f.pass(5);
    assert.equal(f.cards[0]!.open, !merged);
  }
});

test("a card under way whose block breaks is left alone when another computer may run it", async () => {
  const f = fakes((c) => void (c.machines = { pc: {} }));
  f.card(1, "machine: pc", "Working");
  f.cards[0]!.body = "nothing to read";
  await f.pass(10);
  assert.deepEqual([f.column(1), f.comments.length], ["Working", 0]);
  f.cards[0]!.column = "Ready";
  await f.pass(3);
  assert.deepEqual([f.column(1), f.comments.length], ["Needs you", 1]);
});

test("the board says how the accounts are used, and a change counts at the next look", async () => {
  const f = fakes();
  f.uses("claude: reviews\ncodex: reviews");
  f.card(1);
  await f.tick();
  assert.equal(f.column(1), "Ready");
  f.uses("claude: reviews\ncodex: cards, keep 0%");
  await f.tick();
  assert.deepEqual(f.started.map((s) => s.instance), ["codex-1"]);
  assert.equal(f.column(99), "Ideas", "that issue is no card");
  assert.equal(f.comments.length, 0);
  assert.equal(f.lines.filter((l) => l.startsWith("accounts")).length, 2);
});

test("that issue is no card in Ready either, and without it config.json counts", async () => {
  const f = fakes((c) => (c.accounts.claude!.weeklyMax = 0));
  f.uses("claude: cards\ncodex: off");
  f.cards[0]!.column = "Ready";
  f.card(1);
  await f.tick();
  assert.equal(f.column(99), "Ready");
  assert.deepEqual(f.started.map((s) => s.instance), ["claude-1"]);
  f.cards[0]!.open = false;
  f.card(2);
  await f.tick();
  assert.deepEqual(f.started.map((s) => s.instance), ["claude-1", "codex-1"]);
});

test("the agents of an account that is off stop, and go on once it is used again", async () => {
  const f = fakes();
  f.card(1, "accounts: claude");
  await f.tick();
  f.uses("claude: off");
  await f.pass(3);
  assert.equal(f.titled("#1").status, "interrupted");
  assert.equal(f.column(1), "Limited");
  assert.match(f.lines.join("\n"), /#1 stops: claude is off/);
  f.card(2, "accounts: claude");
  await f.tick();
  assert.match(f.dispatcher.waiting.get(2)!, /claude: it is off/);
  assert.equal(f.sent.length, 0);
  f.uses("claude: cards");
  await f.tick();
  assert.match(f.sent[0]!.message, /Continue where you left off/);
  assert.equal(f.column(1), "Working");
});

test("a line that cannot be read is told once on the issue, by one computer", async () => {
  const f = fakes();
  f.uses("claude: card");
  f.trouble.comment = "before";
  await f.tick();
  f.trouble.comment = null;
  await f.pass(3);
  f.restart();
  await f.pass(3);
  assert.deepEqual(f.comments.map((c) => c.card), [99]);
  assert.match(f.comments[0]!.text, /`claude: card` cannot be read/);
  const g = fakes((c) => (c.machine = "attic"));
  g.uses("claude: card");
  await g.pass(3);
  assert.equal(g.comments.length, 0);
});

test("an account kept as a spare plans cards only while no other has room", async () => {
  const f = fakes((c) => void (c.planner = { folder: "/ideas", brief: "Take the best idea." }));
  f.uses("claude: reviews\ncodex: spare");
  await f.tick();
  assert.deepEqual(f.started.map((s) => s.instance), ["codex-1"]);
});

test("an account that is off is never waited for, whatever T3 reports of it", async () => {
  const f = fakes((c) => (c.maxThreads = 1));
  f.card(1, "accounts: claude");
  await f.tick();
  f.usage.set("claude-1", [f.usage.get("claude-1")![0]!]);
  f.uses("claude: off");
  f.card(2);
  await f.pass(3);
  assert.equal(f.titled("#1").status, "interrupted", "without a weekly window too");
  assert.equal(f.titled("#2").status, "running", "it takes the place of the one that stopped");
  f.usage.delete("claude-1");
  f.card(3, "accounts: claude");
  await answer(f, "#2", "card-result", DONE);
  assert.equal(f.started.at(-1)!.instance, "codex-1", "it reviews, and the other is not waited for");
  await f.pass(200);
  assert.equal(f.column(3), "Ready");
});

test("a review on an account that is off goes to another one", async () => {
  const f = fakes();
  f.card(1, "accounts: claude");
  await f.tick();
  await answer(f, "#1", "card-result", DONE);
  assert.equal(f.started.at(-1)!.instance, "codex-1");
  f.usage.set("codex-1", [f.usage.get("codex-1")![0]!]);
  f.uses("codex: off");
  await f.pass(5);
  assert.equal(f.started.at(-1)!.instance, "claude-1");
});

test("an account switched off and on does not look refilled", async () => {
  const f = fakes();
  f.card(1, "accounts: claude");
  await f.tick();
  f.limit(f.titled("#1"), "claude-1");
  f.usage.get("claude-1")![0]!.usedPercent = 97;
  f.uses("claude: off");
  await f.pass(3);
  f.uses("claude: cards");
  await f.pass(3);
  assert.equal(f.sent.length, 0);
});

test("no account may do anything: a card waits, and nobody is asked", async () => {
  const f = fakes();
  f.card(1, "accounts: claude");
  await f.tick();
  f.finish(f.titled("#1"), "card-result", DONE);
  f.uses("claude: off\ncodex: off");
  await f.pass(200);
  assert.equal(f.column(1), "Limited");
  f.uses("claude: off\ncodex: reviews");
  await f.pass(2);
  assert.equal(f.started.at(-1)!.instance, "codex-1");
});

test("a review under way goes on in its thread after every account was off", async () => {
  const f = fakes();
  f.card(1, "accounts: claude");
  await f.tick();
  await answer(f, "#1", "card-result", DONE);
  f.uses("claude: off\ncodex: off");
  await f.pass(5);
  assert.equal(f.titled("Review of #1").status, "interrupted");
  f.uses("claude: cards\ncodex: cards");
  await f.pass(2);
  assert.equal(f.started.length, 2);
  assert.equal(f.titled("Review of #1").status, "running");
});

test("an account without usage is told about when the only other one is off", async () => {
  const f = fakes();
  f.uses("claude: off");
  f.usage.delete("codex-1");
  f.card(1);
  await f.pass(200);
  assert.equal(f.column(1), "Needs you");
  assert.match(f.comments.at(-1)!.text, /codex/);
  assert.doesNotMatch(f.comments.at(-1)!.text, /claude/);
});

test("a reviewer gets the card again only when it changed", async () => {
  const f = fakes((c) => (c.reviewRounds = 3));
  f.card(1);
  await f.tick();
  await answer(f, "#1", "card-result", DONE);
  await answer(f, "Review", "card-review", CHANGES);
  f.tips.set("card-1", "second");
  await answer(f, "#1", "card-result", DONE);
  assert.doesNotMatch(f.sent.at(-1)!.message, /The card changed/);
  await answer(f, "Review", "card-review", CHANGES);
  f.cards[0]!.body += "\nAlso read folders.";
  f.tips.set("card-1", "third");
  await answer(f, "#1", "card-result", DONE);
  assert.match(f.sent.at(-1)!.message, /The card changed[^]*Also read folders/);
});

test("a card that changed back since its reviewer read it from Ready is given again", async () => {
  const f = fakes((c) => (c.reviewRounds = 3));
  f.card(1);
  await f.tick();
  await answer(f, "#1", "card-result", DONE);
  const { body } = f.cards[0]!;
  while (f.column(1) !== "Needs you") await answer(f, "Review", "card-review", { verdict: "?" });
  f.cards[0]!.body += "\nAlso read folders.";
  f.cards[0]!.column = "Ready";
  await f.pass(3);
  assert.match(f.sent.at(-1)!.message, /put back to Ready[^]*continue your review/);
  f.cards[0]!.body = body;
  await answer(f, "Review", "card-review", CHANGES);
  f.tips.set("card-1", "second");
  await answer(f, "#1", "card-result", DONE);
  assert.match(f.sent.at(-1)!.message, /The card changed/);
});

test("the card shows its pull request once", async () => {
  const f = fakes();
  f.card(1);
  await f.tick();
  const pullRequest = "https://github.com/o/r/pull/7";
  f.tips.set("card-1", "first");
  await answer(f, "#1", "card-result", { ...DONE, status: "more", pullRequest });
  f.tips.set("card-1", "second");
  await answer(f, "#1", "card-result", { ...DONE, pullRequest });
  assert.equal(f.comments.filter((c) => c.text.includes(pullRequest)).length, 1);
});

test("a record saved with the earlier words is still one that posts its reviews", () => {
  assert.ok(isPosting({ asked: "Your reviews were checked by another agent. Now post them, one after the other." } as CardRecord));
  assert.ok(isPosting({ asked: toPost } as CardRecord));
  assert.ok(!isPosting({ asked: "Fix this." } as CardRecord));
});
