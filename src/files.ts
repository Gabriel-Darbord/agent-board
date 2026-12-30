import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Store } from "./dispatcher.ts";
import type { CardRecord, Config, Plan } from "./types.ts";

export function readConfig(file: string): Config {
  if (!fs.existsSync(file)) throw new Error(`there is no ${file}: run agent-board in the folder of your board, or name that folder in AGENT_BOARD_HOME`);
  const { rules, ...rest } = JSON.parse(fs.readFileSync(file, "utf8")) as Omit<Config, "rules"> & { rules?: string | string[] };
  const c: Config = rest;
  const problem = (what: string): never => {
    throw new Error(`${file}: ${what}`);
  };
  if (!c.board?.owner || !Number.isInteger(c.board.project) || !/^[^/]+\/[^/]+$/.test(c.board.repository ?? "")) problem("`board` needs an owner, a project number and a repository as owner/name");
  if (typeof c.paused !== "boolean") problem("`paused` is true or false");
  for (const key of ["maxThreads", "reviewRounds"] as const) if (!Number.isInteger(c[key]) || c[key] < 0) problem(`\`${key}\` is a whole number`);
  if (!Object.keys(c.accounts ?? {}).length) problem("`accounts` is empty");
  for (const [name, a] of Object.entries(c.accounts)) {
    for (const key of ["instance", "provider", "model"] as const) if (!a[key]) problem(`the account ${name} needs \`${key}\``);
    for (const key of ["slots", "weeklyReserve", "sessionMax"] as const) if (typeof a[key] !== "number" || a[key] < 0) problem(`the account ${name} needs \`${key}\`, a number`);
    if (a.weeklyMax !== undefined && !(typeof a.weeklyMax === "number" && a.weeklyMax >= 0 && a.weeklyMax <= 100)) problem(`\`weeklyMax\` of the account ${name} is a percentage`);
  }
  if (c.machine !== undefined && !/^\S+$/.test(c.machine)) problem("`machine` is a name without spaces");
  for (const [name, m] of Object.entries(c.machines ?? {})) if (m.wake && !(Array.isArray(m.wake) && m.wake.length && m.wake.every((w) => typeof w === "string"))) problem(`\`wake\` of the machine ${name} is a list: a program and its arguments`);
  const owners = (list: unknown) => Array.isArray(list) && list.every((s) => typeof s === "string" && /^[^\s/]+(\/[^\s/]+)?$/.test(s));
  if (c.lands !== undefined && !owners(c.lands)) problem("`lands` is a list of owners or owner/name on GitHub");
  if (c.sends !== undefined && c.sends !== true && !owners(c.sends)) problem("`sends` is a list of owners or owner/name on GitHub, or true");
  const read = (name: string) => fs.readFileSync(path.resolve(path.dirname(file), name), "utf8");
  if (rules?.length) c.rules = [rules].flat().map(read).join("\n# all\n");
  if (c.planner) {
    if (!c.planner.folder || !c.planner.brief) problem("`planner` needs a `folder` and a `brief`");
    const { hours } = c.planner;
    if (hours !== undefined && !(typeof hours === "number" && hours > 0 && hours <= 1000)) problem("`hours` of `planner` is a number above 0, 1000 at most");
    const unknown = c.planner.accounts?.find((a) => !c.accounts[a]);
    if (unknown) problem(`no account is called ${unknown}`);
    c.planner = { ...c.planner, folder: path.normalize(c.planner.folder.replace(/^~(?=\/|$)/, os.homedir())), brief: read(c.planner.brief) };
  }
  return c;
}

export class FileStore implements Store {
  private readonly file: string;
  constructor(file: string) {
    this.file = file;
  }
  load(): CardRecord[] {
    return fs.existsSync(this.file) ? (JSON.parse(fs.readFileSync(this.file, "utf8")) as CardRecord[]) : [];
  }
  save(records: CardRecord[]): void {
    write(this.file, records);
  }
  private readonly plan = () => path.join(path.dirname(this.file), "planner.json");
  loadPlan(): Plan | null {
    return fs.existsSync(this.plan()) ? (JSON.parse(fs.readFileSync(this.plan(), "utf8")) as Plan) : null;
  }
  savePlan(plan: Plan | null): void {
    write(this.plan(), plan);
  }
}

export function write(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.new`, `${JSON.stringify(value, null, 2)}\n`);
  fs.renameSync(`${file}.new`, file);
}

/** Two dispatchers would start every card twice. Gives the function that releases the lock. */
export function lock(file: string): () => void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(file, identity(process.pid)!, { flag: "wx" });
      return () => fs.rmSync(file, { force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const holder = fs.readFileSync(file, "utf8");
      const pid = Number.parseInt(holder, 10);
      // On Linux, a dispatcher started before `identity` read the kernel's numbers holds the lock by its date.
      if (holder && (identity(pid) === holder || dated(pid) === holder)) throw new Error(`a dispatcher already runs, as process ${pid}`);
      fs.rmSync(file, { force: true });
    }
  }
  throw new Error("another dispatcher is starting");
}

/** The process that holds a lock, or null. */
export function holderOf(file: string): number | null {
  return fs.existsSync(file) ? Number.parseInt(fs.readFileSync(file, "utf8"), 10) || null : null;
}

/** A process by its number and its start, since numbers come back after a restart. */
function identity(pid: number): string | null {
  // On Linux, `ps` counts the start from a boot time that moves with the clock: the same process
  // would become another one. The kernel's own numbers stay: the boot, and the ticks from it to the start.
  if (process.platform === "linux") {
    try {
      const boot = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
      // The start is field 22; the name, field 2, is in parentheses and can hold anything.
      const ticks = fs.readFileSync(`/proc/${pid}/stat`, "utf8").replace(/^.*\) /s, "").split(" ")[19];
      return `${pid} ${boot} ${ticks}`;
    } catch {
      return null;
    }
  }
  return dated(pid);
}

function dated(pid: number): string | null {
  if (process.platform === "win32") {
    const ticks = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", `(Get-Process -Id ${pid}).StartTime.ToFileTimeUtc()`], { encoding: "utf8", windowsHide: true }).stdout?.trim();
    return ticks ? `${pid} ${ticks}` : null;
  }
  // `ps` writes the date in the language and time zone of whoever asks.
  const env = { ...process.env, LC_ALL: "C", TZ: "UTC" };
  const start = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", env }).stdout?.trim();
  return start ? `${pid} ${start}` : null;
}
