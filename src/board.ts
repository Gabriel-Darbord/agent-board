import { exec } from "./exec.ts";
import { COLUMNS, type Card, type Column, type Config } from "./types.ts";

export interface Board {
  /** Every card, in the order of the board. */
  cards(): Promise<Card[]>;
  move(card: Card, column: Column): Promise<void>;
  comment(card: Card, text: string): Promise<void>;
  close(card: Card): Promise<void>;
  /** True when the card got this comment after `since`. */
  hasComment(card: Card, text: string, since: string): Promise<boolean>;
  /** For an issue that is not on the board. */
  stateOf(number: number): Promise<"open" | "closed" | "missing">;
}

/** GitHub refuses a longer comment. */
const LONGEST = 60_000;

interface Item {
  id: string;
  status: { name: string } | null;
  content: { number?: number; title?: string; body?: string; state?: string; url?: string; repository?: { nameWithOwner: string } } | null;
}
interface Page {
  repositoryOwner: {
    projectV2: {
      id: string;
      field: { id: string; options: { id: string; name: string }[] } | null;
      items: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: Item[] };
    } | null;
  } | null;
}

const CARDS = `query($owner: String!, $project: Int!, $after: String) {
  repositoryOwner(login: $owner) { ... on ProjectV2Owner { projectV2(number: $project) {
    id
    field(name: "Status") { ... on ProjectV2SingleSelectField { id options { id name } } }
    items(first: 100, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id
        status: fieldValueByName(name: "Status") { ... on ProjectV2ItemFieldSingleSelectValue { name } }
        content { ... on Issue { number title body state url repository { nameWithOwner } } }
      }
    }
  } } }
}`;

const MOVE = `mutation($project: ID!, $item: ID!, $field: ID!, $option: String!) {
  updateProjectV2ItemFieldValue(input: { projectId: $project, itemId: $item, fieldId: $field, value: { singleSelectOptionId: $option } }) { projectV2Item { id } }
}`;

export async function graphql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
  const answer = JSON.parse(await exec("gh", ["api", "graphql", "--input", "-"], { input: JSON.stringify({ query, variables }) })) as { data: T };
  return answer.data;
}

/** A GitHub Project whose cards are the issues of one repository. */
export class GitHubBoard implements Board {
  private readonly config: Config["board"];
  private project = "";
  private field = "";
  private readonly options = new Map<string, string>();
  private readonly items = new Map<number, string>();

  constructor(config: Config["board"]) {
    this.config = config;
  }

  async cards(): Promise<Card[]> {
    const cards: Card[] = [];
    let after: string | null = null;
    do {
      const page: Page = await graphql<Page>(CARDS, { owner: this.config.owner, project: this.config.project, after });
      const project = page.repositoryOwner?.projectV2;
      if (!project?.field) throw new Error(`no project ${this.config.project} with a Status field for ${this.config.owner}`);
      this.project = project.id;
      this.field = project.field.id;
      for (const option of project.field.options) this.options.set(option.name, option.id);
      for (const { id, status, content } of project.items.nodes) {
        if (!content?.number || content.repository?.nameWithOwner.toLowerCase() !== this.config.repository.toLowerCase()) continue;
        this.items.set(content.number, id);
        cards.push({
          number: content.number,
          title: content.title ?? "",
          body: content.body ?? "",
          url: content.url ?? "",
          open: content.state === "OPEN",
          column: COLUMNS.find((c) => c === status?.name) ?? null,
        });
      }
      after = project.items.pageInfo.hasNextPage ? project.items.pageInfo.endCursor : null;
    } while (after);
    return cards;
  }

  async move(card: Card, column: Column): Promise<void> {
    const option = this.options.get(column);
    if (!option) throw new Error(`the board has no column "${column}": run \`agent-board setup\``);
    await graphql(MOVE, { project: this.project, item: this.items.get(card.number), field: this.field, option });
  }

  async comment(card: Card, text: string): Promise<void> {
    await exec("gh", ["issue", "comment", card.url, "--body-file", "-"], { input: fit(text) });
  }

  async close(card: Card): Promise<void> {
    await exec("gh", ["issue", "close", card.url]);
  }

  async edit(card: Card, body: string): Promise<void> {
    await exec("gh", ["issue", "edit", card.url, "--body-file", "-"], { input: body });
  }

  async hasComment(card: Card, text: string, since: string): Promise<boolean> {
    const issue = JSON.parse(await exec("gh", ["issue", "view", card.url, "--json", "comments"])) as { comments: { body: string; createdAt: string }[] };
    const plain = (s: string) => s.replace(/\r/g, "").trim();
    // This clock and GitHub's may differ a little.
    return issue.comments.some((c) => Date.parse(c.createdAt) >= Date.parse(since) - 60_000 && plain(c.body) === plain(fit(text)));
  }

  /** Writes a new card at the end of a column, and gives the address of its issue. */
  async add(column: Column, title: string, body: string): Promise<string> {
    await this.cards();
    const url = (await exec("gh", ["issue", "create", "--repo", this.config.repository, "--title", title, "--body-file", "-"], { input: body })).trim();
    try {
      const { id } = JSON.parse(await exec("gh", ["project", "item-add", String(this.config.project), "--owner", this.config.owner, "--url", url, "--format", "json"])) as { id: string };
      const number = Number(url.split("/").at(-1));
      this.items.set(number, id);
      await this.move({ number, title, body, url, open: true, column: null }, column);
    } catch (error) {
      throw new Error(`${url} is written, but is not in ${column}: put it there with \`gh project\`, and do not write it again. ${(error as Error).message}`);
    }
    return url;
  }

  async stateOf(number: number): Promise<"open" | "closed" | "missing"> {
    try {
      const issue = JSON.parse(await exec("gh", ["issue", "view", String(number), "--repo", this.config.repository, "--json", "state"])) as { state: string };
      return issue.state === "OPEN" ? "open" : "closed";
    } catch (error) {
      if (/could not resolve to an issue/i.test((error as Error).message)) return "missing";
      throw error;
    }
  }
}

const fit = (text: string) => (text.length > LONGEST ? `${text.slice(0, LONGEST)}\n\n(cut here)` : text);
