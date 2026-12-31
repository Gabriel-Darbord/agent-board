import { createHash } from "node:crypto";
import { atLimit, byWeekEnd, exhausted, isOff, noRoom, weekOver } from "./accounts.ts";
import type { Board } from "./board.ts";
import { checkSpec, isElsewhere, machineOf, overlap, parseCard, readBlock, slug } from "./card.ts";
import type { Checks, Git } from "./git.ts";
import * as prompts from "./prompts.ts";
import { ordinal, type T3 } from "./t3.ts";
import type { Card, CardRecord, CardSpec, Column, Config, Plan, Snapshot, Thread } from "./types.ts";
import { useOf, usesOf, withUses } from "./uses.ts";

const MINUTE = 60_000;
/** T3 restarts a thread at its reset; past this, the dispatcher does it. */
const RESET_GRACE = 10 * MINUTE;
/** Between two readings of the usage of an account at a limit. */
const REFRESH_AFTER = 2 * MINUTE;
/** The same for one that has room. */
const REFRESH_FREE_AFTER = 10 * MINUTE;
/** Percent. No account just stopped at a limit shows less, unless it was refilled. */
const NEARLY_UNUSED = 20;
/** A board read this soon after a move may still show the column before it. */
const MOVE_SETTLES = 90_000;
/** Minutes before each new attempt after a failure; the last one repeats. A provider can be down for a night. */
const RETRY_AFTER = [5, 30, 60];
/** The same for a limit that has reset: the wait is over, so the first attempt is at once. */
const RESUME_AFTER = [0, 30, 60];
/** A review whose turns fail this often in a row goes to another account: its provider may be down. */
const CHANGE_FAILURES = 2;
const TELL_FAILURES = 3;
const MAX_FAILURES = 24;
/** A thread that works this long after a failure has recovered from it. */
const WORKED = 60 * MINUTE;
const MAX_BAD_ANSWERS = 3;
/** An agent that stops this often with parts left is looked at by a person. */
const TELL_STOPS = 30;
/** The longest wait, in minutes, between two attempts to write to the board. */
const BOARD_PAUSE = 60;

// Counted in looks, one a minute, so that the hours a laptop sleeps do not count.
const TELL_QUIET = 180;
const GONE_AFTER = 3;
/** T3 cancels the runs a restart cut, then continues them itself. */
const CUT_AFTER = 10;
/** GitHub starts the workflows of a push well before that. */
const CHECKS_START = 10;
const MAX_ABSENT = 30;
/** How long a review waits for a slot of the reviewer that knows the work, before another one starts it afresh. */
const SLOT_WAIT = 15 * MINUTE;
/** Hours before the next planning session after one that wrote cards, unless the configuration says it. */
const PLAN_HOURS = 4;
/** The shortest time between the starts of two of them when the board is dry. */
const PLAN_DRY = 60 * MINUTE;
/** The same after one that wrote none, and one that failed. */
const PLAN_NOTHING = 24 * 60 * MINUTE;
const PLAN_FAILED = 60 * MINUTE;
/** A planning session that lasts longer is given up: it holds a slot. */
const PLAN_LONGEST = 8 * 60 * MINUTE;
/** Ready cards that wait for others leave accounts idle; past these, no new ones are written. */
const PLAN_ENOUGH = 3;
/** Between two attempts to wake a computer that has cards: one that a person put to sleep is not woken every minute. */
const WAKE_EVERY = 60 * MINUTE;
/** Between two looks at an open pull request that waits for its maintainers. */
const HEAR_EVERY = 15 * MINUTE;
const CLOSED_AFTER = 24 * 60 * MINUTE;
const UPDATE_EVERY = 24 * 60 * MINUTE;
const MAX_ERRORS = 30;

export interface Store {
  load(): CardRecord[];
  save(records: CardRecord[]): void;
  loadPlan(): Plan | null;
  savePlan(plan: Plan | null): void;
}

export interface Parts {
  t3: T3;
  board: Board;
  git: Git;
  store: Store;
  config: () => Config;
  /** Why the computer should not take more work now. */
  machine: () => Promise<string | null>;
  /** Told at each look whether cards of this computer are under way or wait to start, so that it does not sleep. */
  stayAwake?: (on: boolean) => void;
  /** Runs the program that wakes another computer. */
  wake?: (command: string[]) => Promise<unknown>;
  /** What a planning session types to run `agent-board`. */
  command: string;
  log: (line: string) => void;
  now?: () => number;
}

type State = "busy" | "asks" | "limited" | "stopped" | "cut" | "failed" | "done" | "gone";

export function stateOf(thread: Thread | undefined, expected: string | null): State {
  if (!thread) return "gone";
  if (thread.asks) return "asks";
  if (ordinal(thread.latestRunId) < ordinal(expected)) return "busy";
  switch (thread.status) {
    case "completed":
      return thread.waits ? "busy" : "done";
    case "failed":
      return thread.errorClass === "usage_limit" ? "limited" : "failed";
    case "interrupted":
    case "cancelled":
    case "rolled_back":
      return thread.stopRequested ? "stopped" : "cut";
    default:
      return "busy";
  }
}

const safeguards = /\bsafeguards flagged this (message|session)\b/i;

/** A provider refusal is final for this account. A network or service error can clear. */
function safetyRefusal(thread: Thread): boolean {
  const code = /\b(content_filter|content_policy_violation|safety_filter|safety_refusal|safety_policy_violation)\b/i;
  const error = thread.error ?? "";
  if (thread.errorClass === "provider_error" && /^flagged[.!]?$/i.test(error.trim())) return true;
  return code.test(thread.errorClass ?? "") || code.test(error) || safeguards.test(error)
    || /\b(content|request|prompt) (was |has been |is )?flagged\b/i.test(error)
    || /\b(blocked|refused|rejected|flagged|filtered)\b.*\b(safety|content (filters?|policy)|cybersecurity risk)\b/i.test(error)
    || /\b(safety|content) (filters?|system|policy)\b.*\b(blocked|refused|rejected|flagged|triggered)\b/i.test(error)
    || /\bviolat(es?|ed|ing) (our |the )?(usage|content|safety) polic(y|ies)\b/i.test(error);
}

/** A card that can go on now: a new one, or one a person put back in Ready. */
export interface Start {
  card: Card;
  spec: CardSpec;
  account: string;
  model: string;
  again: CardRecord | null;
}

