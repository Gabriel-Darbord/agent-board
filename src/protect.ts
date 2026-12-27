import { exec } from "./exec.ts";

/** The job that passes when every other one did: the only check a merge waits for. */
export const GATE = "All jobs passed";
const GITHUB_ACTIONS = 15368;

/** Changes reach the default branch through a pull request whose gate passed. Nobody bypasses it. */
export const RULESET = {
  name: "protect-default-branch",
  target: "branch",
  enforcement: "active",
  bypass_actors: [],
  conditions: { ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] } },
  rules: [
    { type: "deletion" },
    { type: "non_fast_forward" },
    {
      type: "pull_request",
      parameters: {
        allowed_merge_methods: ["merge", "squash", "rebase"],
        required_approving_review_count: 0,
        dismiss_stale_reviews_on_push: false,
        require_code_owner_review: false,
        require_last_push_approval: false,
        required_review_thread_resolution: false,
      },
    },
    {
      type: "required_status_checks",
      parameters: { do_not_enforce_on_create: true, strict_required_status_checks_policy: false, required_status_checks: [{ context: GATE, integration_id: GITHUB_ACTIONS }] },
    },
  ],
};

/** A squash merge's message is then the pull request's title and number, and the co-authors, which GitHub adds. */
export const MERGE_MESSAGE = { squash_merge_commit_title: "PR_TITLE", squash_merge_commit_message: "BLANK" };

/** Gives a repository the merge message and the ruleset, and leaves a ruleset of that name as it is. */
export async function protect(repository: string): Promise<string> {
  await exec("gh", ["api", "--method", "PATCH", `repos/${repository}`, "--input", "-"], { input: JSON.stringify(MERGE_MESSAGE) });
  const all = JSON.parse(await exec("gh", ["api", `repos/${repository}/rulesets`])) as { name: string; target: string; enforcement: string }[];
  const there = all.find((r) => r.name === RULESET.name && r.target === RULESET.target);
  if (there) return `${repository} already has ${RULESET.name}, ${there.enforcement}`;
  await exec("gh", ["api", "--method", "POST", `repos/${repository}/rulesets`, "--input", "-"], { input: JSON.stringify(RULESET) });
  return `${repository} has ${RULESET.name}: a pull request, and its "${GATE}" job`;
}
