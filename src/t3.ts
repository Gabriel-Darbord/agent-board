// T3 Code through its CLI, and through the WebSocket its own app uses for what the CLI leaves out:
// why a thread stopped, when its limit resets, and how much of each account is used. The WebSocket
// is not a public contract, so everything read from it goes through `readThread` and `readUsage`.
// The two WebSocket calls follow Yardmaster's T3Ws.ts (MIT, https://github.com/ApostPap/yardmaster): NOTICE has its licence.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { exec } from "./exec.ts";
import { launched } from "./windows.ts";
import type { AccountConfig, Snapshot, Thread, Usage, UsageWindow } from "./types.ts";

export interface T3 {
  /** The threads with an id in `followed` are shown as they were before T3 compacted them by itself. */
  snapshot(followed: ReadonlySet<string>): Promise<Snapshot>;
  /** Has T3 ask a provider what is used now. The next snapshot tells. */
  refreshUsage(instance: string): Promise<void>;
  /** Without a branch, the thread works in the folder itself. */
  start(o: { repo: string; title: string; message: string; branch?: { name: string; from: string }; account: AccountConfig; model: string }): Promise<{ threadId: string; runId: string | null }>;
  /** The question of the pending input request, if it is still open. */
  question(threadId: string, inputId: string): Promise<string | null>;
  /** Keep the thread, its history and its worktree when another account takes over. */
  configure(threadId: string, account: AccountConfig, model: string): Promise<void>;
  send(threadId: string, message: string): Promise<{ runId: string | null }>;
  /** True when the thread has this message in a run after the `after`th. */
  heard(threadId: string, message: string, after: number): Promise<boolean>;
  /** Stops a run. The thread takes its next message as usual. */
  interrupt(threadId: string, runId: string, reason?: string): Promise<void>;
  /** Puts a thread away: out of the list of the active ones, back at its next message, and not restarted at a reset. */
  settle(thread: Thread): Promise<void>;
  /** The last message the agent wrote in its latest run that is no compaction by T3, or null. */
  lastReply(threadId: string): Promise<string | null>;
}

type Json = Record<string, unknown>;
const text = (v: unknown): string | null => (typeof v === "string" ? v : null);

/** `run:thread:<id>:ordinal:3` is the third run of its thread. */
export const ordinal = (runId: string | null) => Number(/:ordinal:(\d+)$/.exec(runId ?? "")?.[1] ?? 0);

export function readThread(shell: Json): Thread {
  const request = shell.pendingRuntimeRequest as Json | undefined;
  const background = (Array.isArray(shell.pendingBackgroundTasks) ? shell.pendingBackgroundTasks : []) as Json[];
  // T3's own rule (`backgroundWorkHoldsCompletion`): a command left running is as often a server as a wait.
  const held = background.filter((t) => t.awaited === true || t.kind === "subagent" || t.kind === "background_task");
  return {
    id: String(shell.id),
    title: text(shell.title) ?? "",
    status: text(shell.status) ?? "idle",
    latestRunId: text(shell.latestRunId),
    errorClass: text(shell.lastErrorClass),
    error: text(shell.lastError),
    limitResetAt: text(shell.usageLimitResetAt),
    inputId: request?.kind === "user_input" && !request.userOnly && request.blocking !== false ? text(request.id) : null,
    asks: shell.pendingRuntimeRequest != null || held.some((t) => t.needsUserAction === true),
    waits: held.length > 0 || shell.blockedOnThreadWait === true,
    stopRequested: shell.latestRunStopRequested === true,
    worktree: text(shell.worktreePath),
    createdAt: text(shell.createdAt) ?? "",
    updatedAt: text(shell.updatedAt) ?? "",
  };
}

/** The shell gives only an id. Ignore earlier questions and requests answered since that snapshot. */
export function pendingQuestion(projection: Json, inputId: string): string | null {
  const requests = (projection.runtimeRequests ?? []) as Json[];
  if (!requests.some((r) => r.id === inputId && r.kind === "user_input" && r.status === "pending")) return null;
  const items = (projection.turnItems ?? []) as Json[];
  const item = items.find((i) => i.type === "user_input_request" && i.requestId === inputId);
  const questions = item?.questions as Json[] | undefined;
  return questions?.length === 1 ? text(questions[0]!.question) : null;
}

