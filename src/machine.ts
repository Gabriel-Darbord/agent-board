import { availableParallelism, cpus, loadavg } from "node:os";
import { exec } from "./exec.ts";
import { chargeIn, RESUME, watches } from "./guard.ts";

/** Why this computer should not take more work now. */
export async function machineProblem(home: string): Promise<string | null> {
  let battery: number | null = null;
  if (process.platform === "darwin") {
    try {
      battery = chargeIn(await exec("pmset", ["-g", "batt"], { timeoutMs: 5_000 }));
    } catch {
      return "the computer's battery cannot be read";
    }
    if (battery !== null && !watches(home)) return "the battery guard does not run: `agent-board install` starts it";
  }
  if (process.platform === "win32") return crowded(busy());
  return overload(loadavg()[1]!, availableParallelism(), battery);
}

let before = times();
/** Windows has no load average: the share of its processors that worked since the last look. */
function busy(): number {
  const now = times();
  const [idle, all] = [now.idle - before.idle, now.all - before.all];
  before = now;
  return all > 0 ? 1 - idle / all : 0;
}

function times(): { idle: number; all: number } {
  const each = cpus().map((c) => c.times);
  return { idle: each.reduce((sum, t) => sum + t.idle, 0), all: each.reduce((sum, t) => sum + t.user + t.nice + t.sys + t.idle + t.irq, 0) };
}

export const crowded = (share: number) => (share > 0.9 ? `the computer is overloaded: its processors are ${Math.round(share * 100)}% busy` : null);

/** `load` is the average of five minutes: a short burst holds nothing. */
export function overload(load: number, cores: number, battery: number | null): string | null {
  if (battery !== null && battery < RESUME) return `the computer's battery is at ${battery}%`;
  if (load > cores) return `the computer is overloaded: ${Math.ceil(load)} tasks want its ${cores} cores`;
  return null;
}
