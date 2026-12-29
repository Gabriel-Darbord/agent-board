import os from "node:os";
import path from "node:path";
import type { CardSpec, Config } from "./types.ts";

const list = (value: string | undefined) => (value ?? "").split(",").map((s) => s.trim()).filter(Boolean);

const blockOf = (body: string) => /```card\r?\n([\s\S]*?)```/.exec(body)?.[1];

/** Reads the `card` block of an issue. Throws with what to correct. */
export function parseCard(body: string): CardSpec {
  const block = blockOf(body);
  if (block === undefined) throw new Error("the issue has no ```card block");
  const known = ["repo", "base", "accounts", "model", "depends", "touches", "machine", "review"];
  const fields: Record<string, string> = {};
  for (const line of block.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [, key, value] = /^\s*([a-z]+)\s*:\s*(.*?)\s*$/.exec(line) ?? [];
    if (!key || !known.includes(key)) throw new Error(`the card block has a line it does not know: \`${line.trim()}\``);
    if (value) fields[key] = value;
  }
  if (!fields.repo) throw new Error("the card block names no `repo`");
  const numbers = (key: string, what: string) =>
    list(fields[key]).map((d) => {
      const number = /^#?(\d+)$/.exec(d)?.[1];
      if (!number) throw new Error(`\`${key}\` takes ${what} numbers, not \`${d}\``);
      return Number(number);
    });
  return {
    repo: path.resolve(fields.repo.replace(/^~(?=\/|$)/, os.homedir())),
    base: fields.base ?? null,
    accounts: list(fields.accounts),
    model: fields.model ?? null,
    depends: numbers("depends", "issue"),
    review: numbers("review", "pull request"),
    touches: list(fields.touches).map((p) => p.replace(/^\.?\//, "").replace(/\/?\**$/, "").replace(/^\.$/, "")),
    machine: fields.machine ?? null,
  };
}

/** True when two cards write the same file or folder of a repository. */
export function overlap(a: Pick<CardSpec, "repo" | "touches">, b: Pick<CardSpec, "repo" | "touches">): boolean {
  const within = (x: string, y: string) => x === "" || x === y || y.startsWith(`${x}/`);
  return a.repo === b.repo && a.touches.some((x) => b.touches.some((y) => within(x, y) || within(y, x)));
}

/** The JSON of the last fenced block with this name, or null. */
export function readBlock(reply: string | null, name: string): Record<string, unknown> | null {
  const blocks = [...(reply ?? "").matchAll(new RegExp(`\`\`\`${name}\\r?\\n([\\s\\S]*?)\`\`\``, "g"))];
  try {
    const value: unknown = JSON.parse(blocks.at(-1)?.[1] ?? "");
    return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The computer a card names, also when the rest of the card cannot be read. */
export const machineOf = (body: string) => /^[ \t]*machine[ \t]*:[ \t]*(\S.*?)[ \t]*\r?$/m.exec(blockOf(body) ?? "")?.[1] ?? null;

/** True when the dispatcher of another computer takes this card. A name that no configuration knows is refused here. */
export function isElsewhere(body: string, config: Config): boolean {
  const name = machineOf(body);
  return config.machine ? name !== config.machine : name !== null && config.machines?.[name] !== undefined;
}

/** The name of a branch: what the title says, without the project before its colon, and whole words only. */
export function slug(title: string): string {
  const subject = /^[^\s:]+(?: [^\s:]+){0,2}: +(\S.*)$/s.exec(title.trim())?.[1] ?? title;
  const [first = "card", ...words] = subject.toLowerCase().normalize("NFKD").replace(/\p{M}/gu, "").match(/[a-z0-9]+/g) ?? [];
  let name = first.slice(0, 40);
  for (const word of words) {
    if (name.length + 1 + word.length > 40) break;
    name += `-${word}`;
  }
  return name;
}

/** The longest body, in words, of a card that a planner writes: people read the board. */
export const CARD_WORDS = 300;

/** Throws when the body, without its block, is longer than that. */
export function checkLength(body: string): void {
  const words = body.replace(/```card\r?\n[\s\S]*?```/, "").match(/\S+/g)?.length ?? 0;
  if (words > CARD_WORDS) throw new Error(`the card has ${words} words, and ${CARD_WORDS} are the most: keep the goal, the parts, the check that decides, and what an agent could not find by itself`);
}

/** Throws when no account of the configuration can take this card. */
export function checkSpec(spec: CardSpec, config: Config): void {
  const unknown = spec.accounts.find((a) => !config.accounts[a]);
  if (unknown) throw new Error(`no account is called \`${unknown}\``);
  if (spec.machine && spec.machine !== config.machine && !config.machines?.[spec.machine]) throw new Error(`no machine is called \`${spec.machine}\``);
  if (spec.model && !spec.accounts.length) throw new Error("a card that names its `model` also names its `accounts`");
}
