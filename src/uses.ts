import { isOff } from "./accounts.ts";
import type { AccountConfig, Card, Config } from "./types.ts";

export const USES = ["cards", "spare", "reviews", "off"] as const;
export type Use = (typeof USES)[number];
interface Line {
  use: Use;
  /** The last percentage of the week, which the board never uses. Without it, `weeklyReserve` says. */
  keep: number | null;
}

/** No card starts in the last part of what an account may use of its week: what is left finishes those under way. */
const FINISH = 10;
/** GitHub shows a block without its last fence too: it goes on to the end. */
const BLOCK = /```accounts[ \t]*\r?\n([\s\S]*?)(?:```|$)/;
const HOW = "a line reads `name: cards, keep 10%`, with `cards`, `spare`, `reviews` or `off`";

/** The issue that says how the accounts are used, for every computer. A card that quotes such a block is still a card. */
export function usesOf(cards: Card[]): Card | null {
  return cards.filter((c) => c.open && BLOCK.test(c.body) && !/```card\r?\n/.test(c.body)).sort((a, b) => a.number - b.number)[0] ?? null;
}

const nameOf = (line: string) => line.split(":")[0]!.trim();

/** Its lines, and what is wrong with those that cannot be read. */
export function parseUses(body: string): { lines: Map<string, Line>; problems: string[] } {
  const lines = new Map<string, Line>();
  const problems: string[] = [];
  for (const text of (BLOCK.exec(body)?.[1] ?? "").split(/\r?\n/)) {
    if (!text.trim()) continue;
    const [, use, keep] = /^[^:]+:\s*(cards|spare|reviews|off)\s*(?:,?\s*keep\s+(\d{1,3})\s*%?\s*)?$/i.exec(text) ?? [];
    if (!use || Number(keep ?? 0) > 100) problems.push(`\`${text.trim()}\` cannot be read: ${HOW}`);
    else if (lines.has(nameOf(text))) problems.push(`\`${text.trim()}\` is a second line for the same account`);
    else lines.set(nameOf(text), { use: use.toLowerCase() as Use, keep: keep === undefined ? null : Number(keep) });
  }
  return { lines, problems };
}

/** The configuration of this computer, with what the board says of each account. What a line does not say stays. */
export function withUses(config: Config, body: string | null): { config: Config; problems: string[] } {
  if (body === null) return { config, problems: [] };
  const { lines, problems } = parseUses(body);
  const accounts = Object.fromEntries(Object.entries(config.accounts).map(([name, a]) => [name, lines.has(name) ? used(a, lines.get(name)!) : a]));
  for (const name of lines.keys()) if (!Object.hasOwn(config.accounts, name)) problems.push(`\`config.json\` has no account \`${name}\`, only ${Object.keys(config.accounts).map((n) => `\`${n}\``).join(", ")}`);
  return { config: { ...config, accounts }, problems };
}

function used(account: AccountConfig, { use, keep }: Line): AccountConfig {
  if (use === "off") return { ...account, weeklyReserve: 100 };
  const weeklyReserve = keep ?? account.weeklyReserve;
  const weeklyMax = use === "reviews" ? 0 : Math.max(0, 100 - weeklyReserve - FINISH);
  return { ...account, weeklyReserve, weeklyMax, reviewer: use === "spare" };
}

/** How an account is used, in the words of the block. */
export function useOf(a: AccountConfig): string {
  if (isOff(a)) return "off";
  const use: Use = a.weeklyMax === 0 ? "reviews" : a.reviewer ? "spare" : "cards";
  return `${use}, keep ${a.weeklyReserve}%`;
}

/** The body of that issue with one line changed. Without a body, a new one with that line alone. */
export function changeUse(config: Config, body: string | null, name: string, use: string, keep: string | undefined): string {
  if (!Object.hasOwn(config.accounts, name)) throw new Error(`no account is called ${name}: there are ${Object.keys(config.accounts).join(", ")}`);
  const percent = keep === undefined ? null : /^(\d{1,3})%?$/.exec(keep)?.[1];
  if (!(USES as readonly string[]).includes(use) || percent === undefined || Number(percent) > 100) throw new Error(`usage: agent-board use <account> ${USES.join("|")} [<percentage of the week to keep>]`);
  if (body === null) {
    body = `How the board uses each account, on every computer. Change a line here, or run \`agent-board use\`; it counts within a minute. An account without a line follows \`config.json\`.\n\n- \`cards\`: works on cards and reviews.\n- \`spare\`: the same, but takes a card only when no other account has room.\n- \`reviews\`: only reviews.\n- \`off\`: nothing. Its agents stop, and go on once it is used again.\n- \`keep 10%\`: the board never uses the last 10% of its week.\n\n\`\`\`accounts\n\`\`\`\n`;
  }
  const kept = parseUses(body).lines.get(name)?.keep ?? Math.round(config.accounts[name]!.weeklyReserve);
  const line = `${name}: ${use}, keep ${percent ?? kept}%`;
  return body.replace(BLOCK, (_block, inside: string) => {
    const lines = inside.split(/\r?\n/).filter((l) => l.trim());
    const at = lines.findIndex((l) => nameOf(l) === name);
    const others = lines.filter((l) => nameOf(l) !== name);
    others.splice(at < 0 ? others.length : at, 0, line);
    return `\`\`\`accounts\n${others.join("\n")}\n\`\`\``;
  });
}
