/** The columns of the board. People move cards to Ready, Ideas and Done; the dispatcher does the rest. */
export const COLUMNS = ["Ideas", "Ready", "Working", "Limited", "Needs you", "To merge", "Done"] as const;
export type Column = (typeof COLUMNS)[number];

export interface AccountConfig {
  /** T3's provider instance id. */
  instance: string;
  /** Who makes the model: a review runs on another provider than the work. */
  provider: string;
  model: string;
  options?: Record<string, string>;
  /** Cards this account works on at once. */
  slots: number;
  /** True for an account kept for reviews: it takes new cards only while no other account has room. */
  reviewer?: boolean;
  /** Percentage of the weekly limit that the board never uses. */
  weeklyReserve: number;
  /** No new card starts above this percentage of the weekly limit, but those that started go on, reviews included. Without it, only the reserve counts. At 0, the account only reviews. */
  weeklyMax?: number;
  /** No new card or review starts above this percentage of the session limit. */
  sessionMax: number;
}

export interface Config {
  board: { owner: string; project: number; repository: string };
  paused: boolean;
  maxThreads: number;
  reviewRounds: number;
  accounts: Record<string, AccountConfig>;
  /** The name of this computer on the cards. Without it, this one takes the cards that name none. */
  machine?: string;
  /** The other computers that a card can name, each with its own dispatcher. `wake` is a program, with its arguments, that wakes one. */
  machines?: Record<string, { wake?: string[] }>;
  /** Where on GitHub reviewed work is merged by itself, besides the repositories of the board's owner: an owner, or a repository as owner/name. */
  lands?: string[];
  /** The same, for where a card's agent opens the pull request itself, once its work is reviewed, or `true` for everybody's. Elsewhere, a person does. */
  sends?: string[] | true;
  /** What every agent is told: in the file, the path of a text; once read, the text. */
  rules?: string;
  /** Writes new cards when an account is left idle. */
  planner?: {
    /** The folder it works in: a project of T3, or it becomes one. */
    folder: string;
    /** The accounts it may use; without it, the same as for a card. */
    accounts?: string[];
    /** Hours before the next session, after one that wrote cards. */
    hours?: number;
    /** Where ideas come from and which need a person: in the file, the path of a text; once read, the text. */
    brief: string;
  };
}

/** What the dispatcher remembers of the last planning session. */
export interface Plan {
  title: string;
  account: string;
  at: string;
  /** The cards that were past Ideas before it. */
  known: number[];
  threadId: string | null;
  runId: string | null;
  /** Looks in a row at which its thread was missing, cut, or asked something. */
  quiet: number;
  /** As on a card. */
  full?: string | null;
  /** It wrote cards for agents. */
  wrote?: boolean;
  /** No other one before this, unless the board is dry; null while it runs. */
  next: string | null;
}

export interface UsageWindow {
  kind: string;
  label: string;
  usedPercent: number;
  resetsAt: string | null;
  /** When the provider said so. */
  checkedAt?: string | null;
}

/** The usage of each T3 provider instance; an instance that reports none is absent. */
export type Usage = Map<string, UsageWindow[]>;

/** What a card says about itself, in the `card` block of its issue. */
export interface CardSpec {
  repo: string;
  base: string | null;
  accounts: string[];
  model: string | null;
  depends: number[];
  touches: string[];
  /** Pull requests of other people in `repo`: the card is to review them, and changes no code. */
  review: number[];
  /** The computer that takes it, or null for the one without a name. */
  machine: string | null;
}

export interface Card {
  number: number;
  title: string;
  body: string;
  url: string;
  open: boolean;
  column: Column | null;
}

