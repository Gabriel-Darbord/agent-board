#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { text } from "node:stream/consumers";
import { exhausted, isOff, noRoom } from "../src/accounts.ts";
import { GitHubBoard } from "../src/board.ts";
import { Dispatcher } from "../src/dispatcher.ts";
import { checkLength, checkSpec, isElsewhere, parseCard } from "../src/card.ts";
import { exec } from "../src/exec.ts";
import { FileStore, holderOf, lock, readConfig } from "../src/files.ts";
import { realGit } from "../src/git.ts";
import { guard, load, mac as macGuard } from "../src/guard.ts";
import * as mac from "../src/launchd.ts";
import { machineProblem } from "../src/machine.ts";
import { protect } from "../src/protect.ts";
import { setup } from "../src/setup.ts";
import { CliT3 } from "../src/t3.ts";
import { changeUse, useOf, usesOf, withUses } from "../src/uses.ts";
import * as windows from "../src/windows.ts";

/** The folder of the board: its config.json, and what the dispatcher keeps in `state`. */
const home = path.resolve(process.env.AGENT_BOARD_HOME ?? ".");
const config = () => readConfig(path.join(home, "config.json"));
const log = (line: string) => console.log(`${new Date().toISOString()} ${line}`);
/** For a session whose shell knows neither the home nor, maybe, the program. */
const command = () => `AGENT_BOARD_HOME=${quoted(home)} ${quoted(path.join(mac.folderOf("node"), "node"))} ${quoted(path.join(import.meta.dirname, "agent-board.ts"))}`;
const t3 = new CliT3();
const dispatcher = () => new Dispatcher({ t3, board: new GitHubBoard(config().board), git: realGit, store: new FileStore(path.join(home, "state", "cards.json")), config, machine: () => machineProblem(home), command: command(), log, stayAwake: windows.stayAwake, wake: ([program, ...args]) => exec(program!, args, { timeoutMs: 5 * POLL }) });
const system = process.platform === "win32" ? windows : mac;
const POLL = 60_000;

