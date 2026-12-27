// Keeps a Mac laptop alive on a charger weaker than its work. It asks no agent, no account and no
// server: launchd runs one pass every 30 seconds, and what a pass paused is written down first.
import fs from "node:fs";
import path from "node:path";
import { exec } from "./exec.ts";
import { write } from "./files.ts";

/** Below the first charge, what uses the processor is paused, until the last one; below the second, every agent too. */
export const PAUSE = 20;
export const PAUSE_ALL = 10;
export const RESUME = 30;
/** Percentages of one core. */
const HOT = 30;
const VM_HOT = 100;
const SAMPLE = 2_000;
/** A guard that has not finished a pass for that long does not run. */
const SILENT = 5 * 60_000;

export interface Process {
  pid: number;
  ppid: number;
  /** Numbers come back: a process is its number and its start. */
  start: string;
  /** Seconds of processor time since its start. */
  time: number;
  stopped: boolean;
  /** False for another user's, such as root's: it only shows who started what. */
  mine: boolean;
  command: string;
}

export interface Paused {
  processes: { pid: number; start: string; command: string }[];
  containers: string[];
}

export interface System {
  /** In percent; null without a battery. Throws when it cannot be read. */
  charge(): Promise<number | null>;
  processes(): Promise<Process[]>;
  /** Percentages of one core, by container. */
  containers(): Promise<Map<string, number>>;
  signal(pid: number, signal: "SIGSTOP" | "SIGCONT"): void;
  docker(action: "pause" | "unpause", container: string): Promise<void>;
  wait(ms: number): Promise<void>;
}

const NOTHING: Paused = { processes: [], containers: [] };
const AGENT = /^(claude|codex|opencode)$/;
/** The virtual machine that holds the containers, and the builds, which are no container. */
const VM = /OrbStack Helper$|com\.apple\.Virtualization\.VirtualMachine$|com\.docker\.virtualization$|com\.docker\.backend$/;
/** The system, and what lets a person reach the computer. */
const SYSTEM = /^\/(System|Library(?!\/Developer)|usr\/(libexec|sbin))\/|^\/Users\/[^/]+\/\.(t3\/tools|claude\/remote)\/|(^|\/)(tailscaled|cloudflared|sshd|tmux|screen)$/i;
/** Spared until the battery is very low, but for those that a person needs to come back. */
const APPLICATION = /^(\/Users\/[^/]+)?\/(Applications|Library(?!\/(Caches|Developer)))\//;
const LIFELINE = /\/(T3 Code|Tailscale)[^/]*\.app\//;
const SHELL = /(^|\/)-?(ba|z|fi|da)?sh$/;

/**
 * What to stop now. `cpu` is the use of each process, in percent of one core; `spare` are this
 * program's own processes. It goes down from launchd. The system, applications and the shells they
 * open are the way in, and are left alone; what they started is judged, each command with all of its own.
 */
