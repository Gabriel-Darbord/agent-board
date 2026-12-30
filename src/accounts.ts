import type { AccountConfig, Config, Usage, UsageWindow } from "./types.ts";

/** A window that already reset is empty again, whatever the last reading said. */
const used = (w: UsageWindow, now: number) => (w.resetsAt && Date.parse(w.resetsAt) <= now ? 0 : w.usedPercent);

/** Some windows count one model only, and are named after it: `Fable`. */
const concerns = (w: UsageWindow, model: string) => /^(session|weekly)$/i.test(w.label) || model.toLowerCase().includes(w.label.toLowerCase());

const windowsOf = (account: AccountConfig, model: string, usage: Usage) => (usage.get(account.instance) ?? []).filter((w) => concerns(w, model));

/** True when the board may use nothing of the account. */
export const isOff = (account: AccountConfig) => account.weeklyReserve >= 100;

/** Why nothing new may start on this account, or null when it has room. A new card needs more room than a review: what is left of the week has to finish it. */
export function noRoom(account: AccountConfig, model: string, usage: Usage, now: number, what: "card" | "review"): string | null {
  if (isOff(account)) return "it is off";
  if (what === "card" && account.weeklyMax === 0) return "it only reviews";
  const windows = windowsOf(account, model, usage);
  if (!windows.length) return "T3 reports no usage for it";
  for (const w of windows) {
    const top = w.kind !== "weekly" ? account.sessionMax : Math.min(100 - account.weeklyReserve, what === "card" ? (account.weeklyMax ?? 100) : 100);
    if (used(w, now) >= top) return `${w.label.toLowerCase()} limit ${used(w, now)}% used, new ${what}s stop at ${top}%`;
  }
  return null;
}

const spent = (account: AccountConfig, w: UsageWindow, now: number) => used(w, now) >= (w.kind === "weekly" ? 100 - account.weeklyReserve : 100);

/** True while nothing may run on the account: a limit is used up, or its week is down to the reserve. */
export const exhausted = (account: AccountConfig, model: string, usage: Usage, now: number) => isOff(account) || windowsOf(account, model, usage).some((w) => spent(account, w, now));

/** The same for the week alone, which can last for days. */
export const weekOver = (account: AccountConfig, model: string, usage: Usage, now: number) => isOff(account) || windowsOf(account, model, usage).some((w) => w.kind === "weekly" && spent(account, w, now));

/** True when the provider itself stops the account, whatever the reserve. */
export const atLimit = (account: AccountConfig, model: string, usage: Usage, now: number) => windowsOf(account, model, usage).some((w) => used(w, now) >= 100);

/** Accounts in the order to use them: what is left of a week that ends soon would be lost first. */
export function byWeekEnd(names: string[], config: Config, usage: Usage, now: number): string[] {
  const end = (name: string) => {
    const weekly = (usage.get(config.accounts[name]!.instance) ?? []).filter((w) => w.kind === "weekly" && w.resetsAt && Date.parse(w.resetsAt) > now);
    return Math.min(...weekly.map((w) => Date.parse(w.resetsAt!)), Infinity);
  };
  return names.map((name) => ({ name, end: end(name) })).sort((a, b) => (a.end === b.end ? 0 : a.end - b.end)).map((x) => x.name);
}