/** What `t3 thread show` says of a thread. */
export interface Shown {
  thread: { latestRunId: string | null };
  messages?: { role: string; runId: string; text: string }[];
}

/**
 * The last run of a thread that somebody asked for, as its ordinal. T3 compacts an idle thread by
 * itself, in a run of its own that starts with a message of the system. When a limit stops that run,
 * T3 goes on with it at the reset, in one more run, whose message has the role of a person's. T3
 * leaves a compaction out of `latestRunId` unless it failed, so mostly these two are seen.
 */
export function askedRun(shown: Shown): number {
  const own = new Set<number>();
  const opening = new Map<number, { system: boolean; user: string[] }>();
  for (const { role, runId, text } of shown.messages ?? []) {
    const n = ordinal(runId);
    const run = opening.get(n) ?? { system: false, user: [] };
    if (role === "system" && text.trim() === "/compact") run.system = true;
    if (role === "user") run.user.push(text.trim());
    opening.set(n, run);
  }
  for (const [n, run] of [...opening].sort(([a], [b]) => a - b)) {
    if (run.system ? !run.user.length : own.has(n - 1) && run.user.length && run.user.every((t) => t === RESUMED)) own.add(n);
  }
  const latest = ordinal(shown.thread.latestRunId);
  if (!own.has(latest)) return latest;
  // Between them can be runs that never started, which have an ordinal and no message.
  const asked = [...opening.keys()].filter((n) => n < latest && !own.has(n));
  return asked.length ? Math.max(...asked) : Math.min(...own) - 1;
}
const RESUMED = "Continue where you left off.";

/** A thread as it was after that run. T3 compacts a thread only once its last run is completed. */
export const asOf = (thread: Thread, run: number): Thread =>
  run === ordinal(thread.latestRunId) ? thread : { ...thread, latestRunId: thread.latestRunId!.replace(/\d+$/, String(run)), status: "completed", errorClass: null, error: null, limitResetAt: null, stopRequested: false };

export function replyIn(shown: Shown): string | null {
  const run = askedRun(shown);
  return (shown.messages ?? []).filter((m) => m.role === "assistant" && ordinal(m.runId) === run).at(-1)?.text ?? null;
}

export function readUsage(config: Json): Usage {
  const usage: Usage = new Map();
  for (const provider of (config.providers ?? []) as Json[]) {
    const limits = provider.usageLimits as { checkedAt?: string; windows?: Json[] } | null | undefined;
    if (!limits?.windows?.length) continue;
    usage.set(
      String(provider.instanceId),
      limits.windows.map((w): UsageWindow => ({
        kind: text(w.kind) ?? "",
        label: text(w.label) ?? "",
        usedPercent: Number(w.usedPercent ?? 0),
        resetsAt: text(w.resetsAt),
        checkedAt: text(limits.checkedAt),
      })),
    );
  }
  return usage;
}

export class CliT3 implements T3 {
  private readonly home = process.env.T3CODE_HOME ?? path.join(os.homedir(), ".t3");
  /** The program and its first arguments, read once. */
  private program: string[] | null = null;
  /** The folders that are projects in T3, as of the last snapshot. */
  private projects = new Set<string>();
  /** The threads of the last snapshot, as T3 gave them. */
  private raw = new Map<string, Thread>();
  /** For a followed thread, the last run that somebody asked for, as of its run `latest`. */
  private readonly asked = new Map<string, { latest: string; run: number }>();

  private cli(args: string[], o: { input?: string; timeoutMs?: number } = {}): Promise<string> {
    const at = path.join(this.home, "bin", "t3");
    const windows = process.platform === "win32";
    this.program ??= windows ? launched(fs.readFileSync(`${at}.cmd`, "utf8")) : [at];
    // As t3.cmd sets it: the application then runs as Node.
    const env = windows ? { ...process.env, T3CODE_HOME: this.home, ELECTRON_RUN_AS_NODE: "1", T3CODE_DESKTOP_CLI_LAUNCHER: "1" } : undefined;
    return exec(this.program[0]!, [...this.program.slice(1), ...args], { ...o, env });
  }