const lost = (r: CardRecord) => `Its T3 thread was deleted or archived. Ready starts the card afresh, on a new branch; its work so far is ${r.merged ? `merged, as \`${r.merged}\`` : `on \`${r.branch}\``}.`;

/**
 * Follows T3 and decides. What it says to the board is saved with the card first and written at the
 * end of each look, so that an outage of GitHub delays the words and never the work.
 */
export class Dispatcher {
  private readonly p: Parts;
  private readonly now: () => number;
  private records: CardRecord[];
  private cards = new Map<number, Card>();
  private snapshot: Snapshot = { threads: new Map(), usage: new Map() };
  private config: Config;
  private plan: Plan | null;
  /** The issue that says how the accounts are used, and what is wrong with it. */
  private uses: Card | null = null;
  private misread: string[] = [];
  private readonly told: { uses: string; problems: string | null; error: string } = { uses: "", problems: null, error: "" };
  /** Holds new cards and planning sessions; what has started goes on, reviews included. */
  private machine: string | null = null;
  private updatedAt = -Infinity;
  /** When the open pull request of a card was last looked at. */
  private readonly listened = new Map<number, number>();
  /** The cards whose threads T3 refused to put away. It is said once. */
  private readonly kept = new Set<number>();
  /** When each other computer was last woken, and for which cards. */
  private readonly woken = new Map<string, { at: number; cards: Set<number> }>();
  private readonly closed = new Set<number>();
  private unreadable: [Card, string][] = [];
  /** Looks in a row at which T3 reported no usage for an account. */
  private readonly silent = new Map<string, number>();
  /** When T3 was last asked to read the usage of an account again, and why it could not. */
  private readonly refreshed = new Map<string, { at: number; error: string | null }>();
  /** The accounts each waiting card could run on. */
  private readonly hoped = new Map<number, string[]>();
  /** Why each Ready card has not started, for `agent-board status`. */
  readonly waiting = new Map<number, string>();

  constructor(parts: Parts) {
    this.p = parts;
    this.now = parts.now ?? Date.now;
    this.records = parts.store.load();
    this.plan = parts.store.loadPlan();
    this.config = parts.config();
  }

  /** One look at T3 and at the board, and what follows from it. Nothing changes when either is down. */
  async tick(): Promise<void> {
    await this.look();
    const untold = await this.tellUses().then(() => "", (error: Error) => error.message);
    if (untold && untold !== this.told.error) this.p.log(`accounts: ${untold}`);
    this.told.error = untold;
    const going = new Set(this.records.filter(this.isGoing));
    for (const r of [...this.records]) await this.guarded(r, () => (going.has(r) ? this.handOver(r) : this.follow(r)));
    // Before any new card, those already started that wait for a slot.
    for (const r of this.records.filter((r) => this.waits(r) && !going.has(r))) await this.guarded(r, () => this.seat(r));
    for (const card of this.cards.values()) {
      if (!card.open || (card.column !== "Working" && card.column !== "Limited") || this.recordOf(card.number) || this.isElsewhere(card)) continue;
      // It may run on another computer, whose name cannot be read.
      if (this.config.machines && !readSpec(card)) continue;
      this.refuse(card, "The dispatcher does not know this card. Its T3 thread, if it has one, is not followed. Put the card in Ready to start it afresh.");
    }
    for (const start of await this.startable()) {
      if (start.again) await this.guarded(start.again, () => this.goOn(start));
      else await this.begin(start).catch((error: Error) => this.refuse(start.card, `This card cannot start: ${error.message}.`));
    }
    for (const [card, problem] of this.unreadable) this.refuse(card, `This card cannot start: ${problem}.`);
    this.tellSilence();
    for (const r of this.records) if (!going.has(r)) await this.write(r);
    this.p.stayAwake?.(this.records.some((r) => !r.parked) || [...this.cards.values()].some((c) => c.open && c.column === "Ready" && !this.isElsewhere(c) && !this.waitsForCards(c)));
    this.wakeOthers();
    await this.planning().catch((error: Error) => this.p.log(`planner: ${error.message}`));
    await this.updates();
    await this.refreshUsage();
  }

  async look(): Promise<void> {
    const read = this.p.config();
    const [snapshot, cards] = await Promise.all([this.p.t3.snapshot(this.followed()), this.p.board.cards()]);
    this.uses = usesOf(cards);
    const { config, problems } = withUses(read, this.uses?.body ?? null);
    this.config = config;
    this.misread = problems;
    this.snapshot = snapshot;
    this.cards = new Map(cards.filter((c) => c !== this.uses).map((c) => [c.number, c]));
  }

  /** Says on the issue of the accounts, once, what is wrong with its lines. One computer does: the others would repeat it. */
  private async tellUses(): Promise<void> {
    const now = this.uses ? Object.entries(this.config.accounts).map(([name, a]) => `${name}: ${useOf(a)}`).join("; ") : "";
    if (now !== this.told.uses && (now || this.told.uses)) this.p.log(now ? `accounts, as #${this.uses!.number} says: ${now}` : "accounts, as config.json says");
    this.told.uses = now;
    const problems = this.misread.map((m) => `- ${m}`).join("\n");
    if (problems === this.told.problems) return;
    if (problems && !this.config.machine) {
      const text = `These lines are not followed. Without a line, the settings of each computer count.\n\n${problems}`;
      // It may be there already: from before a restart, or from a try that did not say it worked.
      const since = this.now() - (this.told.problems === null ? 30 * CLOSED_AFTER : 10 * MINUTE);
      if (!(await this.p.board.hasComment(this.uses!, text, new Date(since).toISOString()))) await this.p.board.comment(this.uses!, text);
    }
    this.told.problems = problems;
  }

  private followed = () => new Set([this.plan?.threadId, ...this.records.flatMap((r) => [r.threadId, r.reviewThreadId])].filter((id) => id != null));

  get active(): readonly CardRecord[] {
    return this.records;
  }

  /** The planner, for `agent-board status`. */
  get planner(): string {
    if (!this.config.planner) return "none";
    if (!this.plan) return "starts when an account is left idle";
    return this.plan.next ? `last ran at ${this.plan.at}, not again before ${this.plan.next}${this.plan.wrote ? ", or sooner when nothing is left to do" : ""}` : `runs on ${this.plan.account} since ${this.plan.at}`;
  }

  /** An error is tried again at the next look; one that stays goes to a person. */
  private async guarded(r: CardRecord, act: () => Promise<void>): Promise<void> {
    try {
      await act();
      if (r.errors) {
        r.errors = 0;
        this.save();
      }
    } catch (error) {
      const message = (error as Error).message;
      r.errors++;
      if (r.errors === 1) this.p.log(`#${r.number} will be tried again: ${message}`);
      const card = this.cards.get(r.number);
      if (r.errors >= MAX_ERRORS && !r.parked && card) this.park(card, r, "Needs you", `The dispatcher keeps failing on this card: ${message}`);
      this.save();
    }
  }

  // ---- Several computers -----------------------------------------------------------------------

  private isElsewhere = (card: Card) => isElsewhere(card.body, this.config);

  /** True when a person changed the machine of the card: not the name of this computer, nor a block that cannot be read. */
  private isGoing = (r: CardRecord) => {
    const card = this.cards.get(r.number);
    const spec = card && readSpec(card);
    // Merged work, or an issue still to close, is finished here.
    return !!spec && spec.machine !== (r.machine ?? null) && !(r.landing && r.merged) && !r.close && this.isElsewhere(card);
  };

  /** A card whose machine a person changed belongs to the dispatcher there. T3 must not go on with it here, at a reset for example. */
  private async handOver(r: CardRecord): Promise<void> {
    const threads = [r.threadId, r.reviewThreadId].flatMap((id) => this.snapshot.threads.get(id ?? "") ?? []);
    const running = threads.filter((t) => ["busy", "asks"].includes(stateOf(t, null)) && t.status !== "completed" && t.latestRunId);
    for (const t of running) await this.p.t3.interrupt(t.id, t.latestRunId!, "This card goes to another computer.");
    // Dropped once they are seen stopped, so that a stop that failed is tried again.
    if (running.length) return;
    // One that waits for a command left running too: that would wake it.
    for (const t of threads) await this.p.t3.settle(t).catch((error: Error) => this.p.log(`#${r.number}: ${error.message}`));
    this.drop(r, `goes to ${machineOf(this.cards.get(r.number)!.body) ?? "the computer without a name"}`);
  }

  /** Not waited for: a computer can take minutes to answer. */
  private wakeOthers(): void {
    if (this.config.paused) return;
    for (const [name, { wake }] of Object.entries(this.config.machines ?? {})) {
      const its = [...this.cards.values()].filter((c) => c.open && machineOf(c.body) === name);
      const cards = its.filter((c) => c.column === "Working" || c.column === "Limited" || (c.column === "Ready" && !this.waitsForCards(c)));
      const last = this.woken.get(name);
      // Only its own dispatcher sees that a person merged the work of a card.
      const every = cards.length ? WAKE_EVERY : its.some((c) => c.column === "To merge") ? 24 * WAKE_EVERY : Infinity;
      if (!wake || !this.p.wake || every === Infinity) continue;
      if (last && this.now() - last.at < every && cards.every((c) => last.cards.has(c.number))) continue;
      this.woken.set(name, { at: this.now(), cards: new Set(cards.map((c) => c.number)) });
      this.p.wake(wake).catch((error: Error) => this.p.log(`${name} does not wake: ${error.message}`));
    }
  }

  private underWayElsewhere = () => [...this.cards.values()].filter((c) => c.open && (c.column === "Working" || c.column === "Limited" || c.column === "Needs you") && this.isElsewhere(c) && !this.recordOf(c.number));

  private waitsForCards = (card: Card) => (readSpec(card)?.depends ?? []).some((d) => this.cards.get(d)?.open === true && this.cards.get(d)!.column !== "Done");

  // ---- A card already started ------------------------------------------------------------------

  private async follow(r: CardRecord): Promise<void> {
    const card = this.cards.get(r.number);
    if (!card) {
      if (++r.absent >= MAX_ABSENT) this.drop(r, "left the board");
      return this.save();
    }
    r.absent = 0;
    const moved = this.movedByPerson(card, r);
    if (!card.open || moved === "Done") {
      if (card.open && card.column === "Done" && !r.close) {
        // Done means closed, whoever says so. Its threads are put away first: T3 would go on with one at a reset.
        await this.settle(r);
        r.close = true;
      }
      if (card.column === "Done" && !r.close && !r.outbox.length) {
        await this.settle(r);
        return this.drop(r, "is done");
      }
      if (r.close && card.open && r.column === "Done") return;
      r.placed = card.column;
      return this.park(card, r, "Done", null);
    }
    if (moved === "Ideas") {
      // Its thread is kept, so that Ready goes on with it instead of starting a second one.
      Object.assign(r, { parked: true, away: false, slot: null, pending: null, checking: null, refusalRun: null, landing: false, close: false, column: "Ideas", placed: "Ideas" });
      this.p.log(`#${r.number} was put aside`);
      return this.save();
    }
    if (r.parked) {
      if (moved && !isGo(moved, r)) Object.assign(r, { column: moved, placed: moved });
      const answered = r.column === "Needs you" && ordinal(this.snapshot.threads.get(this.threadOf(r) ?? "")?.latestRunId ?? null) > ordinal(r.runId);
      if (!answered && ["To merge", "Ideas"].includes(r.column) && card.column === r.column) await this.putAway(r);
      // Its maintainers can merge it while a question waits for a person.
      const waits = r.column === "To merge" || (r.column === "Needs you" && r.role === "work" && !!r.pull);
      if (!answered) return waits && card.column === r.column ? this.mergedByPerson(card, r) : this.save();
      // A person went on with it in T3 instead of moving the card.
      this.recovered(r);
      Object.assign(r, { parked: false, slot: this.ownerOf(r), quiet: 0, held: r.runId ?? "" });
    }
    // Where this card goes is not a person's choice, so it is moved back.
    if (moved) r.placed = moved;
    // But one who moves a card that waits for its next attempt wants it now.
    if (isGo(moved)) Object.assign(r, { failures: 0, told: null, retryAt: r.retryAt && this.stamp() });
    const id = this.threadOf(r);
    const thread = this.snapshot.threads.get(id ?? "");
    // Work that lands no longer needs its thread.
    if (id && !thread && !r.landing) {
      this.watch(r, thread);
      if (r.quiet < GONE_AFTER) return;
      if (r.role === "review") r.reviewThreadId = null;
      const text = r.role === "review" ? "The T3 thread of its review was deleted or archived. Put the card back in Ready to review it afresh." : lost(r);
      return this.park(card, r, "Needs you", text);
    }
    if (await this.reviewerGone(r, thread)) return;
    if (this.waits(r)) return;
    if (r.pending) return this.deliver(card, r);
    this.watch(r, thread);
    if (r.landing) return this.land(card, r);
    if (r.checking && thread!.latestRunId !== r.runId) Object.assign(r, { checking: null, slot: r.account });
    if (r.role === "work" && !r.baseCommit && thread?.worktree) {
      r.baseCommit = await this.p.git.start(r.repo, thread.worktree, r.base);
      if (!r.baseCommit) {
        r.threadId = null;
        return this.park(card, r, "Needs you", `T3 gave the agent \`${thread.worktree}\`, which is not a worktree of \`${r.repo}\`. Stop its thread, and check that this repository is a project of its own in T3. Ready starts the card afresh.`);
      }
    }
    if (r.refusalRun && thread) {
      if (thread.latestRunId !== r.refusalRun) r.refusalRun = null;
      else if (["interrupted", "cancelled", "rolled_back", "failed"].includes(thread.status)) return this.changeAccount(card, r, thread);
      else if (thread.status === "completed") r.refusalRun = null;
      else return this.stopRefusal(card, r, thread);
    }
    switch (stateOf(thread, r.runId)) {
      case "busy": {
        r.retryAt = null;
        // Claude keeps a turn open until the reset, so T3 still says it runs.
        if (this.isExhausted(r)) {
          r.quiet = 0;
          // Saved first: a stop can take effect and not say so.
          const run = thread!.latestRunId;
          if ((r.held == null || r.held === run) && thread!.status !== "completed" && run && !this.at(atLimit, r)) {
            r.held = run;
            this.save();
            await this.p.t3.interrupt(thread!.id, run);
            this.p.log(`#${r.number} stops: ${this.ownerOf(r)} is ${isOff(this.config.accounts[this.ownerOf(r)!]!) ? "off" : "down to its weekly reserve"}`);
          }
          return this.show(card, r, "Limited");
        }
        r.held = null;
        if (r.failures && !r.quiet && this.now() - Date.parse(r.sentAt) > WORKED) Object.assign(r, { failures: 0, told: null });
        if (r.quiet < TELL_QUIET) return this.show(card, r, "Working");
        this.tellOnce(r, `quiet ${r.seen}`, `Its T3 thread has shown no activity for ${TELL_QUIET / 60} hours. Look at it in T3; the card goes on by itself if the thread does.`);
        return this.show(card, r, "Needs you");
      }
      case "asks": {
        const { id, inputId, latestRunId } = thread!;
        const key = `asks ${latestRunId} ${inputId ?? ""}`;
        if (inputId && latestRunId && r.told !== key) {
          const question = await this.p.t3.question(id, inputId);
          if (question && safeguards.test(question) && /switch to /i.test(question)) return this.stopRefusal(card, r, thread!);
        }
        this.tellOnce(r, key, "The agent asks you something. Answer in its T3 thread; the card then goes on by itself.");
        return this.show(card, r, "Needs you");
      }
      case "limited": {
        const reset = thread!.limitResetAt ? Date.parse(thread!.limitResetAt) : 0;
        const refilled = this.isRefilled(r, thread!, this.ownerOf(r)!, this.isExhausted(r)) || (!r.failures && this.isEmptied(thread!, this.ownerOf(r)!));
        // Nothing failed: the next attempt is at once.
        if (refilled) Object.assign(r, { failures: 0, told: null });
        if (!this.isExhausted(r) && (refilled || this.now() > reset + RESET_GRACE)) return this.afterFailure(card, r, thread!, RESUME_AFTER, "Limited");
        r.retryAt = null;
        return this.show(card, r, "Limited");
      }
      case "failed":
        if (safetyRefusal(thread!)) return this.changeAccount(card, r, thread!);
        await this.afterFailure(card, r, thread!, RETRY_AFTER, "Working");
        return this.reviewerFails(r, thread!);
      case "cut":
        return r.quiet < CUT_AFTER && !r.retryAt ? this.show(card, r, "Working") : this.afterFailure(card, r, thread!, RESUME_AFTER, "Working");
      case "stopped":
        if (r.held && r.held === thread!.latestRunId) {
          // T3 may report no usage for a moment, which is no reset.
          const reported = this.snapshot.usage.has(this.config.accounts[this.ownerOf(r) ?? ""]?.instance ?? "");
          return reported && !this.isExhausted(r) ? this.say(card, r, prompts.resumePrompt) : this.show(card, r, "Limited");
        }
        return this.park(card, r, "Needs you", "Somebody stopped the agent. Put the card back in Ready to go on.");
      case "done":
        return r.role === "work" ? this.workDone(card, r, thread!) : this.reviewDone(card, r, thread!);
    }
  }

  private watch(r: CardRecord, thread: Thread | undefined): void {
    const seen = thread ? `${thread.latestRunId} ${thread.status} ${thread.updatedAt}` : "gone";
    if (r.seen === seen) r.quiet++;
    else Object.assign(r, { seen, quiet: 0 });
  }

  /** A send while T3 waits for input would answer the question on the refusing account. */
  private async stopRefusal(card: Card, r: CardRecord, thread: Thread): Promise<void> {
    r.refusalRun = thread.latestRunId;
    this.show(card, r, "Working");
    if (!thread.stopRequested) await this.p.t3.interrupt(thread.id, r.refusalRun!, "The provider refused this turn. Another account will take over.");
  }

  /** A refusal never schedules a retry on the same account, even while the others are busy. */
  private async changeAccount(card: Card, r: CardRecord, thread: Thread): Promise<void> {
    const name = this.ownerOf(r)!;
    const account = this.config.accounts[name];
    const refused = new Set(r.refused);
    if (account) refused.add(account.instance);
    Object.assign(r, { refused: [...refused], slot: null, retryAt: null, failures: 0, held: null });
    const none = () => this.park(card, r, "Needs you", `The safety filter of ${name} refused this ${r.role}. No other eligible account is left.`);
    if (r.role === "review") {
      if (!this.mayReview(r).length) return none();
      await this.p.t3.settle(thread);
      Object.assign(r, { failedReviewer: name, reviewThreadId: null, refusalRun: null });
      return this.show(card, r, "Working");
    }

    const spec = readSpec(card);
    if (!spec) return this.park(card, r, "Needs you", "The card cannot be read to choose another account.");
    const accounts = this.config.accounts;
    const eligible = (spec.accounts.length ? spec.accounts : Object.keys(accounts)).filter((n) => {
      const a = accounts[n];
      return a && a.slots > 0 && !isOff(a) && a.weeklyMax !== 0 && !refused.has(a.instance);
    });
    if (!eligible.length) return none();
    const names = spec.accounts.length ? eligible : this.authors(spec.model, eligible);
    const others = names.filter((n) => accounts[n]!.provider !== account?.provider);
    // The card is under way: the last part of a week may finish it when no account has room for a new one.
    const pick = (what: "card" | "review") => this.pick(others, spec.model, what) ?? this.pick(names, spec.model, what);
    const next = this.config.paused ? null : pick("card") ?? pick("review");
    if (!next) return this.show(card, r, names.some((n) => !this.roomProblem(n, spec.model)) ? "Working" : "Limited");

    const model = spec.model ?? accounts[next]!.model;
    if (thread.worktree) await this.p.t3.configure(thread.id, accounts[next]!, model);
    else await this.p.t3.settle(thread);
    this.p.log(`#${r.number} changes its author after a safety refusal: ${name} to ${next}`);
    Object.assign(r, { account: next, model, slot: next, refusalRun: null });
    if (thread.worktree) return this.say(card, r, prompts.resumePrompt);
    r.threadId = null;
    r.pending = { kind: "start", title: thread.title, at: this.stamp() };
    this.save();
    return this.deliver(card, r);
  }

  private async afterFailure(card: Card, r: CardRecord, thread: Thread, delays: number[], column: Column): Promise<void> {
    if (!r.retryAt) {
      const reason = thread.error ?? (thread.status === "failed" ? "no reason given" : "its run was cut");
      const unprepared = thread.status === "failed" && !thread.worktree;
      if (unprepared) {
        await this.p.t3.settle(thread).catch(() => {});
        if (r.role === "work") r.threadId = null;
        else r.reviewThreadId = null;
      }
      if (this.failed(card, r, reason, delays)) return;
      if (unprepared) {
        // Nothing to go on with, so another thread takes its place.
        r.pending = { kind: "start", title: thread.title, at: this.stamp() };
        return this.show(card, r, this.columnOf(r, column));
      }
    }
    if (!this.mayRetry(r)) return this.show(card, r, this.columnOf(r, column));
    r.retryAt = null;
    return this.say(card, r, prompts.resumePrompt);
  }

  /**
   * Counts a failure and sets the next attempt. The card keeps its slot meanwhile: when a provider,
   * the network or an account is down, the next card would fail too. True when it is given up.
   */
  private failed(card: Card, r: CardRecord, reason: string, delays = RETRY_AFTER): boolean {
    r.failures++;
    if (r.failures >= MAX_FAILURES) {
      this.park(card, r, "Needs you", `It failed ${r.failures} times in a row: ${reason}`);
      return true;
    }
    r.retryAt = this.stamp(delays[Math.min(r.failures, delays.length) - 1]! * MINUTE);
    this.p.log(`#${r.number} failed, next attempt at ${r.retryAt}: ${reason}`);
    if (r.failures >= TELL_FAILURES) this.tellOnce(r, "failing", `It failed ${r.failures} times in a row, and is tried again every hour: ${reason}\n\nMove the card to Ready to try at once.`);
    this.save();
    return false;
  }

  private columnOf = (r: CardRecord, column: Column): Column => (r.failures < TELL_FAILURES ? column : "Needs you");

  private async workDone(card: Card, r: CardRecord, thread: Thread): Promise<void> {
    const result = r.checking?.result ?? readBlock(await this.p.t3.lastReply(thread.id), "card-result");
    if (!result || !["done", "more", "blocked"].includes(String(result.status))) return this.correct(card, r, "Your last message has no readable `card-result` block.");
    const checking = r.checking;
    r.checking = null;
    const summary = report(result);
    // What it posted so far is there for good.
    const links = prompts.isPosting(r) ? lines("Notes", result.notes) : "";
    if (result.status === "blocked") return this.park(card, r, "Needs you", `**Blocked.** ${this.brief(r, result)}${links}`);
    const problem = thread.worktree && r.baseCommit ? await this.p.git.unfinished(thread.worktree, r.baseCommit) : "Your thread has no worktree.";
    if (problem) return this.correct(card, r, problem);
    const tip = await this.p.git.tip(r.repo, r.branch);
    const house = await this.house(r);
    if (result.status === "more") {
      if (tip === r.tip) return this.correct(card, r, "You stopped with parts of the card left, and no commit since the last time you did. Go on with them, or say what blocks you.");
      r.tip = tip;
      r.reports = [...(r.reports ?? []), summary];
      const text = `**A part done by ${r.account}.** ${this.brief(r, result)}${links}`;
      if (r.reports.length % TELL_STOPS === 0) return this.park(card, r, "Needs you", `${text}\n\nThis agent stopped ${r.reports.length} times with parts left. If its work goes well, put the card back in Ready.`);
      this.tell(r, text);
      this.recovered(r);
      return this.say(card, r, prompts.morePrompt);
    }

    const since = r.merged && r.passed ? await this.p.git.since(r.repo, r.merged, r.passed, tip) : null;
    const same = since ? "nothing" in since : r.passed && (await this.p.git.sameWork(r.repo, r.passed, tip));
    if (same) {
      // A rebase for each time the default branch moves is no bad answer.
      if (tip !== r.passed) r.badAnswers = 0;
      if (!house.lands) {
        // Its author was asked for more, and only brought the default branch in: that is not sent yet.
        const unsent = house.sends && (!r.asked || r.answering) && tip !== r.passed;
        r.passed = tip;
        if (unsent) {
          this.recovered(r);
          return this.send(card, r);
        }
        if (house.reviews.length) {
          const notes = JSON.stringify(result.notes ?? "");
          const untold = house.reviews.filter((n) => !new RegExp(`(#|/pull/)${n}\\b`).test(notes));
          if (untold.length || !/#pullrequestreview-\d|nothing to post/i.test(notes)) return this.correct(card, r, `Your "notes" do not say what became of ${(untold.length ? untold : house.reviews).map((n) => `#${n}`).join(", ")}: the link of the review you posted, or "Nothing to post".`, `\n\n${prompts.toPost}`);
          this.recovered(r);
          r.close = true;
          return this.park(card, r, "Done", `**Reviews done.**${lines("Notes", result.notes)}${lines("Friction", result.friction)}${lines("Next", result.next)}`);
        }
        const pull = pullOf(result) ?? r.pull;
        if (!pull) return this.correct(card, r, "Your last message names no pull request.", `\n\n${prompts.toSend(r)}`);
        this.recovered(r);
        const how = !r.pull ? "opened" : r.asked && !r.answering ? "updated" : "left as it was";
        const link = pull === r.shown ? "" : `: ${pull}`;
        Object.assign(r, { pull, shown: pull, asked: null, answering: false });
        // No review follows, so the card has what a reviewer would have read.
        return this.park(card, r, "To merge", `**Pull request ${how}**${link}${lines("Notes", result.notes)}${lines("Friction", result.friction)}${lines("Next", result.next)}`);
      }
      const more = `${lines("Friction", result.friction)}${lines("Next", result.next)}`.trim();
      if (more) this.tell(r, more);
      Object.assign(r, { passed: tip, merged: since && "nothing" in since ? since.nothing : null, landing: true, slot: null, quiet: 0, runId: thread.latestRunId });
      return this.show(card, r, "Working");
    }
    if (since && "base" in since && since.stale) return this.correct(card, r, prompts.stalePrompt(r));
    if (house.lands) {
      // A new tip needs its own checks, even when the previous ones already started.
      if (checking?.commit !== tip) r.quiet = 0;
      Object.assign(r, { checking: { commit: tip, result }, slot: null, runId: thread.latestRunId });
      const way = await this.p.git.way(r.repo, r.branch, tip, since && "base" in since ? since.base : r.baseCommit!);
      // A conflict can prevent workflows from starting. Once they run, a rebase can wait until after review.
      const rebaseFirst = way.at === "behind" && way.checks === "none";
      if (way.at !== "landed" && !rebaseFirst && this.waitForChecks(card, r, way.checks, tip)) return;
      r.checking = null;
      if (way.at !== "landed") {
        if (typeof way.checks === "object") {
          r.reports = [...(r.reports ?? []), summary];
          this.tell(r, `**Checks failed for ${r.account}.** ${this.brief(r, result)}`);
          return this.checksFailed(card, r, way.checks.failed);
        }
        if (rebaseFirst) {
          if (r.rebaseTip === tip) return this.correct(card, r, prompts.rebasePrompt(r));
          r.rebaseTip = tip;
          r.reports = [...(r.reports ?? []), summary];
          this.recovered(r);
          return this.say(card, r, prompts.askedPrompt(prompts.rebasePrompt(r)));
        }
        if (way.checks === "none" || !way.pull) {
          r.reports = [...(r.reports ?? []), summary];
          return this.correct(card, r, prompts.uncheckedPrompt(r));
        }
      }
      Object.assign(r, { checkFixes: 0, rebaseTip: null });
    }
    if (since && "base" in since) Object.assign(r, { baseCommit: since.base, merged: null });
    // It may have brought the default branch in, which is not its own work.
    if (house.sends) r.baseCommit = (await this.p.git.start(r.repo, thread.worktree!, r.base).catch(() => null)) ?? r.baseCommit;
    this.tell(r, `**Work done by ${r.account}${pullOf(result) ? "" : `, on \`${r.branch}\``}.** ${this.brief(r, result)}${links}`);
    this.recovered(r);
    // Work nobody reviewed waits for a person.
    if (this.config.reviewRounds <= 0) return house.reviews.length ? this.park(card, r, "Needs you", unposted(r)) : this.park(card, r, "To merge", null);
    const answer = [...(r.reports ?? []), summary].join("\n\n");
    // Sent, and changed again on the way: that counts as a round, or it could go on for ever.
    if (r.passed && r.asked && !r.answering && !house.lands) r.rounds++;
    // Records saved before hadReview already name the commit of the previous review.
    r.hadReview ??= !!r.reviewed;
    Object.assign(r, { role: "review", slot: null, reports: [], reviewed: tip, passed: null, asked: null, answering: false, answered: r.findings ? `${r.findings}\n\nThe author answered:\n\n${answer}` : answer });
    if (this.reviewerIsThere(r)) return this.say(card, r, prompts.reviewAgainPrompt(this.changed(card, r) ? card : null, r, answer, house, since !== null), true);
    r.reviewThreadId = null;
    this.save();
  }

  /** Work that waited for a person to merge it is done once all of its branch is on the default branch. */
  private async mergedByPerson(card: Card, r: CardRecord): Promise<void> {
    this.save();
    const thread = this.snapshot.threads.get(r.threadId ?? "");
    // What a person asked for in T3 since then comes first, even when a limit or a question holds it.
    if (thread && !["done", "stopped"].includes(stateOf(thread, null))) return;
    const reviewed = r.passed ?? r.reviewed;
    const commit = await this.p.git.tip(r.repo, r.branch).catch((error: Error) => {
      // Many delete the branch once it is merged.
      if (reviewed) return reviewed;
      throw error;
    });
    const merged = await this.p.git.landed(r.repo, r.branch, commit, r.base);
    if (!merged) return (await this.mergedBefore(card, r, commit)) ? undefined : this.hear(card, r, commit);
    r.close = true;
    this.park(card, r, "Done", `**Merged** as \`${merged}\`.`);
  }

  /** Its maintainers can merge a pull request before its author sent what it did since. */
  private async mergedBefore(card: Card, r: CardRecord, commit: string): Promise<boolean> {
    if (!r.pull || !r.passed || r.passed === commit) return false;
    const key = `merged before ${commit}`;
    if (r.told === key) return true;
    const merged = await this.p.git.landed(r.repo, r.branch, r.passed, r.base);
    if (!merged) return false;
    r.told = key;
    this.park(card, r, "Needs you", `**Merged** as \`${merged}\`, without the newer commits of \`${r.branch}\`. Put the card in Done to leave them, or in Ready to have its author bring them in a new pull request.`);
    return true;
  }

  /** Sends the author back to its open pull request when a maintainer wrote there, or when it conflicts. */
  private async hear(card: Card, r: CardRecord, commit: string): Promise<void> {
    if (r.role !== "work" || r.column !== "To merge" || this.now() < (this.listened.get(r.number) ?? -Infinity) + HEAR_EVERY || !(await this.sends(r))) return;
    // Like any other card, it waits for the one that writes the same files.
    if (this.records.some((o) => !o.parked && overlap(o, r))) return;
    this.listened.set(r.number, this.now());
    const pull = await this.p.git.pull(r.repo, r.branch);
    if (!pull) return;
    r.pull = pull.url;
    if (pull.closedAt) {
      // Many close one and open it again to restart its checks.
      if (this.now() - Date.parse(pull.closedAt) < CLOSED_AFTER) return this.save();
      const text = `**Closed there without a merge**: ${pull.url}`;
      const next = [...this.cards.values()].filter((c) => c.open && readSpec(c)?.depends.includes(r.number)).map((c) => `#${c.number}`);
      // Done would start them on work that is not there.
      if (next.length) return this.park(card, r, "Needs you", `${text}\n\n${next.join(", ")} waits for this card. Change or close what waits, then put this one in Done.`);
      r.close = true;
      return this.park(card, r, "Done", text);
    }
    // Saved by a version that did not hear them: its author could read what was there when it was last written to.
    r.heard ??= r.sentAt;
    const asks = pull.asks.filter((a) => Date.parse(a.at) > Date.parse(r.heard!));
    // It did a part and asked something, and a person has put the card back here since.
    const left = r.answering && r.asked && commit !== r.passed ? r.asked : null;
    // Its reviewed work was held before its push, and a person has put the card back here since.
    if (!r.answering && pull.head === r.passed) r.asked = null;
    const unsent = !r.answering && r.passed && pull.head !== r.passed ? r.asked : null;
    const conflict = `${asks.length ? "It" : pull.url} conflicts with \`${pull.base}\`.`;
    if (!asks.length && !left && !unsent && (!pull.conflicts || r.conflicted === pull.head)) {
      const key = `conflict ${pull.head}`;
      if (!pull.conflicts || r.told === key) return this.save();
      r.told = key;
      return this.park(card, r, "Needs you", `${conflict} Its author was asked to repair that, and its last commit is still the same.`);
    }
    const what = [...(left || unsent ? [`Its question on ${pull.url} was answered, so its author finishes.`] : []), ...(asks.length ? [`Its maintainers wrote on ${pull.url}:\n${asks.map((a) => `- ${a.url}`).join("\n")}`] : []), ...(pull.conflicts ? [conflict] : [])].join("\n\n");
    this.recovered(r);
    Object.assign(r, { parked: false, slot: null, quiet: 0, rounds: 0 });
    if (!unsent) Object.assign(r, { asked: prompts.toAnswer(what, left !== null), answering: true });
    if (asks.length) r.heard = asks.at(-1)!.at;
    if (pull.conflicts) r.conflicted = pull.head;
    this.tell(r, what);
    return this.say(card, r, prompts.askedPrompt(unsent ? `${what}\n\n${unsent}` : r.asked!));
  }

  /** A card already started that has no slot: its turn is to be written to, or its reviewer to be found. */
  private waits = (r: CardRecord) => !r.parked && !r.slot && (r.pending !== null || (r.role === "review" && !r.reviewThreadId));

  private async seat(r: CardRecord): Promise<void> {
    const card = this.cards.get(r.number);
    if (!card || !this.waits(r)) return;
    if ((await this.replaceReviewer(card, r)) === "waits") return;
    return r.pending ? this.deliver(card, r) : this.findReviewer(card, r);
  }

  private async reviewDone(card: Card, r: CardRecord, thread: Thread): Promise<void> {
    const review = readBlock(await this.p.t3.lastReply(thread.id), "card-review");
    if (!review || (review.verdict !== "pass" && review.verdict !== "changes")) return this.correct(card, r, "Your last message has no readable `card-review` block.");
    const found = Array.isArray(review.findings) ? (review.findings as Record<string, unknown>[]) : [];
    const findings = found.map((f, i) => `${i + 1}. \`${f?.where ?? "?"}\`: ${f?.problem ?? ""}\n   Evidence: ${f?.evidence ?? "none"}`).join("\n");
    // The card has what was found; the author gets how to see it again.
    const text = `**Review by ${r.reviewAccount}: ${review.verdict}.** ${review.summary ?? ""}`.trim() + (found.length ? `\n\n${found.map((f) => `- ${f?.title || f?.problem || "?"}`).join("\n")}` : "") + lines("Friction", review.friction) + lines("Next", review.next);
    const house = await this.house(r);
    const { lands } = house;
    // Without its author, or when it changes at each attempt, a person sends it.
    const sends = house.sends && this.snapshot.threads.has(r.threadId ?? "") && r.rounds <= this.config.reviewRounds;
    const reviewed = r.reviewed ?? (await this.p.git.tip(r.repo, r.branch));
    // From here on it is the author's turn, whoever asks for it.
    Object.assign(r, { role: "work", slot: null, hadReview: true });
    if (review.verdict === "pass") {
      r.findings = null;
      if (!lands && !sends && house.reviews.length) return this.park(card, r, "Needs you", `${text}\n\n${unposted(r)}`);
      if (!lands && !sends) return this.park(card, r, "To merge", house.sends ? `${text}\n\nIts author does not send it any more. Open its pull request, or check that the open one has \`${reviewed.slice(0, 10)}\`.` : text);
      this.tell(r, text);
      this.recovered(r);
      if (!lands) {
        r.passed = reviewed;
        return this.send(card, r);
      }
      Object.assign(r, { passed: reviewed, landing: true, quiet: 0, runId: this.snapshot.threads.get(r.threadId ?? "")?.latestRunId ?? null });
      return this.show(card, r, "Working");
    }
    r.findings = findings || String(review.summary ?? "");
    r.asked = prompts.toFix(r.findings, house);
    if (r.rounds >= this.config.reviewRounds) return this.park(card, r, "Needs you", `${text}\n\nThe agents already went through ${r.rounds} rounds of fixes.`);
    this.tell(r, text);
    this.recovered(r);
    r.rounds++;
    return this.say(card, r, prompts.askedPrompt(r.asked));
  }

  /** True when the card is not as its reviewer last got it. It gets it now. */
  private changed(card: Card, r: CardRecord): boolean {
    const text = createHash("sha256").update(`${card.title}\n${card.body}`).digest("hex");
    const differs = r.cardText !== text;
    r.cardText = text;
    return differs;
  }

  /** What people need, for the card, with its pull request the first time. */
  private brief(r: CardRecord, result: Record<string, unknown>): string {
    const pull = pullOf(result);
    const link = pull && pull !== r.shown ? `\n\nPull request: ${pull}` : "";
    r.shown = pull ?? r.shown;
    return `${result.summary ?? ""}${link}${lines("Friction", result.friction)}${lines("Next", result.next)}`;
  }

  /** What maintainers write from now on, its author may not read by itself. */
  private send(card: Card, r: CardRecord): Promise<void> {
    r.heard ??= this.stamp();
    Object.assign(r, { asked: r.reviews?.length ? prompts.toPost : prompts.toSend(r), answering: false });
    return this.say(card, r, prompts.askedPrompt(r.asked!));
  }

  /** Reviewed work goes to the default branch by itself in the repositories of the board's owner, and in those that `lands` names. */
  private lands = async (r: CardRecord) => this.isOurs(await this.p.git.home(r.repo));
  /** Its author opens the pull request itself, in the repository of somebody else. */
  private sends = async (r: CardRecord) => {
    const home = await this.p.git.home(r.repo);
    const { sends = [], reviewRounds } = this.config;
    return reviewRounds > 0 && home !== null && !this.isOurs(home) && (sends === true || isOf(home, sends));
  };
  private isOurs = (name: string | null) => name !== null && isOf(name, [this.config.board.owner, ...(this.config.lands ?? [])]);

  /**
   * One step of reviewed work to the default branch. Only the commit that passed is ever merged
   * there, through its pull request; whatever else has to change goes through its author, and through a review when it differs.
   */
  private async land(card: Card, r: CardRecord): Promise<void> {
    const commit = r.passed!;
    if (!r.merged && !(await this.lands(r))) return this.park(card, r, "To merge", "`lands` does not name its repository any more, so it is not merged by itself.");
    const back = (problem: string) => {
      if (!this.snapshot.threads.has(r.threadId ?? "")) return this.park(card, r, "Needs you", lost(r));
      r.landing = false;
      return this.correct(card, r, problem);
    };
    const wrote = ordinal(this.snapshot.threads.get(r.threadId ?? "")?.latestRunId ?? null) > ordinal(r.runId);
    if (wrote || (await this.p.git.tip(r.repo, r.branch)) !== commit) {
      // Somebody went on with it in T3: it is followed as work again, which may follow a merge.
      const way = r.merged ? null : await this.p.git.way(r.repo, r.branch, commit, r.baseCommit!);
      if (way?.at === "landed") r.merged = way.merged;
      Object.assign(r, { landing: false, slot: this.ownerOf(r) });
      return this.show(card, r, "Working");
    }
    const way = r.merged ? null : await this.p.git.way(r.repo, r.branch, commit, r.baseCommit!);
    if (way?.at === "landed") {
      // The workflows of the merge start now.
      Object.assign(r, { merged: way.merged, quiet: 0 });
      this.p.log(`#${r.number} is on the default branch, as ${way.merged}`);
      return this.show(card, r, "Working");
    }
    if (way?.at === "foreign") return this.park(card, r, "To merge", "Its branch started from commits that are not on the default branch, so it is not merged by itself.");
    const checks = way ? way.checks : await this.p.git.checks(r.repo, r.merged!);
    if (typeof checks === "object") return this.checksFailed(card, r, checks.failed);
    if (way?.at === "behind") return back(prompts.rebasePrompt(r));
    if (this.waitForChecks(card, r, checks, r.merged ?? commit)) return;
    if (way) {
      if (checks === "none" || !way.pull) return back(prompts.uncheckedPrompt(r));
      // The next look says what it became, even when a merge succeeds and does not say so.
      await this.p.git.merge(r.repo, way.pull, commit);
      return this.show(card, r, "Working");
    }
    await this.p.git.deleteRemote(r.repo, r.branch, commit).catch((error: Error) => this.p.log(`#${r.number}: ${error.message}`));
    const open = await this.p.git.unprotected(r.repo).catch(() => null);
    r.close = true;
    return this.park(card, r, "Done", `**Merged** as \`${r.merged}\`.${open ? `\n\nThat branch is not protected: \`agent-board protect ${open}\` gives it our ruleset.` : ""}`);
  }

  private async checksFailed(card: Card, r: CardRecord, failed: string[]): Promise<void> {
    const fixes = r.landing ? r.rounds : (r.checkFixes ?? 0);
    const merged = r.landing ? r.merged : null;
    if (fixes >= this.config.reviewRounds) {
      const after = fixes ? ` still fail after ${fixes} rounds of fixes` : " failed";
      return this.park(card, r, "Needs you", `These workflows${after}: ${failed.join(", ")}.${merged ? ` The work is on the default branch, as \`${merged}\`.` : ""}`);
    }
    if (!this.snapshot.threads.has(r.threadId ?? "")) return this.park(card, r, "Needs you", `These workflows failed on ${merged ? "the default branch" : "its last commit"}: ${failed.join(", ")}. ${lost(r)}`);
    if (r.landing) r.rounds++;
    else r.checkFixes = fixes + 1;
    r.landing = false;
    this.recovered(r);
    return this.say(card, r, prompts.askedPrompt(prompts.brokenPrompt(r.branch, failed, merged)));
  }

  private waitForChecks(card: Card, r: CardRecord, checks: Checks, commit: string): boolean {
    if (checks !== "running" && !(checks === "none" && r.quiet < CHECKS_START)) return false;
    if (r.quiet < TELL_QUIET) this.show(card, r, "Working");
    else {
      this.tellOnce(r, `checks ${commit}`, `The workflows of \`${commit}\` have not ended for ${TELL_QUIET / 60} hours. The card goes on by itself once they do.`);
      this.show(card, r, "Needs you");
    }
    return true;
  }

  /** `more` is for the agent alone. */
  private async correct(card: Card, r: CardRecord, problem: string, more = ""): Promise<void> {
    if (r.badAnswers + 1 >= MAX_BAD_ANSWERS) return this.park(card, r, "Needs you", `The agent did not finish properly, after ${MAX_BAD_ANSWERS} attempts: ${problem}`);
    r.badAnswers++;
    return this.say(card, r, prompts.correctPrompt(problem + more, r.role));
  }

  /** Who may review: another provider than the author's, unless it has no room now. Waiting for its reset would hold the work for hours or days. */
  private reviewers(r: CardRecord): string[] {
    const names = this.mayReview(r);
    const author = this.config.accounts[r.account]?.provider;
    const others = names.filter((n) => this.config.accounts[n]!.provider !== author);
    // One that reports no usage is waited for, and told about: it may only be for a moment.
    const free = (all: string[]) => all.filter((n) => !this.snapshot.usage.has(this.config.accounts[n]!.instance) || !this.roomProblem(n, null));
    const lasting = (all: string[]) => all.filter((n) => !this.weekIsOver(n));
    return [free(others), free(names), lasting(others), lasting(names), others].find((all) => all.length) ?? names;
  }

  /**
   * The account that takes the review now. When those of another provider have room and no free slot,
   * the author's provider reviews too: the work would wait for hours while an account is left idle.
   */
  private reviewerNow(r: CardRecord): string | null {
    if (r.refused?.length) {
      const names = this.mayReview(r);
      const provider = this.config.accounts[r.failedReviewer ?? ""]?.provider;
      return this.pick(names.filter((n) => this.config.accounts[n]!.provider !== provider), null, "review") ?? this.pick(names, null, "review");
    }
    const wanted = this.reviewers(r);
    const now = this.pick(wanted, null, "review");
    if (now || wanted.some((n) => !this.snapshot.usage.has(this.config.accounts[n]!.instance))) return now;
    return this.pick(this.mayReview(r), null, "review");
  }

  /** The accounts with slots here. After one failed at this review, those of another provider, or else the others, while their week lasts. */
  private mayReview(r: CardRecord): string[] {
    const names = Object.keys(this.config.accounts).filter((n) => {
      const a = this.config.accounts[n]!;
      return a.slots > 0 && !isOff(a) && !r.refused?.includes(a.instance);
    });
    const failed = this.config.accounts[r.failedReviewer ?? ""];
    if (!failed || r.refused?.length) return names;
    const others = names.filter((n) => n !== r.failedReviewer);
    return [others.filter((n) => this.config.accounts[n]!.provider !== failed.provider), others].find((all) => all.some((n) => !this.weekIsOver(n))) ?? names;
  }

  /** Once for each review: when the next one fails too, the cause is elsewhere. */
  private async reviewerFails(r: CardRecord, thread: Thread): Promise<void> {
    // A message on its way may have reached the thread, which then runs.
    if (r.role !== "review" || r.parked || r.pending || !r.reviewThreadId || !r.retryAt || r.failures < CHANGE_FAILURES || r.failedReviewer || this.config.paused) return;
    const name = r.reviewAccount!;
    // Its slot is free for the next one.
    const { slot } = r;
    r.slot = null;
    const next = this.reviewerNow({ ...r, failedReviewer: name });
    r.slot = slot;
    if (!next || next === name) return;
    this.p.log(`#${r.number} changes its reviewer: ${name} failed ${r.failures} times in a row`);
    await this.p.t3.settle(thread);
    Object.assign(r, { failedReviewer: name, reviewThreadId: null, slot: null, pending: null, held: null, failures: 0, told: null, retryAt: null });
    this.save();
  }

  /** A reviewer whose week is over would keep the card for days: another one reviews it from the start. */
  private async reviewerGone(r: CardRecord, thread: Thread | undefined): Promise<boolean> {
    if (r.role !== "review" || !thread || !this.weekIsOver(r.reviewAccount ?? "") || this.weekIsOver(this.reviewers(r)[0] ?? r.reviewAccount ?? "")) return false;
    const state = stateOf(thread, r.runId);
    if (r.pending ? r.pending.kind === "start" || r.pending.tried : state !== "limited" && !(state === "stopped" && r.held === thread.latestRunId)) return false;
    this.p.log(`#${r.number} changes its reviewer: ${isOff(this.config.accounts[r.reviewAccount!]!) ? `${r.reviewAccount} is off` : `the week of ${r.reviewAccount} is over`}`);
    // Left alone, T3 would restart it at the reset, beside the new review.
    await this.p.t3.settle(thread);
    Object.assign(r, { reviewThreadId: null, slot: null, pending: null, held: null, retryAt: null });
    this.save();
    return true;
  }

  /**
   * The next round of a review whose account is at a limit, or has had no free slot for a while, goes
   * to one that has both. Only while its thread is idle, and no other message: the first reviewer
   * alone knows what those are about.
   */
  private async replaceReviewer(card: Card, r: CardRecord): Promise<"kept" | "replaced" | "waits"> {
    const thread = this.snapshot.threads.get(r.reviewThreadId ?? "");
    if (r.role !== "review" || r.pending?.kind !== "send" || !r.pending.round || this.config.paused || stateOf(thread, r.runId) !== "done") return "kept";
    const exhausted = this.isExhausted(r);
    const crowded = !r.pending.tried && !this.hasSlot(r.reviewAccount ?? "") && this.now() - Date.parse(r.pending.since ?? "") >= SLOT_WAIT;
    if (!(exhausted ? this.othersHaveRoom(r) : crowded && this.reviewerNow(r))) return "kept";
    if (!this.reviewerNow(r)) {
      this.show(card, r, "Working");
      return "waits";
    }
    this.p.log(`#${r.number} changes its reviewer: ${r.reviewAccount} ${exhausted ? "is at its limit" : "has no free slot"}`);
    await this.p.t3.settle(thread!);
    Object.assign(r, { reviewThreadId: null, pending: null, held: null, retryAt: null });
    this.save();
    return "replaced";
  }

  private othersHaveRoom = (r: CardRecord) => this.reviewers(r).some((n) => !this.roomProblem(n, null));

  private async findReviewer(card: Card, r: CardRecord): Promise<void> {
    const candidates = this.reviewers(r);
    const name = this.config.paused ? null : this.reviewerNow(r);
    if (name) {
      Object.assign(r, { reviewAccount: name, slot: name, quiet: 0, pending: { kind: "start", title: `Review of #${r.number}: ${card.title}`, at: this.stamp() } });
      return this.deliver(card, r);
    }
    if (candidates.length && candidates.every((n) => !this.snapshot.usage.has(this.config.accounts[n]!.instance))) {
      if (++r.quiet >= TELL_QUIET) {
        this.tellOnce(r, "no usage", `The review cannot start: ${noUsage(candidates)}`);
        return this.show(card, r, "Needs you");
      }
    } else r.quiet = 0;
    return this.show(card, r, this.othersHaveRoom(r) ? "Working" : "Limited");
  }

  // ---- A card to start -------------------------------------------------------------------------

  /** The Ready cards that can go on now, in the order of the board. */
  async startable(): Promise<Start[]> {
    this.waiting.clear();
    this.hoped.clear();
    this.unreadable = [];
    this.machine = await this.p.machine();
    const chosen: Start[] = [];
    // As the cards were when they started: editing an issue does not change what its agent writes.
    // Those of other computers as they are now, since only their dispatchers know more.
    const others = this.underWayElsewhere();
    const busy = [...this.records.filter((r) => !r.parked), ...others.flatMap((c) => readSpec(c) ?? [])];
    for (const card of this.cards.values()) {
      const record = this.recordOf(card.number);
      const wanted = record ? record.parked && isGo(this.movedByPerson(card, record), record) : card.column === "Ready";
      if (!wanted) continue;
      if (this.isElsewhere(card)) {
        // Both dispatchers can look in the same minute: of two cards on the same files, the higher one starts.
        if (card.open && !this.waitsForCards(card)) busy.push(...[readSpec(card) ?? []].flat());
        this.waiting.set(card.number, `runs on ${machineOf(card.body) ?? "the computer without a name"}`);
        continue;
      }
      if (!card.open) {
        this.waiting.set(card.number, "its issue is closed");
        continue;
      }
      const again = record?.threadId && this.snapshot.threads.has(record.threadId) ? record : null;
      let spec: CardSpec;
      const open: number[] = [];
      try {
        spec = parseCard(card.body);
        checkSpec(again ? { ...spec, accounts: [again.account] } : spec, this.config);
        if (this.waitsForItself(card.number, spec.depends)) throw new Error("it depends on itself, directly or through another card");
        for (const d of spec.depends) {
          const state = await this.stateOfCard(d);
          if (state === "missing") throw new Error(`it depends on #${d}, which does not exist`);
          if (state === "open") open.push(d);
        }
      } catch (error) {
        this.unreadable.push([card, (error as Error).message]);
        continue;
      }
      const go = (account: string, model: string) => void chosen.push({ card, spec, account, model, again });
      // A thread that still runs is only followed again.
      if (again && this.running(again)) go(again.account, again.model);
      else if (this.config.paused) this.waiting.set(card.number, "the board is paused");
      else if (open.length) this.waiting.set(card.number, `waits for ${open.map((d) => `#${d}`).join(", ")}`);
      else if ([...busy, ...chosen.map((c) => c.spec)].some((s) => overlap(s, spec))) this.waiting.set(card.number, "another card writes the same files");
      else if (again) {
        // It started already, so the reserve does not concern it. A review waits for its slot by itself.
        const taken = chosen.map((c) => c.account);
        if (again.role === "review" || (this.hasSlot(again.account, taken) && !this.isExhausted(again))) go(again.account, again.model);
        else this.waiting.set(card.number, `${again.account}: ${isOff(this.config.accounts[again.account]!) ? "it is off" : this.isExhausted(again) ? "limit reached" : this.crowded(again.account)}`);
      } else if (this.machine) this.waiting.set(card.number, this.machine);
      else {
        const names = spec.accounts.length ? spec.accounts : this.authors(spec.model);
        const account = this.pick(names, spec.model, "card", chosen.map((c) => c.account));
        if (account) go(account, spec.model ?? this.config.accounts[account]!.model);
        else {
          this.waiting.set(card.number, names.map((n) => `${n}: ${this.roomProblem(n, spec.model, "card") ?? this.crowded(n)}`).join("; "));
          this.hoped.set(card.number, names);
        }
      }
    }
    return chosen;
  }

  private async begin({ card, spec, account, model }: Start): Promise<void> {
    // A review put back in Ready may have taken it in this same look.
    if (!this.hasSlot(account)) return;
    const base = spec.base ?? (await this.p.git.defaultBase(spec.repo).catch(() => "HEAD"));
    await this.p.git.check(spec.repo, base);
    const r: CardRecord = { ...blank(card), account, slot: account, model, base, repo: spec.repo, touches: spec.touches, reviews: spec.review };
    r.pending = { kind: "start", title: `#${card.number} ${card.title}`, at: this.stamp() };
    this.records = [...this.records.filter((x) => x.number !== card.number), r];
    this.save();
    return this.guarded(r, () => this.deliver(card, r));
  }

  private async goOn({ card, spec, again }: Start): Promise<void> {
    const r = again!;
    const running = this.running(r);
    this.recovered(r);
    Object.assign(r, { parked: false, close: false, quiet: 0, touches: spec.touches, placed: card.column });
    if (r.reviews?.length && spec.review.length) r.reviews = spec.review;
    const house = await this.house(r);
    if (running) {
      r.slot = this.ownerOf(r);
      return this.show(card, r, "Working");
    }
    if (r.role === "work") {
      Object.assign(r, { rounds: 0, checkFixes: 0, rebaseTip: null });
      // Its author is told to read all that is there.
      if (house.sends && r.pull) r.heard = this.stamp();
    } else this.changed(card, r); // Its reviewer is told to read it.
    if (r.role === "work" || this.reviewerIsThere(r)) await this.say(card, r, prompts.readyAgainPrompt(card, r, house, !r.merged || (await this.p.git.tip(r.repo, r.branch)) === r.passed));
    else r.reviewThreadId = null;
    return this.seat(r);
  }

  private house = async (r: CardRecord): Promise<prompts.House> => {
    const { reviews = [] } = r;
    const rules = this.config.rules ?? "";
    // Its branch goes nowhere, whoever owns the repository. Nothing is posted that nobody checked.
    if (reviews.length) return { lands: false, sends: this.config.reviewRounds > 0, reviews, rules };
    return { lands: await this.lands(r), sends: await this.sends(r), reviews, rules };
  };

  /** Keeps a card that cannot start in Needs you, with the reason, until a person moves it. */
  private refuse(card: Card, reason: string): void {
    const r = this.recordOf(card.number) ?? blank(card);
    if (!this.records.includes(r)) this.records = [...this.records, r];
    r.placed = card.column;
    this.park(card, r, "Needs you", reason);
  }

  private async stateOfCard(number: number): Promise<"open" | "closed" | "missing"> {
    const card = this.cards.get(number);
    if (card) return !card.open || card.column === "Done" ? "closed" : "open";
    if (this.closed.has(number)) return "closed";
    const state = await this.p.board.stateOf(number).catch(() => "open" as const);
    if (state === "closed") this.closed.add(number);
    return state;
  }

  /** Says once, on the first card that waits for it, that an account gives no sign of life. */
  private tellSilence(): void {
    for (const [name, account] of Object.entries(this.config.accounts)) {
      this.silent.set(name, this.snapshot.usage.has(account.instance) ? 0 : (this.silent.get(name) ?? 0) + 1);
    }
    const isSilent = (n: string) => this.silent.get(n)! >= TELL_QUIET;
    const hoped = [...this.hoped].map(([number, all]) => [number, all.filter((n) => !isOff(this.config.accounts[n]!))] as const);
    const [number, names] = hoped.find(([, all]) => all.every(isSilent) && all.some((n) => this.silent.get(n) !== Infinity)) ?? [];
    if (!number || !names) return;
    for (const n of names) this.silent.set(n, Infinity);
    this.refuse(this.cards.get(number)!, `This card and those after it cannot start: ${noUsage(names)} Then put this one back in Ready.`);
  }

  /** True when a card is among those it waits for, directly or not. */
  private waitsForItself(number: number, depends: number[], seen = new Set<number>()): boolean {
    return depends.some((d) => {
      if (d === number) return true;
      const card = this.cards.get(d);
      if (!card || seen.has(d)) return false;
      seen.add(d);
      try {
        return this.waitsForItself(number, parseCard(card.body).depends, seen);
      } catch {
        return false;
      }
    });
  }

  // ---- Accounts --------------------------------------------------------------------------------

  private crowded = (name: string) => (this.config.accounts[name]!.slots ? "its slots are taken" : "it has no slots on this computer");

  private roomProblem(name: string, model: string | null, what: "card" | "review" = "review"): string | null {
    const account = this.config.accounts[name]!;
    return noRoom(account, model ?? account.model, this.snapshot.usage, this.now(), what);
  }

  /** Asks about the limits of the account whose turn it is. */
  private at(question: typeof exhausted, r: CardRecord): boolean {
    const account = this.config.accounts[this.ownerOf(r) ?? ""];
    return account !== undefined && question(account, r.role === "work" ? r.model : account.model, this.snapshot.usage, this.now());
  }

  private isExhausted = (r: CardRecord) => this.at(exhausted, r);

  private isSpent(name: string): boolean {
    const account = this.config.accounts[name];
    return account !== undefined && exhausted(account, account.model, this.snapshot.usage, this.now());
  }

  /**
   * True when somebody refilled the account that stopped this thread, before its reset. T3's reading
   * can be minutes old, so the limit must have been seen used up since the thread stopped.
   */
  private isRefilled(o: { full?: string | null }, thread: Thread, name: string, spent: boolean): boolean {
    const account = this.config.accounts[name];
    if (spent && !(account && isOff(account))) o.full = thread.latestRunId;
    const reported = this.snapshot.usage.has(this.config.accounts[name]?.instance ?? "");
    return !spent && reported && o.full === thread.latestRunId && this.now() < Date.parse(thread.limitResetAt ?? "") - RESET_GRACE;
  }

  /**
   * A refill so soon after the limit that no reading saw it: a later one finds the account nearly unused.
   * Believed once: a thread may stop at a limit that no reading shows.
   */
  private isEmptied(thread: Thread, name: string): boolean {
    const windows = this.snapshot.usage.get(this.config.accounts[name]?.instance ?? "") ?? [];
    return windows.length > 0 && windows.every((w) => w.usedPercent < NEARLY_UNUSED && Date.parse(w.checkedAt ?? "") > Date.parse(thread.updatedAt)) && this.now() < Date.parse(thread.limitResetAt ?? "") - RESET_GRACE;
  }

  /**
   * T3 reads usage again by itself only while somebody uses it, so what the cards use, and a refill,
   * could go unseen for hours. Asked more often for an account that takes no new work, or whose limit
   * stopped a thread.
   */
  private async refreshUsage(): Promise<void> {
    const stopped = new Set<string | null>(this.records.filter((r) => r.column === "Limited").map((r) => this.ownerOf(r)));
    if (this.plan && !this.plan.next && this.snapshot.threads.get(this.plan.threadId ?? "")?.errorClass === "usage_limit") stopped.add(this.plan.account);
    const every = (name: string) => (stopped.has(name) || this.roomProblem(name, null) ? REFRESH_AFTER : REFRESH_FREE_AFTER);
    const due = Object.entries(this.config.accounts).filter(([name, a]) => this.now() >= (this.refreshed.get(a.instance)?.at ?? -Infinity) + every(name));
    await Promise.all(
      due.map(async ([name, { instance }]) => {
        const error = await this.p.t3.refreshUsage(instance).then(() => null, (e: Error) => e.message);
        // One that stays is told once.
        if (error && error !== this.refreshed.get(instance)?.error) this.p.log(`the usage of ${name} was not read again: ${error}`);
        this.refreshed.set(instance, { at: this.now(), error });
      }),
    );
  }

  private weekIsOver(name: string): boolean {
    const account = this.config.accounts[name];
    return account !== undefined && weekOver(account, account.model, this.snapshot.usage, this.now());
  }

  /** `taken` are the slots given out in this look. */
  private hasSlot(name: string, taken: string[] = []): boolean {
    const inUse = [...this.records.flatMap((r) => r.slot ?? []), ...taken, ...(this.plan && !this.plan.next ? [this.plan.account] : [])];
    // The agents of an account that is off have stopped: the others may take their place.
    const running = inUse.filter((u) => u === name || !isOff(this.config.accounts[u] ?? this.config.accounts[name]!));
    return running.length < this.config.maxThreads && inUse.filter((u) => u === name).length < this.config.accounts[name]!.slots;
  }

  /** The accounts for new work: those kept for reviews only while no other has room. */
  private authors(model: string | null, all = Object.keys(this.config.accounts)): string[] {
    const first = all.filter((n) => !this.config.accounts[n]!.reviewer);
    return first.some((n) => !this.roomProblem(n, model, "card")) ? first : all;
  }

  /** An account with a free slot and room in its limits. */
  private pick(names: string[], model: string | null, what: "card" | "review", taken: string[] = []): string | null {
    const free = names.filter((n) => this.hasSlot(n, taken) && !this.roomProblem(n, model, what));
    return byWeekEnd(free, this.config, this.snapshot.usage, this.now())[0] ?? null;
  }

  // ---- New cards, and updates -------------------------------------------------------------------

  /** Keeps the board from running dry: one session writes new cards when an account is left idle, since no card can start on it. */
  private async planning(): Promise<void> {
    if (this.plan && !this.plan.next) return this.followPlan(this.plan);
    const planner = this.config.planner;
    if (!planner || this.config.paused || this.machine || (this.plan && this.now() < Date.parse(this.plan.next!) && !this.isDry(this.plan))) return;
    if ([...this.cards.values()].filter((c) => c.open && c.column === "Ready" && !this.isElsewhere(c)).length >= PLAN_ENOUGH) return;
    const account = this.pick(planner.accounts ?? this.authors(null), null, "card");
    if (!account) return;
    // Saved first: an attempt whose end is unknown is then found by its title.
    const plan: Plan = { title: `Plan cards, ${this.stamp().slice(0, 16)}`, account, at: this.stamp(), known: this.pastIdeas(), threadId: null, runId: null, quiet: 0, next: null };
    this.keep(plan);
    try {
      const { model } = this.config.accounts[account]!;
      const started = await this.p.t3.start({ repo: planner.folder, title: plan.title, message: prompts.planPrompt(this.config.board, this.p.command, planner.brief), account: this.config.accounts[account]!, model });
      this.keep(Object.assign(plan, started));
      this.p.log(`planner started on ${account}`);
    } catch (error) {
      this.p.log(`planner: ${(error as Error).message}`);
    }
  }

  /** The last session wrote cards, and on no computer is one left to start or under way. One at its limit leaves the other accounts idle. */
  private isDry = (plan: Plan) =>
    plan.wrote === true &&
    this.now() - Date.parse(plan.at) >= PLAN_DRY &&
    this.records.every((r) => r.parked || r.column === "Limited") &&
    !this.underWayElsewhere().some((c) => c.column === "Working") &&
    ![...this.cards.values()].some((c) => c.open && c.column === "Ready" && !this.waitsForCards(c));

  private async followPlan(plan: Plan): Promise<void> {
    if (!plan.threadId) {
      const there = [...this.snapshot.threads.values()].find((t) => t.title === plan.title && Date.parse(t.createdAt) >= Date.parse(plan.at));
      if (there) Object.assign(plan, { threadId: there.id, runId: there.latestRunId, quiet: 0 });
      else if (++plan.quiet >= CUT_AFTER) return this.endPlan(plan, undefined, "did not start", PLAN_FAILED);
      return this.keep(plan);
    }
    const thread = this.snapshot.threads.get(plan.threadId);
    const state = stateOf(thread, plan.runId);
    if (state === "gone" || state === "cut") {
      if (++plan.quiet >= CUT_AFTER) return this.endPlan(plan, thread, `is ${state}`, PLAN_FAILED);
      return this.keep(plan);
    }
    if (state !== "asks") plan.quiet = 0;
    if (state === "done") {
      const added = this.pastIdeas().some((n) => !plan.known.includes(n));
      plan.wrote = added;
      return this.endPlan(plan, thread, added ? "wrote new cards" : "wrote no card", added ? (this.config.planner?.hours ?? PLAN_HOURS) * 60 * MINUTE : PLAN_NOTHING);
    }
    if (state === "failed" || state === "stopped") return this.endPlan(plan, thread, state === "failed" ? `failed: ${thread!.error}` : "was stopped", PLAN_FAILED);
    const over = this.weekIsOver(plan.account) ? "reached the reserve of its account" : this.now() - Date.parse(plan.at) > PLAN_LONGEST ? "took too long" : state === "asks" && ++plan.quiet >= CUT_AFTER ? "asked something, and nobody answers it" : null;
    if (!over) {
      const { limitResetAt, updatedAt } = thread!;
      const spent = this.isSpent(plan.account);
      const refilled = state === "limited" && this.isRefilled(plan, thread!, plan.account, spent);
      if (state === "limited" && !spent && (refilled || this.now() > Date.parse(limitResetAt ?? updatedAt) + RESET_GRACE)) plan.runId = (await this.p.t3.send(plan.threadId, prompts.resumePrompt)).runId;
      return this.keep(plan);
    }
    if (state === "limited") return this.endPlan(plan, thread, over, PLAN_FAILED);
    // It keeps its slot until it is seen stopped, so that a stop that failed is tried again.
    this.p.log(`planner ${over}`);
    this.keep(plan);
    return this.p.t3.interrupt(plan.threadId, thread!.latestRunId!);
  }

  private async endPlan(plan: Plan, thread: Thread | undefined, how: string, wait: number): Promise<void> {
    this.p.log(`planner ${how}`);
    this.keep(Object.assign(plan, { next: this.stamp(wait) }));
    if (thread) await this.p.t3.settle(thread);
  }

  private keep(plan: Plan): void {
    this.plan = plan;
    this.p.store.savePlan(plan);
  }

  private pastIdeas = () => [...this.cards.values()].filter((c) => c.column && c.column !== "Ideas").map((c) => c.number);

  /**
   * Once a day, merges Dependabot's updates in the repositories of the board: nobody else looks at them.
   * One with a card under way waits for its end, since a merge would send its author to a rebase.
   */
  private async updates(): Promise<void> {
    // One computer does it for all.
    if (this.config.machine || this.now() - this.updatedAt < UPDATE_EVERY) return;
    this.updatedAt = this.now();
    const note = (error: Error) => void this.p.log(`updates: ${error.message}`);
    const homes = async (repos: string[]) => {
      const all = [];
      for (const repo of new Set(repos)) all.push((await this.p.git.home(repo).catch(note))?.toLowerCase() ?? null);
      return all;
    };
    const names = await homes([...this.cards.values()].flatMap((c) => readSpec(c)?.repo ?? []));
    const busy = await homes([...this.records.flatMap((r) => r.repo || []), ...this.underWayElsewhere().flatMap((c) => readSpec(c)?.repo ?? [])]);
    for (const name of new Set([this.config.board.repository.toLowerCase(), ...names])) {
      if (name && this.isOurs(name) && !busy.includes(name)) for (const line of (await this.p.git.update(name).catch(note)) ?? []) this.p.log(line);
    }
  }

  // ---- Threads ---------------------------------------------------------------------------------

  private recordOf = (number: number) => this.records.find((r) => r.number === number);
  private threadOf = (r: CardRecord) => (r.role === "work" ? r.threadId : r.reviewThreadId);
  private ownerOf = (r: CardRecord) => (r.role === "work" ? r.account : r.reviewAccount);
  private reviewerIsThere = (r: CardRecord) => r.reviewThreadId !== null && this.snapshot.threads.has(r.reviewThreadId) && (this.config.accounts[r.reviewAccount ?? ""]?.slots ?? 0) > 0;
  private stamp = (after = 0) => new Date(this.now() + after).toISOString();
  private mayRetry = (r: CardRecord) => !r.retryAt || this.now() >= Date.parse(r.retryAt);
  private recovered = (r: CardRecord) => void Object.assign(r, { failures: 0, badAnswers: 0, retryAt: null, told: null, failedReviewer: null, refused: [] });

  private running(r: CardRecord): boolean {
    const id = this.threadOf(r);
    return id !== null && ["busy", "asks", "limited"].includes(stateOf(this.snapshot.threads.get(id), r.runId));
  }

  private async say(card: Card, r: CardRecord, message: string, round = false): Promise<void> {
    const thread = this.snapshot.threads.get(this.threadOf(r)!);
    r.runId = thread?.latestRunId ?? null;
    r.pending = { kind: "send", message, after: ordinal(r.runId), tried: false, ...(round ? { round, since: this.stamp() } : {}) };
    r.held = null;
    this.save();
    if (r.slot) return this.deliver(card, r);
  }

  /**
   * Starts the pending thread or sends the pending message, once the card has a slot. It was saved
   * first, and is looked for in T3 before a second attempt, so that a crash or an unclear answer
   * neither loses nor repeats it.
   */
  private async deliver(card: Card, r: CardRecord): Promise<void> {
    const pending = r.pending!;
    const name = this.ownerOf(r)!;
    if (!r.slot) {
      if (this.isExhausted(r)) return this.show(card, r, "Limited");
      if (!this.config.accounts[name]) return this.park(card, r, "Needs you", `The configuration has no account called ${name} any more.`);
      if (r.role === "work" && !this.config.accounts[name]!.slots) return this.park(card, r, "Needs you", `The configuration gives ${name} no slot on this computer.`);
      if (!this.hasSlot(name)) return this.show(card, r, "Working");
      r.slot = name;
    }
    const there = pending.kind === "start" ? [...this.snapshot.threads.values()].find((t) => t.title === pending.title && Date.parse(t.createdAt) >= Date.parse(pending.at)) : undefined;
    if (!there && this.isExhausted(r)) {
      // Another reviewer is looked for.
      if (pending.kind === "start" && r.role === "review" && (this.weekIsOver(name) || (this.mayRetry(r) && this.othersHaveRoom(r)))) Object.assign(r, { slot: null, pending: null, retryAt: null });
      // An attempt whose end is unknown may have reached the thread, which is then followed, and stopped.
      const heard = pending.kind === "send" && pending.tried && (await this.p.t3.heard(this.threadOf(r)!, pending.message, pending.after));
      if (heard) Object.assign(r, { runId: this.snapshot.threads.get(this.threadOf(r)!)?.latestRunId ?? r.runId, pending: null, retryAt: null, quiet: 0, sentAt: this.stamp() });
      return this.show(card, r, "Limited");
    }
    if (!there && !this.mayRetry(r)) return this.show(card, r, this.columnOf(r, "Working"));
    try {
      if (pending.kind === "start") {
        const started = there ? { threadId: there.id, runId: there.latestRunId } : await this.start(card, r, pending.title);
        if (r.role === "review") r.reviewThreadId = started.threadId;
        else Object.assign(r, { threadId: started.threadId, baseCommit: null });
        r.runId = started.runId;
        this.p.log(`#${r.number} ${r.role} started on ${name}`);
      } else {
        const id = this.threadOf(r)!;
        const heard = pending.tried && (await this.p.t3.heard(id, pending.message, pending.after));
        pending.tried = true;
        this.save();
        r.runId = heard ? (this.snapshot.threads.get(id)?.latestRunId ?? r.runId) : (await this.p.t3.send(id, pending.message)).runId;
      }
    } catch (error) {
      if (!this.failed(card, r, (error as Error).message)) this.show(card, r, this.columnOf(r, "Working"));
      return;
    }
    Object.assign(r, { pending: null, retryAt: null, quiet: 0, sentAt: this.stamp() });
    return this.show(card, r, "Working");
  }

  /** The name of a card's branch. Another computer may have started a card of the same subject and pushed nothing yet. */
  private subjectOf(card: Card): string {
    const name = slug(card.title);
    return [...this.cards.values()].some((c) => c.open && c.number !== card.number && slug(c.title) === name) ? `${name}-${card.number}` : name;
  }

  private async start(card: Card, r: CardRecord, title: string) {
    const review = r.role === "review";
    if (review) this.changed(card, r);
    const account = this.config.accounts[this.ownerOf(r)!];
    if (!account) throw new Error(`no account is called ${this.ownerOf(r)} any more`);
    // An attempt that failed may have left its branch behind.
    const branch = await this.p.git.freeBranch(r.repo, review ? `${r.branch}-review` : this.subjectOf(card));
    if (!review) r.branch = branch;
    this.save();
    return this.p.t3.start({
      repo: r.repo,
      title,
      message: review ? prompts.reviewPrompt(card, r, await this.house(r)) : prompts.workPrompt(card, r, await this.house(r)),
      // By its commit: for a branch, T3 takes what was pushed of it.
      branch: { name: branch, from: review ? (r.reviewed ??= await this.p.git.tip(r.repo, r.branch)) : r.base },
      account,
      model: review ? account.model : r.model,
    });
  }

  // ---- The board -------------------------------------------------------------------------------

  /** The column a person moved the card to since the dispatcher last placed it, or null. */
  private movedByPerson(card: Card, r: CardRecord): Column | null {
    if (card.column === r.placed) return null;
    const settled = this.now() - Date.parse(r.movedAt) > MOVE_SETTLES;
    return settled || card.column !== r.previous ? card.column : null;
  }

  private tell(r: CardRecord, text: string): void {
    r.outbox.push({ text, at: this.stamp(), tried: false });
    this.save();
  }

  private tellOnce(r: CardRecord, key: string, text: string): void {
    if (r.told === key) return;
    r.told = key;
    this.tell(r, text);
  }

  /** Leaves the card to a person, and its slot to another card. */
  private park(card: Card, r: CardRecord, column: Column, comment: string | null): void {
    const runId = this.snapshot.threads.get(this.threadOf(r) ?? "")?.latestRunId ?? null;
    Object.assign(r, { parked: true, away: false, slot: null, pending: null, checking: null, refusalRun: null, landing: false, held: null, retryAt: null, runId });
    if (comment) this.tell(r, comment);
    this.show(card, r, column);
  }

  /** Says where the card belongs. */
  private show(card: Card, r: CardRecord, column: Column): void {
    r.column = column;
    this.save();
  }

  /** Writes what the board does not have yet: the comments in their order, then the column. */
  private async write(r: CardRecord): Promise<void> {
    const card = this.cards.get(r.number);
    if (!card || (r.placed === r.column && !r.outbox.length && !r.close) || (r.boardRetryAt && this.now() < Date.parse(r.boardRetryAt))) return;
    try {
      while (r.outbox.length) {
        const { text, at, tried } = r.outbox[0]!;
        if (!tried || !(await this.p.board.hasComment(card, text, at))) {
          r.outbox[0]!.tried = true;
          this.save();
          await this.p.board.comment(card, text);
        }
        r.outbox.shift();
        this.save();
      }
      // A card a person took back while GitHub refused the move waits where they put it.
      if (r.placed !== r.column && !(r.parked && this.movedByPerson(card, r))) {
        if (card.column !== r.column) await this.p.board.move(card, r.column);
        Object.assign(r, { placed: r.column, movedAt: this.stamp(), previous: card.column });
        card.column = r.column;
        this.p.log(`#${r.number} → ${r.column}`);
      }
      // Not where a person took it back.
      if (r.close && card.column === "Done") {
        if (card.open) await this.p.board.close(card);
        r.close = false;
      }
      Object.assign(r, { boardErrors: 0, boardRetryAt: null });
    } catch (error) {
      r.boardErrors++;
      r.boardRetryAt = this.stamp(Math.min(2 ** (r.boardErrors - 1), BOARD_PAUSE) * MINUTE);
      if (r.boardErrors === 1) this.p.log(`#${r.number}: the board will be told later: ${(error as Error).message}`);
    }
    this.save();
  }

  /** Puts the card's threads away in T3. One that still runs is left: a person closed the card under it. */
  private async settle(r: CardRecord): Promise<void> {
    for (const id of [r.threadId, r.reviewThreadId]) {
      const thread = this.snapshot.threads.get(id ?? "");
      if (!thread || stateOf(thread, null) === "busy") continue;
      await this.p.t3.settle(thread).catch((error: Error) => this.p.log(`#${r.number}: ${error.message}`));
    }
  }

  /** While a card waits for others, its threads leave the list of the active ones. The next message brings one back. */
  private async putAway(r: CardRecord): Promise<void> {
    if (r.away) return;
    const threads = [r.threadId, r.reviewThreadId].flatMap((id) => this.snapshot.threads.get(id ?? "") ?? []);
    // One that a limit stopped goes on at the reset, unless it is put away.
    if (threads.some((t) => ["busy", "asks", "limited"].includes(stateOf(t, null)))) return;
    // A person wrote there meanwhile, and wants to read the answer.
    const own = (t: Thread) => t.id !== this.threadOf(r) || ordinal(t.latestRunId) <= ordinal(r.runId);
    try {
      for (const t of threads.filter(own)) await this.p.t3.settle(t);
      r.away = true;
      this.save();
    } catch (error) {
      // Tried again at the next look: T3 refuses while it compacts the thread.
      if (!this.kept.has(r.number)) this.p.log(`#${r.number}: its threads are put away later: ${(error as Error).message}`);
      this.kept.add(r.number);
    }
  }

  private drop(r: CardRecord, why: string): void {
    this.records = this.records.filter((x) => x !== r);
    this.save();
    this.p.log(`#${r.number} ${why}: no longer followed`);
  }

  private save(): void {
    this.p.store.save(this.records);
  }
}