const commands: Record<string, () => Promise<void>> = {
  /** Looks and changes nothing. */
  async accounts() {
    const read = config();
    const [{ usage }, uses] = await Promise.all([t3.snapshot(new Set()), new GitHubBoard(read.board).cards().then(usesOf, (error: Error) => error)]);
    if (uses instanceof Error) console.log(`The board cannot be read, so these are the settings of config.json alone: ${uses.message}`);
    const applied = withUses(read, uses instanceof Error ? null : (uses?.body ?? null));
    for (const problem of applied.problems) console.log(`not followed: ${problem}`);
    for (const [name, a] of Object.entries(applied.config.accounts)) {
      const windows = (usage.get(a.instance) ?? []).map((w) => `${w.label} ${w.usedPercent}% used, resets ${w.resetsAt ?? "at an unknown time"}`);
      const problem = noRoom(a, a.model, usage, Date.now(), "card");
      console.log(`${name} (${useOf(a)}): ${!a.slots ? "no slots on this computer" : isOff(a) ? "starts nothing" : exhausted(a, a.model, usage, Date.now()) ? "at its limit or reserve" : problem ? `no new card: ${problem}` : "has room"}\n  ${windows.join("\n  ")}`);
    }
  },
  /** Changes how an account is used, on every computer. */
  async use() {
    const [name, use, keep] = process.argv.slice(3);
    if (!name) return commands.accounts!();
    const read = config();
    const board = new GitHubBoard(read.board);
    const card = usesOf(await board.cards());
    const body = changeUse(read, card?.body ?? null, name, use ?? "", keep);
    if (card) await board.edit(card, body);
    console.log(`${name}: ${useOf(withUses(read, body).config.accounts[name]!)}\n${card?.url ?? (await board.add("Ideas", "How each account is used", body))}`);
  },
  async status() {
    await commands.accounts!();
    const d = dispatcher();
    await d.look();
    const starting = await d.startable();
    for (const r of d.active) console.log(`#${r.number} ${r.column}: ${r.role} by ${r.role === "work" ? r.account : (r.reviewAccount ?? "nobody yet")}, ${r.branch}${r.parked || r.slot ? "" : ", waits for a slot"}${r.retryAt ? `, next attempt at ${r.retryAt}` : ""}`);
    for (const s of starting) console.log(`#${s.card.number} can start on ${s.account} with ${s.model}`);
    for (const [number, why] of d.waiting) console.log(`#${number} waits: ${why}`);
    console.log(`planner: ${d.planner}`);
    const paused = load(home);
    if (paused.processes.length || paused.containers.length) console.log(`battery guard: ${paused.processes.length} processes and ${paused.containers.length} containers are paused`);
  },
  /** For a planner: a card that could not start is refused before it is written. */
  async add() {
    const [column, title] = process.argv.slice(3);
    if ((column !== "Ready" && column !== "Ideas") || !title?.trim()) throw new Error('usage: agent-board add Ready|Ideas "<title>" < body.md');
    const body = await text(process.stdin);
    if (!body.trim()) throw new Error("the body of the card is read from the standard input, and it is empty");
    checkLength(body);
    const board = new GitHubBoard(config().board);
    if (column === "Ready") await ready(body, board);
    else if (!/^Question: /.test(body.trim())) throw new Error('a card for Ideas starts with the line "Question: …", which a person answers');
    console.log(await board.add(column, title.trim(), body));
  },
  async move() {
    const [number, column] = process.argv.slice(3);
    if (column !== "Ready" && column !== "Ideas") throw new Error("usage: agent-board move <number> Ready|Ideas");
    const board = new GitHubBoard(config().board);
    const card = (await board.cards()).find((c) => c.number === Number(number));
    if (!card) throw new Error(`the board has no card #${number}`);
    if (column === "Ready") await ready(card.body, board);
    await board.move(card, column);
  },
  async setup() {
    console.log(await setup(config().board));
  },
  async protect() {
    const names = process.argv.slice(3);
    if (!names.length) throw new Error("usage: agent-board protect <owner/name>...");
    for (const name of names) console.log(await protect(name));
  },
  async install() {
    config();
    console.log(await system.install(home));
  },
  async uninstall() {
    console.log(await system.uninstall(home));
  },
  /** One pass, which launchd starts every 30 seconds. With a charge, says what it would pause there and changes nothing. */
  async guard() {
    const spare = [process.pid, holderOf(path.join(home, "state", "lock")) ?? process.pid];
    if (process.argv[3] === undefined) {
      // A pass that hangs would keep the next ones from starting.
      setTimeout(() => process.exit(1), 90_000).unref();
      const line = await guard(macGuard, home, spare);
      if (line) log(line);
      return;
    }
    const charge = Number(process.argv[3]);
    if (!Number.isInteger(charge)) throw new Error("usage: agent-board guard [<charge in percent>]");
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "agent-board-guard-"));
    try {
      const line = await guard({ ...macGuard, charge: async () => charge, signal: () => {}, docker: async () => {} }, elsewhere, spare);
      const { processes, containers } = load(elsewhere);
      console.log([line ?? "nothing to pause", ...processes.map((p) => `  ${p.pid} ${p.command}`), ...containers.map((c) => `  container ${c}`)].join("\n"));
    } finally {
      fs.rmSync(elsewhere, { recursive: true });
    }
  },
  async run() {
    const release = lock(path.join(home, "state", "lock"));
    let stopping = false;
    let wake = () => {};
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      process.on(signal, () => {
        stopping = true;
        wake();
      });
    }
    try {
      const d = dispatcher();
      log("started");
      let trouble = "";
      while (!stopping) {
        const problem = await d.tick().then(() => "", (error: Error) => error.message);
        // A server that is down for a night is one line, not one a minute.
        if (problem !== trouble) log(problem ? `waiting: ${problem}` : "back to normal");
        trouble = problem;
        if (stopping) break;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, POLL);
          wake = () => {
            clearTimeout(timer);
            resolve();
          };
        });
      }
      log("stopped");
    } finally {
      windows.stayAwake(false);
      release();
    }
  },
};

async function ready(body: string, board: GitHubBoard): Promise<void> {
  const spec = parseCard(body);
  const { repo, base } = spec;
  checkSpec(spec, config());
  for (const d of spec.depends) if ((await board.stateOf(d)) === "missing") throw new Error(`it depends on #${d}, which does not exist`);
  // Another computer has its own copies of the repositories.
  if (!isElsewhere(body, config())) await realGit.check(repo, base ?? (await realGit.defaultBase(repo).catch(() => "HEAD")));
}

function quoted(word: string): string {
  return /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, "'\\''")}'`;
}

const chosen = commands[process.argv[2] ?? ""];
if (!chosen) {
  console.error("usage: agent-board run | status | accounts | use [<account> cards|spare|reviews|off [<keep>]] | add Ready|Ideas <title> | move <number> Ready|Ideas | setup | protect <owner/name>... | guard [<charge>] | install | uninstall");
  process.exit(2);
}
await chosen().catch((error: Error) => {
  console.error(error.message);
  process.exitCode = 1;
});