  /** Works with a token that lives as long as the work. */
  private async session<T>(scope: string, work: (origin: string, token: string) => Promise<T>): Promise<T> {
    const issued = await this.cli(["auth", "session", "issue", "--scope", scope, "--ttl", "5m", "--label", "agent-board", "--json"]);
    const { sessionId, token } = JSON.parse(issued) as { sessionId: string; token: string };
    try {
      return await work(originOf(this.home), token);
    } finally {
      await this.cli(["auth", "session", "revoke", sessionId]).catch(() => {});
    }
  }

  async snapshot(followed: ReadonlySet<string>): Promise<Snapshot> {
    const { usage, threads } = await this.read();
    this.raw = threads;
    const seen = new Map(threads);
    for (const id of followed) {
      const thread = threads.get(id);
      if (thread) seen.set(id, asOf(thread, await this.lastAsked(thread)));
    }
    return { usage, threads: seen };
  }

  private async lastAsked(thread: Thread): Promise<number> {
    const latest = thread.latestRunId;
    // The first run of a thread is always asked for.
    if (!latest || ordinal(latest) < 2) return ordinal(latest);
    const known = this.asked.get(thread.id);
    if (known?.latest === latest) return known.run;
    try {
      const shown = await this.show(thread.id);
      // T3 can have started one more run since the thread list.
      const run = askedRun({ ...shown, thread: { latestRunId: latest } });
      if (shown.messages?.some((m) => m.runId === latest)) this.asked.set(thread.id, { latest, run });
      return run;
    } catch (error) {
      // Tried again at the next look; until then, what was known of it. A guess could look like an answer.
      if (known) return known.run;
      throw error;
    }
  }

  private async read(): Promise<Snapshot> {
    return this.session("orchestration:read", async (origin, token) => {
      const [config, shell] = await Promise.all([
        call(origin, token, "server.getConfig", {}, (m) => (m._tag === "Exit" ? succeeded(m.exit) : undefined)),
        call(origin, token, "orchestration.subscribeShell", {}, (m) => {
          if (m._tag === "Exit") throw new Error("T3 ended the thread list early");
          const item = ((m.values ?? []) as Json[]).find((v) => v.kind === "snapshot");
          return item?.snapshot as Json | undefined;
        }),
      ]);
      const roots = ((shell.projects ?? []) as Json[]).flatMap((p) => text(p.workspaceRoot) ?? []);
      this.projects = new Set(roots.map((root) => (fs.existsSync(root) ? fs.realpathSync(root) : root)));
      const shells = (shell.threads ?? []) as Json[];
      return { usage: readUsage(config), threads: new Map(shells.map((s) => [String(s.id), readThread(s)])) };
    });
  }

  async question(threadId: string, inputId: string) {
    const payload = { threadId, fields: ["runtimeRequests", "turnItems"] };
    const projection = await this.session("orchestration:read", (origin, token) =>
      call(origin, token, "orchestration.getThreadProjection", payload, (m) => m._tag === "Exit" ? succeeded(m.exit) : undefined));
    return pendingQuestion(projection, inputId);
  }

  async refreshUsage(instanceId: string) {
    // `limitsOnly` starts no health check and looks for no model.
    await this.session("orchestration:read", (origin, token) => call(origin, token, "server.refreshProviders", { instanceId, limitsOnly: true, fresh: true }, (m) => (m._tag === "Exit" ? succeeded(m.exit) : undefined)));
  }

  async settle(thread: Thread) {
    // A compaction that a limit stopped would start again at the reset too.
    const { id: threadId, latestRunId: runId, errorClass, limitResetAt: resetAt } = this.raw.get(thread.id) ?? thread;
    if (errorClass === "usage_limit" && runId && resetAt) await this.dispatch({ type: "thread.metadata.update", threadId, limitRecovery: { runId, resetAt, autoResume: false } }).catch(() => {});
    await this.dispatch({ type: "thread.settle", threadId });
  }

  async interrupt(threadId: string, runId: string, reason = "The week of this account is down to its reserve.") {
    // As T3's own Stop does it: without the last part, what the thread watches would wake it.
    await this.dispatch({ type: "run.interrupt", threadId, runId, holdQueue: true, reason });
  }

