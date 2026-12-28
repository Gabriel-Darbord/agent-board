// Hours of random trouble, then calm: whatever happened, no card runs twice, no account takes more
// than its slots, and every card ends with its review or with a person who was told why.
// SEEDS=2000 node --test test/random.test.ts tries more of them.
import assert from "node:assert/strict";
import { test } from "node:test";
import { CHANGES, DONE, fakes, PASS } from "./fakes.ts";

const SEEDS = Number(process.env.SEEDS ?? 60);
const TROUBLE = 400;
const CALM = 900;

function random(seed: number) {
  let state = (seed * 7919) >>> 0;
  return () => (state = (state * 1664525 + 1013904223) >>> 0) / 2 ** 32;
}

async function run(seed: number): Promise<void> {
  const next = random(seed);
  const chance = (p: number) => next() < p;
  const one = <T>(from: T[]) => from[Math.floor(next() * from.length)];
  const f = fakes((c) => {
    c.reviewRounds = 2;
    c.accounts.claude!.slots = 2;
    if (seed % 2 === 0) c.planner = { folder: "/ideas", brief: "Take the best idea." };
  });
  if (seed % 3 === 0) f.remote.owner = "o";
  // The pull requests of somebody else's repository, whose maintainers write now and then.
  const foreign = seed % 3 === 1;
  if (foreign) Object.assign(f.remote, { owner: "them", open: { url: "u", head: "a", base: "main", closedAt: null, conflicts: false, asks: [] } });
  if (foreign) f.config.sends = true;
  const history: string[] = [];
  /** The minute at which the week of an instance starts again. */
  const weeks = new Map<string, number>();
  let minute = 0;
  let answers = 0;
  /** Once a person puts a card aside or writes to a stopped agent, more agents may run than slots. */
  let person = false;
  const note = (what: string) => void history.push(`${minute}: ${what}`);
  const fail = (what: string) => assert.fail(`seed ${seed}, minute ${minute}: ${what}\n${history.slice(-40).join("\n")}`);
  const instanceOf = (title: string) => f.started.findLast((s) => s.title === title)!.instance;

  for (let n = 1; n <= 6; n++) f.card(n, chance(0.3) ? "touches: src" : chance(0.3) ? "accounts: codex" : "");

  const look = async () => {
    await f.tick(1);
    const running = [...f.threads.values()].filter((t) => t.status === "running");
    if (new Set(running.map((t) => t.title)).size < running.length) fail("a card runs twice");
    if (person) return;
    for (const [name, account] of Object.entries(f.config.accounts)) {
      if (running.filter((t) => instanceOf(t.title) === account.instance).length > account.slots) fail(`${name} has too many threads`);
    }
  };
  const resets = () => {
    for (const [instance, [session, week]] of f.usage) {
      if (minute === weeks.get(instance)) week!.usedPercent = 10;
      if (session!.usedPercent < 100 || Date.parse(session!.resetsAt!) > f.clock.now) continue;
      session!.usedPercent = 0;
      if (chance(0.5)) for (const t of f.threads.values()) if (t.errorClass === "usage_limit" && t.limitResetAt && instanceOf(t.title) === instance) f.resume(t);
    }
  };
  const answer = (title: string, good: boolean): [string, object] => {
    const summary = `Answer ${++answers}`;
    note(`${title}: ${summary}`);
    const card = /^#(\d+)/.exec(title)?.[1];
    if (card && chance(0.8)) f.tips.set(`card-${card}`, summary);
    if (title.startsWith("Review") && f.remote.owner) f.remote.same = chance(0.5);
    return title.startsWith("Review") ? ["card-review", { ...(good || chance(0.5) ? PASS : CHANGES), summary }] : ["card-result", { ...DONE, pullRequest: foreign && (good || chance(0.8)) ? "u" : null, status: good || chance(0.8) ? "done" : chance(0.5) ? "more" : "blocked", summary }];
  };

  let github = 0;
  let t3 = 0;
  for (; minute < TROUBLE; minute++) {
    resets();
    for (const t of f.threads.values()) {
      if (t.status !== "running") continue;
      if (t.asks) {
        if (chance(0.1)) t.asks = false;
        continue;
      }
      const event = next();
      if (event >= 0.056) continue;
      if (event < 0.04) f.finish(t, ...answer(t.title, false));
      else if (event < 0.045) Object.assign(t, { status: "failed", error: "x", worktree: chance(0.3) ? null : t.worktree });
      else if (event < 0.048) f.limit(t, instanceOf(t.title), new Date(f.clock.now + 90 * 60_000).toISOString());
      else if (event < 0.05) t.status = "cancelled";
      else if (event < 0.052) t.asks = true;
      else {
        t.status = "completed";
        f.replies.set(t.id, "Hm.");
      }
      note(`${t.title}: ${t.asks ? "asks" : t.status} ${t.errorClass ?? ""}`);
    }
    if (chance(0.004)) {
      const [instance, [, week]] = one([...f.usage])!;
      week!.usedPercent = one([90, 95, 100])!;
      weeks.set(instance, minute + 100);
      note(`${instance} is at ${week!.usedPercent}% of its week`);
    }
    if (minute > github) {
      const down = chance(0.01);
      if (down) github = minute + 20;
      Object.assign(f.trouble, { comment: down ? one(["before", "after"]) : null, move: down ? Infinity : 0 });
      if (down) note("GitHub takes no writes");
    }
    if (minute > t3) {
      const down = chance(0.01) ? one(["before", "after"]) : null;
      if (down) t3 = minute + 20;
      Object.assign(f.trouble, { start: down, send: down, interrupt: down });
      if (down) note(`T3 fails ${down} it acts`);
    }
    if (chance(0.05)) Object.assign(f.remote, { at: one(["ready", "ready", "behind"]), checks: one(["passed", "passed", "running", "none", { failed: ["test"] }]), pull: one([7, 7, 7, null]), refusal: one([null, null, "not mergeable"]), silent: chance(0.5) });
    if (foreign && chance(0.01)) f.remote.open!.asks.push({ url: `u#${minute}`, at: new Date(f.clock.now).toISOString() });
    if (foreign && chance(0.01)) Object.assign(f.remote.open!, { conflicts: chance(0.5), head: `head ${minute}` });
    if (chance(0.01)) {
      f.restart();
      note("the dispatcher restarts");
    }
    if (seed % 2 && chance(0.02)) {
      const card = one(f.cards.filter((c) => c.open)) ?? f.cards[0]!;
      if (card.open) card.column = one(["Ideas", "Ready", "Ready", "Working"])!;
      person ||= card.column === "Ideas";
      note(`a person moves #${card.number} to ${card.column}`);
    }
    if (seed % 2 && chance(0.01)) {
      const parked = f.records().find((r) => r.parked && r.column === "Needs you" && r.role === "work" && f.threads.get(r.threadId ?? "")?.status !== "running");
      const thread = f.threads.get(parked?.threadId ?? "");
      if (thread) {
        f.resume(thread);
        person = true;
        note(`a person writes in ${thread.title}`);
      }
    }
    if (seed % 2 && chance(0.003)) {
      const thread = one([...f.threads.values()].filter((t) => t.status !== "running"));
      if (thread) f.threads.delete(thread.id);
      if (thread) note(`a person deletes ${thread.title}`);
    }
    await look();
  }

  note("calm");
  Object.assign(f.trouble, { start: null, send: null, interrupt: null, comment: null, move: 0 });
  Object.assign(f.remote, { at: "ready", checks: "passed", pull: 7, refusal: null });
  for (const card of f.cards) if (card.column === "Ideas") card.column = "Ready";
  for (; minute < TROUBLE + CALM; minute++) {
    resets();
    for (const t of f.threads.values()) {
      t.asks = false;
      if (t.status === "running" && chance(0.1)) f.finish(t, ...answer(t.title, true));
    }
    await look();
  }
  for (const card of f.cards) {
    if (card.column !== (f.remote.owner && !foreign ? "Done" : "To merge") && card.column !== "Needs you") fail(`#${card.number} is left in ${card.column}: ${f.dispatcher.waiting.get(card.number)}`);
    if (card.column === "Needs you" && !f.comments.some((c) => c.card === card.number)) fail(`#${card.number} needs somebody who was not told`);
  }
  const reports = f.comments.filter((c) => /Answer \d+/.test(c.text)).map((c) => c.text);
  const twice = reports.find((text, i) => reports.indexOf(text) < i);
  if (twice) fail(`posted twice: ${twice}`);
}

test(`${SEEDS} random days end well`, async () => {
  for (let seed = 1; seed <= SEEDS; seed++) await run(seed);
});
