import { graphql } from "./board.ts";
import { exec } from "./exec.ts";
import { COLUMNS, type Config } from "./types.ts";

const ABOUT: Record<(typeof COLUMNS)[number], [color: string, description: string]> = {
  Ideas: ["GRAY", "Not started: move to Ready to let an agent take it"],
  Ready: ["BLUE", "An agent takes it as soon as an account has room, from the top"],
  Working: ["YELLOW", "An agent works on it, or reviews it"],
  Limited: ["ORANGE", "Waits for a usage limit to reset, then goes on alone"],
  "Needs you": ["RED", "Its last comment, or its T3 thread, says what for; then move it back to Ready"],
  "To merge": ["PURPLE", "Reviewed: merge it"],
  Done: ["GREEN", "Merged, or not wanted any more"],
};

/** Gives the project its columns. Refuses once it holds cards: replacing the columns empties them. */
export async function setup(board: Config["board"]): Promise<string> {
  const project = JSON.parse(await exec("gh", ["project", "view", String(board.project), "--owner", board.owner, "--format", "json"])) as { url: string; items: { totalCount: number } };
  const fields = JSON.parse(await exec("gh", ["project", "field-list", String(board.project), "--owner", board.owner, "--format", "json"])) as { fields: { id: string; name: string; options?: { name: string }[] }[] };
  const status = fields.fields.find((f) => f.name === "Status");
  if (!status) throw new Error("the project has no Status field");
  if (COLUMNS.every((c) => status.options?.some((o) => o.name === c))) return `${project.url} already has its columns`;
  if (project.items.totalCount) throw new Error(`the project has ${project.items.totalCount} cards, which would lose their column`);
  await graphql(
    `mutation($field: ID!, $options: [ProjectV2SingleSelectFieldOptionInput!]) { updateProjectV2Field(input: { fieldId: $field, singleSelectOptions: $options }) { projectV2Field { ... on ProjectV2SingleSelectField { id } } } }`,
    { field: status.id, options: COLUMNS.map((name) => ({ name, color: ABOUT[name][0], description: ABOUT[name][1] })) },
  );
  return `${project.url} has its columns`;
}
