import { exec } from "./exec.ts";

export interface Git {
  /** The branch new work starts from: the remote's default, or the current one without a remote. */
  defaultBase(repo: string): Promise<string>;
  /** `name`, or `name-2`, `name-3`… when that branch exists, here or on the remote. */
  freeBranch(repo: string, name: string): Promise<string>;
  /** Throws unless `repo` is the root of a Git repository that has `base`. */
  check(repo: string, base: string): Promise<void>;
  /** The commit at which the worktree's branch left `base`, or null when it is no worktree of `repo`. */
  start(repo: string, worktree: string, base: string): Promise<string | null>;
  /** `owner/name` of the remote on GitHub, or null without one and for a fork, whose work goes elsewhere. */
  home(repo: string): Promise<string | null>;
  /** Merges the open pull requests of Dependabot whose checks all passed, and says what became of each. */
  update(name: string): Promise<string[]>;
  /** How far the last commit of a branch is from the remote's default branch, for work that started at `baseCommit`. */
  way(repo: string, branch: string, commit: string, baseCommit: string): Promise<Way>;
  /**
   * The commit of the default branch that brought this one there, whoever merged it, or null. Outside GitHub, the
   * default branch is `base`, where the work started.
   */
  landed(repo: string, branch: string, commit: string, base: string): Promise<string | null>;
  /** Our pull request from a branch, in this repository or a fork of it: the open one, or the last one closed without a merge, or null. */
  pull(repo: string, branch: string): Promise<OurPull | null>;
  /** The checks of a commit of the remote's default branch. */
  checks(repo: string, commit: string): Promise<Checks>;
  /** Merges a pull request as one commit, unless its branch holds another commit than this one. */
  merge(repo: string, pull: number, commit: string): Promise<void>;
  /**
   * What a branch brings since `passed` was merged as `merged`. Nothing: the commit of the default branch
   * whose checks count now. Something: where that new work started, and whether the merged commits are still under it.
   */
  since(repo: string, merged: string, passed: string, tip: string): Promise<{ nothing: string } | { base: string; stale: boolean }>;
  /** `owner/name` of a public repository whose default branch takes any push, or null. */
  unprotected(repo: string): Promise<string | null>;
  /** Deletes a branch of the remote, if it is there and still at `commit`. */
  deleteRemote(repo: string, branch: string, commit: string): Promise<void>;
  /** True when both commits bring the same changes to the default branch, as before and after a rebase. */
  sameWork(repo: string, a: string, b: string, main?: string): Promise<boolean>;
  /** The last commit of a local branch, pushed or not. */
  tip(repo: string, branch: string): Promise<string>;
  /** What keeps the work in a worktree from being handed over, or null. */
  unfinished(worktree: string, baseCommit: string): Promise<string | null>;
}

export type Way =
  | { at: "landed"; merged: string }
  /**
   * `foreign`: it holds commits from before the work that the default branch lacks. `behind`: it needs a rebase.
   * `pull` is the open pull request that brings this very commit to the default branch.
   */
  | { at: "foreign" | "behind" | "ready"; checks: Checks; pull: number | null };
/** `asks`: what its maintainers wrote there, oldest first. */
export type OurPull = { url: string; head: string; base: string; closedAt: string | null; conflicts: boolean; asks: { url: string; at: string }[] };
/** `none`: the repository has workflows, and none ran on the commit yet. */
export type Checks = "passed" | "running" | "none" | { failed: string[] };