  private async dispatch(command: Json) {
    const payload = { ...command, commandId: `agent-board:${randomUUID()}` };
    await this.session("orchestration:operate", (origin, token) => call(origin, token, "orchestration.dispatchCommand", payload, (m) => (m._tag === "Exit" ? succeeded(m.exit) : undefined)));
  }

  private selection(account: AccountConfig, model: string): string[] {
    const args = ["--provider", account.instance, "--model", model];
    for (const [id, value] of Object.entries(account.options ?? {})) args.push("--option", `${id}=${value}`);
    return args;
  }

  async configure(threadId: string, account: AccountConfig, model: string) {
    await this.cli(["thread", "configure", "--json", ...this.selection(account, model), threadId]);
  }

  async start(o: Parameters<T3["start"]>[0]) {
    const args = ["thread", "start", "--json", "--title", o.title, ...this.selection(o.account, o.model)];
    if (o.branch) args.push("--worktree", o.branch.from, "--branch", o.branch.name);
    args.push(o.repo, "-");
    // Without a project of its own, a repository belongs to the project of a folder above it, and
    // T3 makes worktrees of that folder's repositories instead.
    const root = fs.realpathSync(o.repo);
    if (!this.projects.has(root)) {
      await this.cli(["project", "add", root]);
      this.projects.add(root);
    }
    const out = await this.cli(args, { input: o.message, timeoutMs: 120_000 });
    const started = JSON.parse(out) as { threadId: string; runId?: string };
    return { threadId: started.threadId, runId: started.runId ?? null };
  }

  async send(threadId: string, message: string) {
    const sent = JSON.parse(await this.cli(["thread", "send", "--json", threadId, "-"], { input: message })) as { runId?: string };
    return { runId: sent.runId ?? null };
  }

  private async show(threadId: string) {
    return JSON.parse(await this.cli(["thread", "show", "--json", "--messages", "50", threadId])) as Shown;
  }

  async heard(threadId: string, message: string, after: number) {
    const shown = await this.show(threadId);
    return (shown.messages ?? []).some((m) => m.role === "user" && ordinal(m.runId) > after && m.text.trim() === message.trim());
  }

  async lastReply(threadId: string) {
    return replyIn(await this.show(threadId));
  }
}

const originOf = (home: string) => (JSON.parse(fs.readFileSync(path.join(home, "userdata", "server-runtime.json"), "utf8")) as { origin: string }).origin;

function succeeded(exit: unknown): Json {
  const e = exit as { _tag?: string; value?: Json };
  if (e?._tag !== "Success" || !e.value) throw new Error(`T3 refused: ${JSON.stringify(exit).slice(0, 300)}`);
  return e.value;
}

/** One request on a connection of its own, until `pick` finds the answer in a message. */
function call(origin: string, token: string, tag: string, payload: Json, pick: (message: Json) => Json | undefined): Promise<Json> {
  const url = new URL("/ws", origin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("orchestrationProtocol", "2");
  // Node's WebSocket takes headers; its DOM-shaped type does not say so.
  const ws = new WebSocket(url, { headers: { authorization: `Bearer ${token}` } } as unknown as string[]);
  return new Promise<Json>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`T3 did not answer ${tag} in time`)), 20_000);
    const end = (settle: () => void) => {
      clearTimeout(timer);
      settle();
    };
    ws.addEventListener("open", () => ws.send(JSON.stringify({ _tag: "Request", id: "1", tag, payload, headers: [] })));
    ws.addEventListener("message", (event) => {
      try {
        for (const message of [JSON.parse(String(event.data)) as Json | Json[]].flat()) {
          if (message.requestId !== "1") continue;
          const answer = pick(message);
          if (answer) return end(() => resolve(answer));
        }
      } catch (error) {
        end(() => reject(error as Error));
      }
    });
    ws.addEventListener("error", () => end(() => reject(new Error(`could not connect to T3 Code at ${origin}`))));
    ws.addEventListener("close", () => end(() => reject(new Error("T3 Code closed the connection"))));
  }).finally(() => ws.close());
}
