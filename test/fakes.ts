import path from "node:path";
import type { Board } from "../src/board.ts";
import { Dispatcher } from "../src/dispatcher.ts";
import type { Checks, Git, OurPull } from "../src/git.ts";
import { asOf, askedRun, ordinal, type T3 } from "../src/t3.ts";
import type { Card, CardRecord, Column, Config, Plan, Snapshot, Thread, UsageWindow } from "../src/types.ts";

export const at = (iso: string) => Date.parse(iso);
export const RESET = "2026-12-22T17:00:00Z";

export function fakes(change: (c: Config) => void = () => {}) {
  const clock = { now: at("2026-12-22T12:00:00Z") };
  const window = (kind: string, usedPercent: number, resetsAt: string): UsageWindow => ({ kind, label: kind === "session" ? "Session" : "Weekly", usedPercent, resetsAt });
  const usage = new Map<string, UsageWindow[]>([
    ["claude-1", [window("session", 0, RESET), window("weekly", 10, "2026-12-25T08:00:00Z")]],
    ["codex-1", [window("session", 0, RESET), window("weekly", 10, "2026-12-27T08:00:00Z")]],
  ]);
  const config: Config = {
    board: { owner: "o", project: 1, repository: "o/r" },
    paused: false,
    maxThreads: 4,
    reviewRounds: 1,
    accounts: {
      claude: { instance: "claude-1", provider: "claude", model: "opus", slots: 1, weeklyReserve: 10, sessionMax: 90 },
      codex: { instance: "codex-1", provider: "codex", model: "astra", slots: 2, weeklyReserve: 10, sessionMax: 90 },
    },
  };
  change(config);

  const threads = new Map<string, Thread>();
  const replies = new Map<string, string>();
  const sent: { thread: string; message: string }[] = [];
  const started: { title: string; instance: string; base: string; branch: string; message: string }[] = [];
  /** Makes the next call fail, before or after it took effect. */
  type When = "before" | "after" | null;
  const trouble: { start: When; send: When; interrupt: When; comment: When; move: number; reply: boolean; refresh: boolean; settle: boolean } = { start: null, send: null, interrupt: null, comment: null, move: 0, reply: false, refresh: false, settle: false };
  const settled: string[] = [];
  /** The accounts whose usage T3 was asked to read again. */
  const refreshed: string[] = [];
  /** The repositories whose updates were merged. */
  const updated: string[] = [];
  /** Who the repository belongs to, and what its default branch misses. */
  const remote = {
    owner: null as string | null, at: "ready" as "foreign" | "behind" | "ready", checks: "passed" as Checks, pull: 7 as number | null, same: false, stale: false,
    /** Why a merge fails, and whether it took effect all the same. */
    refusal: null as string | null, silent: false,
    merged: [] as string[], unprotected: null as string | null,
    /** Why the computer takes no more work. */
    machine: null as string | null,
    /** Our pull request in the repository of somebody else. */
    open: null as OurPull | null,
    /** Commits of the default branch. */
    main: [] as string[],
  };
  const heard: { thread: string; message: string; run: string }[] = [];
  const touch = (t: Thread) => void (t.updatedAt = new Date(clock.now).toISOString());
  /** The message that starts each run, by thread. */
  const openings = new Map<string, { role: string; runId: string; text: string }[]>();
  const run = (t: Thread, role = "user", text = "Do it.") => {
    const n = Number(/(\d+)$/.exec(t.latestRunId ?? "0")![1]) + 1;
    Object.assign(t, { status: "running", latestRunId: `run:thread:${t.id}:ordinal:${n}`, errorClass: null, error: null, limitResetAt: null, stopRequested: false });
    openings.set(t.id, [...(openings.get(t.id) ?? []), { role, text, runId: t.latestRunId! }]);
    touch(t);
    return t.latestRunId!;
  };
  const questions = new Map<string, string>();
  const configured: { id: string; instance: string; model: string }[] = [];
  const t3: T3 = {
    async snapshot(followed): Promise<Snapshot> {
      const seen = new Map([...threads].map(([id, t]) => [id, followed.has(id) ? asOf(t, askedRun({ thread: t, messages: openings.get(id) ?? [] })) : t]));
      return structuredClone({ threads: seen, usage });
    },
    async refreshUsage(instance) {
      refreshed.push(instance);
      if (trouble.refresh) throw new Error("T3 said no");
    },
    async start(o) {
      if (trouble.start === "before") throw new Error("T3 said no");
      const id = `t${started.length + 1}`;
      const thread: Thread = { id, title: o.title, status: "running", latestRunId: null, errorClass: null, error: null, limitResetAt: null, asks: false, waits: false, stopRequested: false, worktree: `/w/${id}`, createdAt: new Date(clock.now).toISOString(), updatedAt: "" };
      threads.set(id, thread);
      started.push({ title: o.title, instance: o.account.instance, base: o.branch?.from ?? "", branch: o.branch?.name ?? "", message: o.message });
      const runId = run(thread);
      if (trouble.start === "after") throw new Error("timed out");
      return { threadId: id, runId };
    },
    async question(_id, inputId) { return questions.get(inputId) ?? null; },
    async configure(id, account, model) {
      configured.push({ id, instance: account.instance, model });
    },
    async send(id, message) {
      if (trouble.send === "before") throw new Error("T3 said no");
      sent.push({ thread: id, message });
      const runId = run(threads.get(id)!);
      heard.push({ thread: id, message, run: runId });
      if (trouble.send === "after") throw new Error("timed out");
      return { runId };
    },
    async heard(id, message, after) {
      return heard.some((h) => h.thread === id && h.message === message && ordinal(h.run) > after);
    },
    async interrupt(id, runId) {
      const t = threads.get(id)!;
      if (!["running", "waiting"].includes(t.status) || t.latestRunId !== runId) throw new Error("nothing to interrupt");
      if (trouble.interrupt === "before") throw new Error("T3 said no");
      Object.assign(t, { status: "interrupted", stopRequested: true, asks: false, inputId: null });
      if (trouble.interrupt === "after") throw new Error("timed out");
    },
    async settle({ id }) {
      if (trouble.settle) throw new Error("T3 said no");
      settled.push(threads.get(id)!.title);
      // T3 does not restart it at the reset any more.
      threads.get(id)!.limitResetAt = null;
    },
    async lastReply(id) {
      if (trouble.reply) throw new Error("no such message");
      return replies.get(id) ?? null;
    },
  };

  const cards: Card[] = [];
  const comments: { card: number; text: string }[] = [];
  const board: Board = {
    async cards() {
      return structuredClone(cards);
    },
    async move(card, column) {
      if (trouble.move-- > 0) throw new Error("502");
      cards.find((c) => c.number === card.number)!.column = column;
    },
    async comment(card, text) {
      if (trouble.comment === "before") throw new Error("GitHub is down");
      comments.push({ card: card.number, text });
      if (trouble.comment === "after") throw new Error("timed out");
    },
    async close(card) {
      if (trouble.move > 0) throw new Error("502");
      cards.find((c) => c.number === card.number)!.open = false;
    },
    async hasComment(card, text) {
      return comments.some((c) => c.card === card.number && c.text === text);
    },
    async stateOf(number) {
      return number >= 900 ? "closed" : number >= 800 ? "open" : "missing";
    },
  };
  const problems = new Map<string, string>();
  const tips = new Map<string, string>();
  /** Worktrees T3 made of something else than the card's repository. */
  const strays = new Set<string>();
  const repos = new Set([path.resolve("/repo")]);
  const git: Git = {
    check: async (repo) => {
      if (!repos.has(repo)) throw new Error(`\`${repo}\` is not a Git repository on this machine`);
    },
    start: async (_repo, worktree) => (strays.has(worktree) ? null : "abc123"),
    home: async (repo) => remote.owner && `${remote.owner}/${path.basename(repo)}`,
    update: async (name) => {
      updated.push(name);
      return [`${name}: merged Bump`];
    },
    way: async (_repo, _branch, commit) => (remote.merged.includes(commit) ? { at: "landed", merged: `merge of ${commit}` } : { at: remote.at, checks: remote.checks, pull: remote.pull }),
    landed: async (_repo, _branch, commit) => (remote.merged.includes(commit) ? `merge of ${commit}` : null),
    pull: async () => structuredClone(remote.open),
    checks: async (_repo, commit) => {
      if (!commit.startsWith("merge of ") && !remote.main.includes(commit)) throw new Error(`${commit} is not on the default branch`);
      return remote.checks;
    },
    merge: async (_repo, pull, commit) => {
      if (pull !== remote.pull) throw new Error("no such pull request");
      if (!remote.refusal || remote.silent) remote.merged.push(commit);
      if (remote.refusal) throw new Error(remote.refusal);
    },
    since: async (_repo, merged, passed, tip) => (remote.main.includes(tip) ? { nothing: tip } : tip === passed ? { nothing: merged } : { base: `base of ${tip}`, stale: remote.stale }),
    unprotected: async () => remote.unprotected,
    deleteRemote: async () => {},
    sameWork: async (_repo, a, b) => a === b || remote.same,
    tip: async (_repo, branch) => tips.get(branch) ?? `tip of ${branch}`,
    defaultBase: async () => "origin/main",
    freeBranch: async (_repo, name) => name,
    unfinished: async (worktree) => problems.get(worktree) ?? null,
  };
  let saved = "[]";
  let plan = "null";
  const store = { loadPlan: () => JSON.parse(plan) as Plan | null, savePlan: (p: Plan | null) => void (plan = JSON.stringify(p)), load: () => JSON.parse(saved) as CardRecord[], save: (r: CardRecord[]) => void (saved = JSON.stringify(r)) };
  const lines: string[] = [];
  /** The programs run to wake other computers, and whether this one may sleep. */
  const woke: string[][] = [];
  const awake = { on: false };
  const make = () => new Dispatcher({ t3, board, git, store, config: () => config, machine: async () => remote.machine, command: "agent-board", log: (l) => lines.push(l), stayAwake: (on) => void (awake.on = on), wake: async (command) => void woke.push(command), now: () => clock.now });

  const f = {
    clock, usage, config, threads, replies, sent, started, configured, questions, trouble, cards, comments, problems, strays, tips, settled, refreshed, updated, remote, lines, woke, awake,
    dispatcher: make(),
    /** What a crash leaves: only what was saved. */
    restart: () => void (f.dispatcher = make()),
    records: () => JSON.parse(saved) as CardRecord[],
    card(number: number, spec = "", column: Column = "Ready", repo = "/repo") {
      cards.push({ number, title: `Card ${number}`, body: `Do it.\n\n\`\`\`card\nrepo: ${repo}\n${spec}\n\`\`\``, url: `https://github.com/o/r/issues/${number}`, open: true, column });
    },
    /** The issue that says how the accounts are used. */
    uses(lines: string, number = 99) {
      const body = `Any words.\n\n\`\`\`accounts\n${lines}\n\`\`\``;
      const there = cards.find((c) => c.number === number);
      if (there) there.body = body;
      else cards.push({ number, title: "How each account is used", body, url: `https://github.com/o/r/issues/${number}`, open: true, column: "Ideas" });
    },
    column: (number: number) => cards.find((c) => c.number === number)!.column,
    /** Looks once a minute for that long. */
    async pass(minutes: number) {
      for (let i = 0; i < minutes; i++) await f.tick(1);
    },
    async tick(minutes = 2) {
      clock.now += minutes * 60_000;
      await f.dispatcher.tick();
    },
    titled: (title: string) => [...threads.values()].find((t) => t.title.startsWith(title))!,
    finish(thread: Thread, block: string, value: unknown) {
      thread.status = "completed";
      replies.set(thread.id, `All good.\n\n\`\`\`${block}\n${JSON.stringify(value)}\n\`\`\``);
    },
    limit(thread: Thread, instance: string, resetsAt = RESET) {
      Object.assign(thread, { status: "failed", errorClass: "usage_limit", error: "limit", limitResetAt: resetsAt });
      usage.get(instance)![0] = window("session", 100, resetsAt);
    },
    /** What T3 does at the reset. */
    resume: (thread: Thread) => run(thread, "user", "Continue where you left off."),
    /** A person writes in the thread. */
    write: (thread: Thread) => run(thread, "user", "Take the first one."),
    /** T3 compacts an idle thread. The real one shows this run as the latest only once it failed. */
    compact: (thread: Thread) => run(thread, "system", "/compact"),
  };
  return f;
}
export const DONE = { status: "done", summary: "Did it.", checks: ["npm test → 3 pass"], pullRequest: null, next: [] };
export const PASS = { verdict: "pass", summary: "Right.", findings: [] };
export const CHANGES = { verdict: "changes", summary: "Wrong.", findings: [{ where: "a.ts:1", problem: "breaks on empty", evidence: "ran it" }] };