export function toStop(all: Process[], cpu: Map<number, number>, everything: boolean, paused: Paused, spare: number[]): Process[] {
  const byPid = new Map(all.map((p) => [p.pid, p]));
  const children = Map.groupBy(all, (p) => p.ppid);
  const below = (p: Process) => children.get(p.pid) ?? [];
  const tree = (p: Process): Process[] => [p, ...below(p).flatMap(tree)];
  const isAgent = (p: Process) => AGENT.test(path.basename(p.command));
  const isSpared = (p: Process) => !p.mine || SYSTEM.test(p.command) || VM.test(p.command) || (APPLICATION.test(p.command) && (!everything || LIFELINE.test(p.command)));
  const known = new Set(paused.processes.map((p) => `${p.pid} ${p.start}`));
  const use = (group: Process[]) => group.reduce((sum, p) => sum + (cpu.get(p.pid) ?? 0), 0);
  const chosen = new Set<Process>();
  const take = (group: Process[]) => {
    if (!group.some((p) => spare.includes(p.pid))) for (const p of group) chosen.add(p);
  };
  // An agent alone uses little: it stays, to answer a person, until the battery is very low.
  const agent = (p: Process) => (everything ? take(tree(p)) : below(p).forEach(command));
  const command = (p: Process): void => {
    if (isAgent(p)) return agent(p);
    const group: Process[] = [];
    const gather = (q: Process): void => {
      if (isAgent(q)) return agent(q);
      group.push(q);
      below(q).forEach(gather);
    };
    gather(p);
    // A command that was paused stays so, with what it started in between.
    if (use(group) >= HOT || group.some((q) => known.has(`${q.pid} ${q.start}`))) take(group);
  };
  const wayIn = (p: Process, parent: Process | null): void => {
    if (isAgent(p)) return agent(p);
    if (isSpared(p)) return below(p).forEach((child) => wayIn(child, p));
    // Left by its parent, or a server.
    if (!parent || parent.pid <= 1) return command(p);
    if (SHELL.test(p.command) ? use([p]) < HOT : APPLICATION.test(parent.command)) return below(p).forEach(command);
    command(p);
  };
  for (const p of all) if (!byPid.has(p.ppid)) wayIn(p, null);
  // A shell that sees its command stop takes the terminal back, and the command could never go on by
  // itself: the shell stops before it, and goes on after it.
  const shellOf = (p: Process): Process[] => {
    const parent = byPid.get(p.ppid);
    return parent && !chosen.has(parent) && SHELL.test(parent.command) && !tree(parent).some((q) => spare.includes(q.pid)) ? [parent] : [];
  };
  return [...new Set([...chosen].flatMap((p) => [...shellOf(p), p]))].filter((p) => p.mine && !p.stopped);
}

/** One pass. Gives a line for the log, or null when nothing changed. */
export async function guard(system: System, home: string, spare: number[] = [process.pid]): Promise<string | null> {
  const paused = load(home);
  const charge = await system.charge();
  if (charge === null || charge >= RESUME) {
    const released = await release(system, home);
    seen(home);
    return released ? `battery at ${charge ?? "?"}%: what was paused goes on` : null;
  }
  if (charge >= PAUSE && !paused.processes.length && !paused.containers.length) {
    seen(home);
    return null;
  }
  const everything = charge < PAUSE_ALL;
  const said: string[] = [];
  const first = await system.processes();
  await system.wait(SAMPLE);
  const all = await system.processes();
  const before = new Map(first.map((p) => [`${p.pid} ${p.start}`, p.time]));
  const cpu = new Map(all.map((p) => [p.pid, ((p.time - (before.get(`${p.pid} ${p.start}`) ?? 0)) * 100_000) / SAMPLE]));
  const stop = (list: Process[]) => {
    if (!list.length) return;
    paused.processes.push(...list.map(({ pid, start, command }) => ({ pid, start, command })));
    write(file(home), paused);
    for (const p of list) system.signal(p.pid, "SIGSTOP");
    said.push(`${list.length} processes (${[...new Set(list.map((p) => path.basename(p.command)))].slice(0, 6).join(", ")})`);
  };
  stop(toStop(all, cpu, everything, paused, spare));
  const vm = all.filter((p) => p.mine && VM.test(p.command) && !p.stopped && cpu.get(p.pid)! >= VM_HOT);
  if (vm.length) {
    const hot = [...(await system.containers().catch(() => new Map<string, number>()))].filter(([, use]) => use >= HOT).map(([id]) => id);
    if (hot.length) {
      paused.containers = [...new Set([...paused.containers, ...hot])];
      write(file(home), paused);
      const results = await Promise.allSettled(hot.map((id) => system.docker("pause", id)));
      const done = results.filter((r) => r.status === "fulfilled").length;
      if (done) said.push(`${done} containers`);
      else stop(vm);
    } else stop(vm);
  }
  seen(home);
  return said.length ? `battery at ${charge}%: paused ${said.join(" and ")}, until ${RESUME}%` : null;
}