const isIn = (repo: string, commit: string, other: string) => exec("git", ["-C", repo, "merge-base", "--is-ancestor", commit, other]).then(() => true, () => false);
/** GitHub's own answer first: a clone does not notice that the default branch was renamed. */
async function defaultBranch(repo: string): Promise<string> {
  const name = await nameOf(repo);
  return name ? `origin/${(await about(name)).default_branch}` : git(repo, "symbolic-ref", "--short", "refs/remotes/origin/HEAD");
}
const short = (branch: string) => branch.replace(/^origin\//, "");
const pullsFrom = async (name: string, branch: string) => JSON.parse(await exec("gh", ["api", `repos/${name}/pulls?state=all&per_page=100&head=${name.split("/")[0]}:${encodeURIComponent(branch)}`])) as Pull[];
/** From any fork: a person's work for somebody else comes from one. */
const mergedFrom = async (name: string, branch: string) => {
  const pulls = JSON.parse(await exec("gh", ["pr", "list", "-R", name, "--head", branch, "--state", "merged", "--limit", "100", "--json", "number,mergeCommit,headRefOid"])) as { number: number; mergeCommit: { oid: string } | null; headRefOid: string }[];
  return pulls.map((p) => ({ number: p.number, merged: p.mergeCommit?.oid, head: p.headRefOid }));
};
const runsOf = async (name: string, commit: string) => (JSON.parse(await exec("gh", ["api", `repos/${name}/actions/runs?per_page=100&head_sha=${commit}`])) as { workflow_runs: Run[] }).workflow_runs;
/** `landed` is the default branch, for a commit that is there. */
async function checks(repo: string, commit: string, landed: string | null): Promise<Checks> {
  const runs = await runsOf((await nameOf(repo))!, commit);
  const expected = (await git(repo, "ls-tree", "--name-only", commit, ".github/workflows/")) !== "";
  return checksOf(runs, expected, landed);
}

/** The GitHub repositories seen so far. */
const known = new Map<string, { fork: boolean; private: boolean; default_branch: string }>();
async function about(name: string) {
  if (!known.has(name)) known.set(name, JSON.parse(await exec("gh", ["api", `repos/${name}`])));
  return known.get(name)!;
}
const nameOf = async (repo: string) => slugOf(await git(repo, "remote", "get-url", "origin").catch(() => ""));

const git = async (dir: string, ...args: string[]) => (await exec("git", ["-C", dir, ...args])).trim();

export const realGit: Git = {
  async defaultBase(repo) {
    const remote = await git(repo, "symbolic-ref", "--short", "refs/remotes/origin/HEAD").catch(() => "");
    return remote || (await git(repo, "symbolic-ref", "--short", "HEAD"));
  },
  async freeBranch(repo, name) {
    // Another computer may have pushed one. Without a network, what was fetched last decides.
    await git(repo, "fetch", "--quiet", "origin").catch(() => {});
    for (let n = 1; ; n++) {
      const branch = n === 1 ? name : `${name}-${n}`;
      if (!(await git(repo, "for-each-ref", "--ignore-case", `refs/heads/${branch}`, `refs/remotes/origin/${branch}`))) return branch;
    }
  },
  async check(repo, base) {
    const inside = await git(repo, "rev-parse", "--show-prefix").catch(() => {
      throw new Error(`\`${repo}\` is not a Git repository on this machine`);
    });
    if (inside) throw new Error(`\`${repo}\` is a folder of a Git repository: \`repo\` is the repository itself`);
    await git(repo, "rev-parse", "--verify", "--quiet", `${base}^{commit}`).catch(() => {
      throw new Error(`\`${repo}\` has no \`${base}\` to start from`);
    });
  },
  async start(repo, worktree, base) {
    const store = (dir: string) => git(dir, "rev-parse", "--path-format=absolute", "--git-common-dir");
    if ((await store(worktree).catch(() => "")) !== (await store(repo))) return null;
    const left = await git(worktree, "merge-base", "HEAD", base);
    // T3 may start from the remote's branch, which is often ahead of the local one.
    const remote = await git(worktree, "merge-base", "HEAD", `origin/${base}`).catch(() => left);
    return git(worktree, "merge-base", "--is-ancestor", left, remote).then(() => remote, () => left);
  },
  async home(repo) {
    const name = await nameOf(repo);
    return !name || (await about(name)).fork ? null : name;
  },
  async update(name) {
    const main = (await about(name)).default_branch;
    const pulls = JSON.parse(await exec("gh", ["api", `repos/${name}/pulls?state=open&per_page=100&base=${encodeURIComponent(main)}`])) as (Pull & { title: string; user: { login: string } | null })[];
    const lines: string[] = [];
    for (const p of pulls.filter((p) => p.user?.login === "dependabot[bot]")) {
      const subject = `${p.title.trim()} (#${p.number})`;
      try {
        // Without a workflow that passed, nothing says that an update works, so a person merges it.
        const runs = await runsOf(name, p.head.sha);
        if (checksOf(runs, true, null) !== "passed" || !runs.some((r) => r.conclusion === "success")) continue;
        const commits = JSON.parse(await exec("gh", ["api", `repos/${name}/pulls/${p.number}/commits?per_page=100`])) as Commit[];
        if (!commits.every(isDependabot)) {
          lines.push(`${name}: ${subject} holds a commit of somebody else: not merged`);
          continue;
        }
        const body = once((await Promise.all(commits.map((c) => trailersOf(c.commit.message)))).join("\n"));
        await exec("gh", ["pr", "merge", String(p.number), "-R", name, "--squash", "--match-head-commit", p.head.sha, "--subject", subject, "--body", body]);
        lines.push(`${name}: merged ${subject}`);
      } catch (error) {
        lines.push(`${name}: ${subject} is not merged: ${(error as Error).message}`);
      }
    }
    return lines;
  },
  async way(repo, branch, commit, baseCommit) {
    await git(repo, "fetch", "--quiet", "origin");
    const main = await defaultBranch(repo);
    const name = (await nameOf(repo))!;
    const pulls = await pullsFrom(name, branch);
    const { merged, open } = pullsOf(pulls, commit, short(main));
    // Asked before the commit itself: after a merge commit, the workflows run on that one. A pull request
    // stacked on another one can be merged into the default branch and still name the other as its base.
    if (merged && (await isIn(repo, merged.commit, main))) return { at: "landed", merged: merged.commit };
    if (merged?.base === short(main)) throw new Error(`${merged.commit} is merged, and not fetched yet`);
    if (await isIn(repo, commit, main)) return { at: "landed", merged: commit };
    const at = !(await isIn(repo, baseCommit, main)) ? "foreign" : (await isIn(repo, main, commit)) ? "ready" : "behind";
    return { at, checks: await checks(repo, commit, null), pull: open };
  },
  async landed(repo, branch, commit, base) {
    if ((await git(repo, "remote")).split("\n").includes("origin")) await git(repo, "fetch", "--quiet", "origin");
    const name = await nameOf(repo);
    if (!name) return (await isIn(repo, commit, base)) || (await isIn(repo, commit, `origin/${base}`)) ? commit : null;
    const main = await defaultBranch(repo);
    if (await isIn(repo, commit, main)) return commit;
    for (const pull of await mergedFrom(name, branch)) {
      if (!pull.merged || !(await isIn(repo, pull.merged, main))) continue;
      // Whoever merged it may have updated the branch on GitHub first, by a merge or a rebase.
      if (pull.head !== commit) await git(repo, "fetch", "--quiet", "origin", `refs/pull/${pull.number}/head`);
      if ((await isIn(repo, commit, pull.head)) || (await realGit.sameWork(repo, commit, pull.head, `${pull.merged}^`))) return pull.merged;
    }
    return null;
  },
  async pull(repo, branch) {
    const name = await nameOf(repo);
    if (!name) return null;
    const [owner, project] = name.split("/");
    const answer = JSON.parse(await exec("gh", ["api", "graphql", "-f", `query=${OUR_PULLS}`, "-f", `owner=${owner}`, "-f", `name=${project}`, "-f", `branch=${branch}`])) as { data: { repository: { lately: { nodes: { mergedBy: { login: string } | null }[] }; pullRequests: { nodes: PullNode[] } } } };
    const { lately, pullRequests } = answer.data.repository;
    return ourPullOf(pullRequests.nodes, lately.nodes.flatMap((p) => p.mergedBy?.login ?? []));
  },
  async checks(repo, commit) {
    await git(repo, "fetch", "--quiet", "origin");
    return checks(repo, commit, short(await defaultBranch(repo)));
  },
  async merge(repo, pull, commit) {
    const at = [String(pull), "-R", (await nameOf(repo))!];
    const { title } = JSON.parse(await exec("gh", ["pr", "view", ...at, "--json", "title"])) as { title: string };
    const body = await trailers(repo, `${await defaultBranch(repo)}..${commit}`);
    await exec("gh", ["pr", "ready", ...at]);
    await exec("gh", ["pr", "merge", ...at, "--squash", "--match-head-commit", commit, "--subject", `${title.trim()} (#${pull})`, "--body", body]);
  },
  async since(repo, merged, passed, tip) {
    await git(repo, "fetch", "--quiet", "origin");
    const main = await defaultBranch(repo);
    if (await isIn(repo, tip, main)) return { nothing: (await isIn(repo, merged, tip)) ? tip : merged };
    return tip === passed ? { nothing: merged } : { base: await git(repo, "merge-base", tip, main), stale: await isIn(repo, passed, tip) };
  },
  async unprotected(repo) {
    const name = await nameOf(repo);
    if (!name || (await about(name)).private) return null;
    const branch = JSON.parse(await exec("gh", ["api", `repos/${name}/branches/${encodeURIComponent((await about(name)).default_branch)}`])) as { protected: boolean };
    return branch.protected ? null : name;
  },
  async deleteRemote(repo, branch, commit) {
    if (await git(repo, "ls-remote", "origin", `refs/heads/${branch}`)) await git(repo, "push", "--quiet", `--force-with-lease=refs/heads/${branch}:${commit}`, "origin", `:refs/heads/${branch}`);
  },
  async sameWork(repo, a, b, main) {
    if (a === b) return true;
    main ??= await defaultBranch(repo);
    const changes = async (commit: string) => exec("git", ["-C", repo, "patch-id", "--verbatim"], { input: await exec("git", ["-C", repo, "diff", "--binary", "--full-index", `${main}...${commit}`]) });
    const [one, other] = await Promise.all([changes(a), changes(b)]);
    return one !== "" && one.split(" ")[0] === other.split(" ")[0];
  },
  tip: (repo, branch) => git(repo, "rev-parse", `${branch}^{commit}`),
  async unfinished(worktree, baseCommit) {
    const left = await git(worktree, "status", "--porcelain");
    if (left) return `Your worktree has changes that are not committed:\n\n${left.split("\n").slice(0, 20).join("\n")}`;
    if ((await git(worktree, "rev-list", "--count", `${baseCommit}..HEAD`)) === "0") return `Your branch has no commit of its own.`;
    return null;
  },
};

/** `owner/name` from the address of a GitHub remote. */
export const slugOf = (url: string) => /github\.com(?::\d+)?[:/]+([^/]+\/[^/]+?)(?:\.git)?\/?$/.exec(url)?.[1] ?? null;

/** The trailers of these commits, such as `Co-Authored-By`, each once. */
export async function trailers(repo: string, range: string): Promise<string> {
  return once(await git(repo, "log", "--reverse", "--format=%(trailers:only,unfold)", range));
}

function once(text: string): string {
  const lines = text.split("\n").filter(Boolean);
  return lines.filter((line, i) => lines.findIndex((other) => other.toLowerCase() === line.toLowerCase()) === i).join("\n");
}

/** Dependabot puts a `---` line in its messages, which ends one for Git unless told otherwise. */
export const trailersOf = (message: string) => exec("git", ["interpret-trailers", "--parse", "--no-divider"], { input: message });

export interface Commit {
  author: { login: string } | null;
  commit: { message: string; verification: { verified: boolean } | null };
}
/** Anybody who may write to the repository can push to Dependabot's branch, under any name but not with its signature. */
export const isDependabot = (c: Commit) => c.author?.login === "dependabot[bot]" && c.commit.verification?.verified === true;

export interface Pull {
  number: number;
  state: string;
  merged_at: string | null;
  merge_commit_sha: string | null;
  head: { sha: string };
  base: { ref: string };
}

/** What the pull requests of a branch say of one commit: what it was merged as, or the open one that brings it to `main`. */
export function pullsOf(pulls: Pull[], commit: string, main: string): { merged: { commit: string; base: string } | null; open: number | null } {
  const its = pulls.filter((p) => p.head.sha === commit);
  const merged = its.find((p) => p.merged_at && p.merge_commit_sha);
  return { merged: merged ? { commit: merged.merge_commit_sha!, base: merged.base.ref } : null, open: its.find((p) => p.state === "open" && p.base.ref === main)?.number ?? null };
}

/** Those who merged there lately, too: GitHub calls a member who hides it a contributor. */
const OUR_PULLS = `query($owner: String!, $name: String!, $branch: String!) { repository(owner: $owner, name: $name) {
  lately: pullRequests(states: MERGED, last: 100) { nodes { mergedBy { login } } }
  pullRequests(headRefName: $branch, states: [OPEN, CLOSED], last: 20) { nodes {
    url viewerDidAuthor closedAt mergeable headRefOid baseRefName
    comments(last: 50) { nodes { url createdAt viewerDidAuthor authorAssociation author { __typename login } } }
    reviews(last: 50) { nodes { url submittedAt state body viewerDidAuthor authorAssociation authorCanPushToRepository author { __typename login } comments { totalCount } } }
  } }
} }`;
interface Said {
  url: string;
  viewerDidAuthor: boolean;
  authorAssociation: string;
  author: { __typename: string; login: string } | null;
}
export interface PullNode {
  url: string;
  viewerDidAuthor: boolean;
  closedAt: string | null;
  /** UNKNOWN while GitHub works it out. */
  mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  headRefOid: string;
  baseRefName: string;
  comments: { nodes: (Said & { createdAt: string })[] };
  reviews: { nodes: (Said & { submittedAt: string | null; state: string; body: string; authorCanPushToRepository: boolean; comments: { totalCount: number } })[] };
}

/** Only who may write to the repository is heard: an agent acts on it, and anybody can comment. */
export function ourPullOf(pulls: PullNode[], merging: string[]): OurPull | null {
  // Another fork can have a branch of the same name.
  const ours = pulls.filter((p) => p.viewerDidAuthor);
  const pull = ours.findLast((p) => !p.closedAt) ?? ours.at(-1);
  if (!pull) return null;
  const reviews = pull.reviews.nodes;
  const writers = new Set([...merging, ...reviews.flatMap((r) => (r.authorCanPushToRepository && r.author ? r.author.login : []))]);
  const counts = (s: Said) => !s.viewerDidAuthor && s.author?.__typename === "User" && (["OWNER", "MEMBER", "COLLABORATOR"].includes(s.authorAssociation) || writers.has(s.author.login));
  // An approval alone asks for nothing.
  const asking = reviews.filter((r) => counts(r) && r.submittedAt && (r.state === "CHANGES_REQUESTED" || (["COMMENTED", "APPROVED"].includes(r.state) && (r.comments.totalCount > 0 || r.body.trim() !== ""))));
  const asks = [...pull.comments.nodes.filter(counts).map((c) => ({ url: c.url, at: c.createdAt })), ...asking.map((r) => ({ url: r.url, at: r.submittedAt! }))];
  return { url: pull.url, head: pull.headRefOid, base: pull.baseRefName, closedAt: pull.closedAt, conflicts: pull.mergeable === "CONFLICTING", asks: asks.sort((a, b) => Date.parse(a.at) - Date.parse(b.at)) };
}

/** A run of a workflow, whose conclusion leaves out the jobs that may fail. */
export interface Run {
  name: string;
  event: string;
  head_branch: string | null;
  run_number: number;
  status: string;
  conclusion: string | null;
}

/** `landed` is the default branch once the commit is there: what the push to it started must have run. */
export function checksOf(runs: Run[], expected: boolean, landed: string | null): Checks {
  const last = runs.filter((r) => !runs.some((o) => o.name === r.name && o.event === r.event && o.head_branch === r.head_branch && o.run_number > r.run_number));
  const failed = last.filter((r) => r.status === "completed" && !["success", "skipped", "neutral"].includes(r.conclusion ?? "")).map((r) => r.name);
  if (failed.length) return { failed: [...new Set(failed)] };
  if (last.some((r) => r.status !== "completed")) return "running";
  return expected && !last.some((r) => !landed || (r.event === "push" && r.head_branch === landed)) ? "none" : "passed";
}