export function cardStatus(r: CardRecord): string {
  const checks = r.checking?.commit ?? (r.landing ? r.merged ?? r.passed : null);
  const wait = checks ? `, waits for checks on ${checks.slice(0, 10)}` : r.parked || r.slot ? "" : ", waits for a slot";
  return `#${r.number} ${r.column}: ${r.role} by ${r.role === "work" ? r.account : (r.reviewAccount ?? "nobody yet")}, ${r.branch}${wait}${r.retryAt ? `, next attempt at ${r.retryAt}` : ""}`;
}

function readSpec(card: Card): CardSpec | null {
  try {
    return parseCard(card.body);
  } catch {
    return null;
  }
}

/** Working counts too: it is where a person drags a card they want to see worked on. To merge does for reviews: they have nothing that is merged. */
const isGo = (column: Column | null, r?: CardRecord) => column === "Ready" || column === "Working" || (column === "To merge" && !!r?.reviews?.length);

const noUsage = (names: string[]) => `T3 has reported no usage for ${names.join(", ")} for ${TELL_QUIET / 60} hours. Check in T3 that the account is signed in.`;

const blank = (card: Card): CardRecord => ({
  number: card.number, role: "work", account: "", slot: null, model: "", branch: "", base: "", baseCommit: null, tip: null, repo: "", touches: [], machine: machineOf(card.body),
  threadId: null, reviewAccount: null, reviewThreadId: null, runId: null, rounds: 0,
  failures: 0, badAnswers: 0, retryAt: null, errors: 0, absent: 0, quiet: 0, seen: null, told: null,
  pending: null, parked: false, column: "Ready", placed: card.column, previous: null, movedAt: new Date(0).toISOString(), sentAt: new Date(0).toISOString(),
  outbox: [], boardErrors: 0, boardRetryAt: null,
});

const lines = (title: string, value: unknown) => {
  const all = (Array.isArray(value) ? value : [value]).filter((v) => v !== null && v !== undefined && v !== "").map((v) => (typeof v === "string" ? v : JSON.stringify(v)));
  return all.length ? `\n\n${title}:\n${all.map((v) => `- ${v}`).join("\n")}` : "";
};

const pullOf = (result: Record<string, unknown>) => (typeof result.pullRequest === "string" && result.pullRequest ? result.pullRequest : null);

/** Whether these name the repository, called owner/name, or its owner. */
const isOf = (repository: string, names: string[]) => {
  const name = repository.toLowerCase();
  return names.some((n) => [name, name.split("/")[0]].includes(n.toLowerCase()));
};

const unposted = (r: CardRecord) => `Nobody posts these reviews: they are the files \`review-*.md\` on \`${r.branch}\`. Post those that are not there yet, then put the card in Done.`;

/** All of it, for the reviewer. */
const report = (result: Record<string, unknown>) => `${result.summary ?? ""}${lines("Notes", result.notes)}${lines("Checks", result.checks)}`;