/** Lets all that was paused go on. True when there was something. */
export async function release(system: System, home: string): Promise<boolean> {
  const paused = load(home);
  if (!paused.processes.length && !paused.containers.length) return false;
  const wasStopped = paused.processes.length;
  const now = new Map((await system.processes()).map((p) => [p.pid, p.start]));
  // The virtual machine first: without it, no container answers. Then children before their parents.
  for (const p of [...paused.processes].reverse().sort((a, b) => Number(VM.test(b.command)) - Number(VM.test(a.command)))) if (now.get(p.pid) === p.start) system.signal(p.pid, "SIGCONT");
  const left: string[] = [];
  for (const id of paused.containers) await system.docker("unpause", id).catch((error: Error) => void (/no such container|is not paused/i.test(error.message) || left.push(id)));
  write(file(home), { processes: [], containers: left });
  return wasStopped > 0 || left.length < paused.containers.length;
}

const file = (home: string) => path.join(home, "state", "paused.json");
const sign = (home: string) => path.join(home, "state", "guard");
const seen = (home: string) => {
  fs.mkdirSync(path.dirname(sign(home)), { recursive: true });
  fs.writeFileSync(sign(home), "");
};

export function load(home: string): Paused {
  try {
    return JSON.parse(fs.readFileSync(file(home), "utf8")) as Paused;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return structuredClone(NOTHING);
    throw error;
  }
}

/** When the guard last finished a pass. */
export const seenAt = (home: string): number | undefined => fs.statSync(sign(home), { throwIfNoEntry: false })?.mtimeMs;

/** Whether it did lately. */
export const watches = (home: string, now = Date.now()): boolean => now - (seenAt(home) ?? -Infinity) < SILENT;

/** What `pmset -g batt` says: the charge, or null on a computer without a battery. */
export function chargeIn(report: string): number | null {
  if (!report.includes("Now drawing from")) throw new Error("the battery cannot be read");
  const battery = /InternalBattery.*/.exec(report);
  if (!battery) return null;
  const charge = /\s(\d+)%/.exec(battery[0]);
  if (!charge) throw new Error("the battery cannot be read");
  return Number(charge[1]);
}

/** A line of `ps -o pid=,ppid=,uid=,state=,time=,lstart=,comm=`. */
export function processIn(line: string, user: number): Process | null {
  const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(?:(\d+)-)?(?:(\d+):)?(\d+):([\d.]+)\s+(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d+)\s+(.*)$/.exec(line);
  if (!m) return null;
  const [, pid, ppid, uid, state, days, hours, minutes, seconds, start, command] = m;
  return {
    pid: Number(pid), ppid: Number(ppid), mine: Number(uid) === user, start: start!, stopped: state!.startsWith("T"), command: command!.trim(),
    time: ((Number(days ?? 0) * 24 + Number(hours ?? 0)) * 60 + Number(minutes)) * 60 + Number(seconds),
  };
}

export const mac: System = {
  charge: async () => chargeIn(await exec("/usr/bin/pmset", ["-g", "batt"], { timeoutMs: 5_000 })),
  async processes() {
    const uid = process.getuid!();
    const out = await exec("/usr/bin/env", ["LC_ALL=C", "TZ=UTC", "/bin/ps", "-Axo", "pid=,ppid=,uid=,state=,time=,lstart=,comm="], { timeoutMs: 10_000 });
    return out.split("\n").flatMap((line) => processIn(line, uid) ?? []);
  },
  async containers() {
    const out = await exec("docker", ["stats", "--no-stream", "--format", "{{.ID}} {{.CPUPerc}}"], { timeoutMs: 15_000 });
    return new Map(out.split("\n").filter(Boolean).map((line) => [line.split(" ")[0]!, Number.parseFloat(line.split(" ")[1]!) || 0]));
  },
  signal(pid, signal) {
    try {
      process.kill(pid, signal);
    } catch {
      // It has ended, or belongs to the system: the others must stop all the same.
    }
  },
  docker: async (action, container) => void (await exec("docker", [action, container], { timeoutMs: 15_000 })),
  wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};