export interface Thread {
  id: string;
  title: string;
  status: string;
  latestRunId: string | null;
  errorClass: string | null;
  error: string | null;
  limitResetAt: string | null;
  /** The agent asks a person something: a question or an approval. */
  asks: boolean;
  /** A blocking user input question, excluding approvals and private requests. */
  inputId?: string | null;
  /** Background work or other threads that will wake the agent. */
  waits: boolean;
  /** A person stopped the latest run. */
  stopRequested: boolean;
  worktree: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface Snapshot {
  threads: Map<string, Thread>;
  usage: Usage;
}

export type Pending =
  /** A thread with this title, made after `at`, is the one asked for. */
  | { kind: "start"; title: string; at: string }
  /** `after` is the thread's last run before the message. */
  /** `round`: the author's new work, for the reviewer or for another one, ready at `since`. */
  | { kind: "send"; message: string; after: number; tried: boolean; round?: boolean; since?: string };

/** What the dispatcher remembers of a card. */
export interface CardRecord {
  number: number;
  /** Whose turn it is. */
  role: "work" | "review";
  account: string;
  /** The account whose slot the card holds. */
  slot: string | null;
  model: string;
  branch: string;
  base: string;
  /** Where the branch left `base`, read once: the base may move or disappear later. */
  baseCommit: string | null;
  /** The branch's last commit when its agent last stopped with parts of the card left. */
  tip?: string | null;
  /** The commit under review, and the last one that passed. */
  reviewed?: string | null;
  passed?: string | null;
  /** What `passed` became on the default branch. */
  merged?: string | null;
  /** The author's report while the dispatcher checks its commit before review. */
  checking?: { commit: string; result: Record<string, unknown> } | null;
  /** Failed workflows sent back before the next review, separate from malformed answers. */
  checkFixes?: number;
  /** The pull request that the card shows already. */
  shown?: string | null;
  /** A digest of the card as its reviewer last got it. */
  cardText?: string;
  /** A request to rebase this commit is outstanding. */
  rebaseTip?: string | null;
  /** `passed` is on its way to the default branch, or its checks run there. */
  landing?: boolean;
  /** What the author said each time it stopped with parts left, for the reviewer. */
  reports?: string[];
  /** The run the dispatcher stopped at the reserve of its account. Any other one is a person's, who wants it to run. */
  held?: string | null;
  /** The run that stopped at a limit which T3 then reported as used up. Room before the reset is a refill. */
  full?: string | null;
  /** The last findings, then with what the author said of them, for a reviewer who was not there. */
  findings?: string | null;
  answered?: string | null;
  /** What the author was asked after the last review, until it has done it. */
  asked?: string | null;
  /** `asked` is what maintainers want, or a conflict: the pull request does not have the answer yet. */
  answering?: boolean;
  /** The pull request in the repository of somebody else, up to when its author was sent what the maintainers wrote there, and the commit it was asked to free of conflicts. */
  pull?: string | null;
  heard?: string | null;
  conflicted?: string | null;
  /** The issue is to be closed. */
  close?: boolean;
  repo: string;
  touches: string[];
  /** The pull requests of other people that it reviews. */
  reviews?: number[];
  /** The one its card named when it started. */
  machine?: string | null;
  threadId: string | null;
  reviewAccount: string | null;
  reviewThreadId: string | null;
  /** The account whose turns failed at this review, until another one has done it. */
  failedReviewer?: string | null;
  /** Provider instances that refused this work or review, until it succeeds. */
  refused?: string[];
  /** The run being stopped because the provider offered to switch models. */
  refusalRun?: string | null;
  /** The run the current thread must reach before its end counts. */
  runId: string | null;
  /** A reviewer has given a verdict, even if nobody asked for fixes. */
  hadReview?: boolean;
  /** Rounds of fixes asked for. */
  rounds: number;
  /** Starts, messages and turns that failed, in a row. */
  failures: number;
  /** Answers in a row that could not be used. */
  badAnswers: number;
  /** No restart before this. */
  retryAt: string | null;
  /** Looks in a row at which this card itself caused an error. */
  errors: number;
  /** Looks in a row at which the board did not have the card. */
  absent: number;
  /** Looks in a row at which its thread had not moved, and when it last did. */
  quiet: number;
  seen: string | null;
  /** The last thing said once in a comment. */
  told: string | null;
  /** A start or a message on its way. */
  pending: Pending | null;
  /** Nothing happens until a person moves the card, or its pull request does. */
  parked: boolean;
  /** Its threads were put away since it is parked. Once only: one that a person writes in stays in sight. */
  away?: boolean;
  /** Where the card belongs; where the board has it, as far as the dispatcher knows; and before that. */
  column: Column;
  placed: Column | null;
  previous: Column | null;
  movedAt: string;
  /** When its thread was last started or written to. */
  sentAt: string;
  /** Comments the board does not have yet. */
  outbox: { text: string; at: string; tried: boolean }[];
  /** Writes GitHub refused in a row, and no other one before this. */
  boardErrors: number;
  boardRetryAt: string | null;
}
