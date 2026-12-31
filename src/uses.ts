import { isOff } from "./accounts.ts";
import type { AccountConfig, Card, Config } from "./types.ts";

export const USES = ["cards", "spare", "reviews", "off"] as const;
export type Use = (typeof USES)[number];
/** What a line says of an account. What it leaves out, `config.json` says. */
interface Line {
  use: Use;
  /** Cards at once on each computer that has this account: `slots`. */
  slots?: number;
  /** The percentage of the week where new cards stop: `weeklyMax`. */
  until?: number;
  /** The last percentage of the week, which the board never uses: `weeklyReserve`. */
  keep?: number;
}

/** GitHub shows a block without its last fence too: it goes on to the end. */
const BLOCK = /```accounts[ \t]*\r?\n([\s\S]*?)(?:```|$)/;
const HOW = "a line reads `name: cards, 2 at once, start until 90%, keep 10%`, with `cards`, `spare`, `reviews` or `off`, and only the parts you need";

/** The issue that says how the accounts are used, for every computer. A card that quotes such a block is still a card. */
export function usesOf(cards: Card[]): Card | null {
  return cards.filter((c) => c.open && BLOCK.test(c.body) && !/```card\r?\n/.test(c.body)).sort((a, b) => a.number - b.number)[0] ?? null;
}

const nameOf = (line: string) => line.split(":")[0]!.trim();

/** The parts of a line, in any order. Null when one cannot be read or comes twice. */
function partsOf(text: string): Partial<Line> | null {
  const line: Partial<Line> = {};
  for (const part of text.trim().split(/\s*,\s*|\s+(?=keep\s|start\s|\d+\s+at\s)/i)) {
    const [, use, slots, until, keep] = /^(?:(cards|spare|reviews|off)|(\d{1,2})\s+at\s+once|start\s+until\s+(\d{1,3})\s*%?|keep\s+(\d{1,3})\s*%?)$/i.exec(part) ?? [];
    const said: Partial<Line> = use ? { use: use.toLowerCase() as Use } : slots ? { slots: Number(slots) } : until ? { until: Number(until) } : keep ? { keep: Number(keep) } : {};
    const [key] = Object.keys(said) as (keyof Line)[];
    if (!key || key in line || Number(until ?? keep ?? 0) > 100) return null;
    Object.assign(line, said);
  }
  return line;
}

const textOf = ({ use, slots, until, keep }: Line) =>
  [use, slots !== undefined && `${slots} at once`, until !== undefined && `start until ${until}%`, keep !== undefined && `keep ${keep}%`].filter(Boolean).join(", ");

/** Its lines, and what is wrong with those that cannot be read. */
export function parseUses(body: string): { lines: Map<string, Line>; problems: string[] } {
  const lines = new Map<string, Line>();
  const problems: string[] = [];
  for (const text of (BLOCK.exec(body)?.[1] ?? "").split(/\r?\n/)) {
    if (!text.trim()) continue;
    const line = partsOf(text.slice(text.indexOf(":") + 1));
    if (!line?.use || !text.includes(":")) problems.push(`\`${text.trim()}\` cannot be read: ${HOW}`);
    else if (lines.has(nameOf(text))) problems.push(`\`${text.trim()}\` is a second line for the same account`);
    else lines.set(nameOf(text), line as Line);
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

function used(account: AccountConfig, line: Line): AccountConfig {
  // A computer without slots for an account is not signed in to it, or leaves it to another one.
  const slots = account.slots ? (line.slots ?? account.slots) : 0;
  if (line.use === "off") return { ...account, slots, weeklyReserve: 100 };
  const weeklyReserve = line.keep ?? account.weeklyReserve;
  // An account that only reviewed so far has no such percentage.
  const weeklyMax = line.use === "reviews" ? 0 : Math.min(line.until ?? (account.weeklyMax || 100), 100 - weeklyReserve);
  return { ...account, slots, weeklyReserve, weeklyMax, reviewer: line.use === "spare" };
}

const roleOf = (a: AccountConfig): Use => (isOff(a) ? "off" : a.weeklyMax === 0 ? "reviews" : a.reviewer ? "spare" : "cards");

/** How an account is used on this computer, in the words of the block. */
export function useOf(a: AccountConfig): string {
  const use = roleOf(a);
  if (use === "off") return use;
  return textOf({ use, slots: a.slots, ...(use === "reviews" ? {} : { until: a.weeklyMax ?? 100 - a.weeklyReserve }), keep: a.weeklyReserve });
}

/** The body of that issue with the given parts of one line changed. Without a body, a new one with that line alone. */
export function changeUse(config: Config, body: string | null, name: string, change: string): string {
  if (!Object.hasOwn(config.accounts, name)) throw new Error(`no account is called ${name}: there are ${Object.keys(config.accounts).join(", ")}`);
  const said = partsOf(change);
  if (!said) throw new Error(`usage: agent-board use <account> "<parts>": ${HOW}`);
  if (body === null) {
    body = `How the board uses each account, on every computer. Change a line here, or run \`agent-board use\`; it counts within a minute. What a line leaves out follows \`config.json\`.\n\n- \`cards\`: works on cards and reviews.\n- \`spare\`: the same, but takes a card only when no other account has room.\n- \`reviews\`: only reviews.\n- \`off\`: nothing. Its agents stop, and go on once it is used again.\n- \`2 at once\`: how many agents work at the same time, on each computer.\n- \`start until 90%\`: no card starts once 90% of the week is used. Those under way go on.\n- \`keep 10%\`: the board never uses the last 10% of its week.\n\n\`\`\`accounts\n\`\`\`\n`;
  }
  const old = parseUses(body).lines.get(name);
  const unread = !old && !said.use && (BLOCK.exec(body)?.[1] ?? "").split(/\r?\n/).some((l) => l.trim() && nameOf(l) === name);
  if (unread) throw new Error(`the line of ${name} cannot be read: say its use too, such as \`cards\``);
  const line = `${name}: ${textOf({ use: roleOf(config.accounts[name]!), ...old, ...said })}`;
  return body.replace(BLOCK, (_block, inside: string) => {
    const lines = inside.split(/\r?\n/).filter((l) => l.trim());
    const at = lines.findIndex((l) => nameOf(l) === name);
    const others = lines.filter((l) => nameOf(l) !== name);
    others.splice(at < 0 ? others.length : at, 0, line);
    return `\`\`\`accounts\n${others.join("\n")}\n\`\`\``;
  });
}
