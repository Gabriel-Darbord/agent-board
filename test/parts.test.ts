import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { byWeekEnd, noRoom } from "../src/accounts.ts";
import { checkSpec, isElsewhere, machineOf, overlap, parseCard, readBlock, slug } from "../src/card.ts";
import { exec } from "../src/exec.ts";
import { lock, readConfig } from "../src/files.ts";
import { GUARD, plist, prepareCopy, sameFolder } from "../src/launchd.ts";
import { crowded, overload } from "../src/machine.ts";
import { checksOf, isDependabot, ourPullOf, type PullNode, realGit, slugOf, pullsOf, trailers, trailersOf } from "../src/git.ts";
import { askedRun, asOf, pendingQuestion, readThread, readUsage, replyIn } from "../src/t3.ts";
import { changeUse, parseUses, useOf, usesOf, withUses } from "../src/uses.ts";
import { launched, runScript } from "../src/windows.ts";
import { at, fakes } from "./fakes.ts";

const card = (lines: string) => parseCard(`Text\n\`\`\`card\n${lines}\n\`\`\`\nMore`);
const temp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agent-board-")));

test("reads a card", () => {
  assert.deepEqual(card("repo: ~/x\naccounts: a, b\nmodel: m\ndepends: #3, 4\ntouches: ./src/, docs/**"), {
    repo: path.join(os.homedir(), "x"), base: null, accounts: ["a", "b"], model: "m", depends: [3, 4], review: [], touches: ["src", "docs"], machine: null,
  });
  assert.throws(() => parseCard("nothing"), /no ```card block/);
  assert.throws(() => card("accounts: a"), /no `repo`/);
  assert.throws(() => card("repo: /x\ndepends: later"), /issue numbers/);
});

test("holds new work by the load of five minutes and by the battery", () => {
  assert.equal(overload(18, 18, 30), null);
  assert.equal(overload(18, 18, null), null, "a computer without a battery");
  assert.match(overload(18.3, 18, 80)!, /19 tasks want its 18 cores/);
  assert.match(overload(1, 18, 8)!, /battery is at 8%/);
});

test("a card names the computer that takes it, even when the rest cannot be read", () => {
  const body = (lines: string) => `machine: nowhere\n\`\`\`card\n${lines}\n\`\`\`\nmachine: nowhere`;
  assert.equal(parseCard(body("repo: /x\nmachine: pc")).machine, "pc");
  assert.equal(parseCard(body("repo: /x\nmachine:")).machine, null);
  assert.equal(machineOf(body("nonsense\r\nmachine :  pc  \r")), "pc");
  assert.equal(machineOf(body("repo: /x\nmachine:\ntouches: src")), null);
  assert.equal(machineOf("machine: pc"), null);

  const { config } = fakes();
  const [here, there, nowhere] = ["repo: /x", "repo: /x\nmachine: pc", "repo: /x\nmachine: cp"].map(body) as [string, string, string];
  const main = { ...config, machines: { pc: {} } };
  const pc = { ...config, machine: "pc" };
  assert.deepEqual([here, there, nowhere].map((b) => isElsewhere(b, main)), [false, true, false]);
  assert.deepEqual([here, there, nowhere].map((b) => isElsewhere(b, pc)), [true, false, true]);
  assert.throws(() => checkSpec(parseCard(nowhere), main), /no machine is called `cp`/);
  checkSpec(parseCard(there), main);
  checkSpec(parseCard(there), pc);
});

test("Windows: T3's program is read from its script, and the task's own is a file", () => {
  const script = '@echo off\r\nif exist "C:\\T3 Code (Beta).exe" goto run\r\n:run\r\n"C:\\T3 Code (Beta).exe" "C:\\r\\bin.mjs" %*\r\nexit /b\r\n';
  assert.deepEqual(launched(script), ["C:\\T3 Code (Beta).exe", "C:\\r\\bin.mjs"]);
  assert.throws(() => launched("@node t3.mjs %*"), /not supported/);
  assert.match(runScript("C:\\100% node\\node.exe"), /^"C:\\100%% node\\node\.exe" "%~dp0app\\bin\\agent-board\.ts" run >> "%~dp0log" 2>&1\r$/m);
  assert.equal(crowded(0.9), null);
  assert.match(crowded(0.96)!, /96% busy/);
});

test("compares files by folder, not by the start of their name", () => {
  const touching = (t: string) => card(`repo: /x\ntouches: ${t}`);
  assert.equal(overlap(touching("src/a"), touching("src/ab")), false);
  assert.equal(overlap(touching("src/a/b"), touching("src/a")), true);
  assert.equal(overlap(touching("src"), card("repo: /y\ntouches: src")), false);
  assert.equal(overlap(touching("."), touching("src")), true);
});

test("takes the last block of an answer, and refuses broken JSON", () => {
  assert.deepEqual(readBlock('```r\n{"a":1}\n```\ntext\n```r\n{"a":2}\n```', "r"), { a: 2 });
  assert.equal(readBlock("```r\n{a}\n```", "r"), null);
  assert.equal(readBlock("```r\n[1]\n```", "r"), null);
  assert.equal(readBlock(null, "r"), null);
});

test("makes branch names", () => {
  assert.equal(slug("JSONPath: évaluer `$..a`!"), "evaluer-a");
  assert.equal(slug("CAT: an agent finds the command it ran before, and sees which tools it lost"), "an-agent-finds-the-command-it-ran-before");
  assert.equal(slug("XML Schema 1.1: validate assertions"), "validate-assertions");
  assert.equal(slug("Safe rules written by users: the Common Expression Language"), "safe-rules-written-by-users-the-common");
  assert.equal(slug("Read a:b, not https://x.y"), "read-a-b-not-https-x-y");
  assert.equal(slug("PLexus: image_start: say why it failed"), "image-start-say-why-it-failed");
  assert.equal(slug("Name:"), "name");
  assert.equal(slug("a".repeat(50)), "a".repeat(40));
  assert.equal(slug("…"), "card");
});

test("a window that has reset counts as empty; one that names another model does not count", () => {
  const f = fakes();
  const a = f.config.accounts.claude!;
  f.usage.set("claude-1", [
    { kind: "session", label: "Session", usedPercent: 100, resetsAt: "2026-12-22T11:00:00Z" },
    { kind: "weekly", label: "Fable", usedPercent: 100, resetsAt: "2026-12-26T11:00:00Z" },
  ]);
  assert.equal(noRoom(a, "claude-opus-5-6", f.usage, f.clock.now, "card"), null);
  assert.match(noRoom(a, "claude-fable-5-2", f.usage, f.clock.now, "card")!, /fable limit 100%/);
  assert.match(noRoom(a, "claude-opus-5-6", new Map(), f.clock.now, "card")!, /no usage/);
});

test("uses first the account whose week ends first", () => {
  const f = fakes();
  assert.deepEqual(byWeekEnd(["codex", "claude"], f.config, f.usage, f.clock.now), ["claude", "codex"]);
  assert.deepEqual(byWeekEnd(["claude", "codex"], f.config, f.usage, at("2026-12-26T00:00:00Z")), ["codex", "claude"]);
});

test("reads what T3 0.1.17 said of a thread at its limit", () => {
  const thread = readThread({ id: "x", title: "T", status: "failed", latestRunId: "run:thread:x:ordinal:2", lastError: "You’ve hit your usage limit.", lastErrorClass: "usage_limit", usageLimitResetAt: "2026-12-22T16:23:38.000Z", pendingRuntimeRequest: null, pendingBackgroundTasks: [], blockedOnThreadWait: false, worktreePath: null, createdAt: "2026-12-22T13:52:59.869Z" });
  assert.equal(thread.errorClass, "usage_limit");
  assert.equal(thread.limitResetAt, "2026-12-22T16:23:38.000Z");
  assert.equal(thread.asks || thread.waits, false);
  const usage = readUsage({ providers: [{ instanceId: "codex", usageLimits: { windows: [{ kind: "session", label: "Session", usedPercent: 100, resetsAt: "2026-12-22T16:23:38.000Z" }] } }, { instanceId: "off" }] });
  assert.deepEqual([...usage.keys()], ["codex"]);
});

test("only the current blocking question is read from the T3 projection", () => {
  const request = { id: "q", kind: "user_input" };
  const input = (extra: object) => readThread({ pendingRuntimeRequest: { ...request, ...extra } }).inputId;
  assert.equal(input({}), "q");
  for (const extra of [{ userOnly: true }, { blocking: false }, { kind: "approval" }]) assert.equal(input(extra), null);
  const item = (requestId: string) => ({ type: "user_input_request", requestId, questions: [{ question: `Question ${requestId}` }] });
  const turnItems = [item("old"), item("q")];
  const projection = (status: string) => ({ runtimeRequests: [{ ...request, status }], turnItems });
  assert.equal(pendingQuestion(projection("pending"), "q"), "Question q");
  assert.equal(pendingQuestion(projection("pending"), "old"), null);
  assert.equal(pendingQuestion(projection("resolved"), "q"), null);
});

test("a server left running does not hold a thread; a subagent and an awaited command do", () => {
  const held = (...tasks: object[]) => readThread({ id: "x", status: "completed", pendingBackgroundTasks: tasks });
  assert.equal(held({ kind: "command", awaited: false }, { kind: "monitor" }).waits, false);
  assert.equal(held({ kind: "command", awaited: true }).waits, true);
  assert.equal(held({ kind: "subagent" }).waits, true);
  assert.equal(held({ kind: "command", awaited: true, needsUserAction: true }).asks, true);
});

test("a program that does not answer is given up in time, whatever it started", async () => {
  const wait = "setTimeout(() => {}, 4000)";
  const start = Date.now();
  await assert.rejects(exec(process.execPath, ["-e", `${wait}; require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(wait)}], { stdio: "inherit" })`], { timeoutMs: 1000 }), /no answer in time/);
  assert.ok(Date.now() - start < 3000);
});

test("the example configuration is valid, and a wrong one says where", () => {
  assert.ok(readConfig(path.resolve(import.meta.dirname, "../example/config.json")));
  const file = path.join(temp(), "c.json");
  fs.writeFileSync(file, JSON.stringify({ board: { owner: "o", project: 1, repository: "o/r" }, paused: false, maxThreads: 1, reviewRounds: 1, accounts: { a: { instance: "i", provider: "p", model: "m", slots: 1, sessionMax: 90 } } }));
  assert.throws(() => readConfig(file), /account a needs `weeklyReserve`/);
  fs.writeFileSync(file, JSON.stringify({ board: { owner: "o", project: 1, repository: "o/r" }, paused: false, maxThreads: 1, reviewRounds: 1, accounts: { a: { instance: "i", provider: "p", model: "m", slots: 1, weeklyReserve: 0, weeklyMax: 120, sessionMax: 90 } } }));
  assert.throws(() => readConfig(file), /`weeklyMax` of the account a is a percentage/);
  const config = { ...JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, "../example/config.json"), "utf8")), rules: undefined as undefined | string | string[], planner: { folder: "~/ideas", brief: "brief.md" } };
  fs.writeFileSync(path.join(path.dirname(file), "brief.md"), "Take the best idea.");
  fs.writeFileSync(file, JSON.stringify(config));
  assert.equal(readConfig(file).rules, undefined);
  fs.writeFileSync(path.join(path.dirname(file), "here.md"), "On this computer.");
  for (const [rules, text] of [["brief.md", "Take the best idea."], [["brief.md", "here.md"], "Take the best idea.\n# all\nOn this computer."]] as const) {
    fs.writeFileSync(file, JSON.stringify({ ...config, rules }));
    assert.equal(readConfig(file).rules, text);
  }
  assert.throws(() => readConfig(`${file}.none`), /run agent-board in the folder of your board/);
  assert.deepEqual(readConfig(file).planner, { folder: path.join(os.homedir(), "ideas"), brief: "Take the best idea." });
  fs.writeFileSync(file, JSON.stringify({ ...config, planner: { ...config.planner, accounts: ["nobody"] } }));
  assert.throws(() => readConfig(file), /no account is called nobody/);
  fs.writeFileSync(file, JSON.stringify({ ...config, lands: ["our-team", "o/r"], sends: true }));
  assert.equal(readConfig(file).sends, true);
  for (const wrong of [{ lands: true }, { lands: ["https://github.com/o"] }, { sends: "everybody" }]) {
    fs.writeFileSync(file, JSON.stringify({ ...config, ...wrong }));
    assert.throws(() => readConfig(file), new RegExp(`\`${Object.keys(wrong)[0]}\` is a list of owners`));
  }
  for (const hours of [0, 1e10, "2"]) {
    fs.writeFileSync(file, JSON.stringify({ ...config, planner: { ...config.planner, hours } }));
    assert.throws(() => readConfig(file), /`hours` of `planner`/);
  }
});

test("the copy that is installed goes to the folder of the board, and comes from the code", () => {
  const home = temp();
  prepareCopy(home)();
  assert.ok(fs.existsSync(path.join(home, "state", "app", "bin", "agent-board.ts")));
  assert.deepEqual(fs.readdirSync(home), ["state"]);
});

test("a board that is installed from another folder is left alone", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-board-"));
  const [a, b, link] = ["a", "b", "link"].map((name) => path.join(root, name)) as [string, string, string];
  fs.mkdirSync(a);
  fs.mkdirSync(b);
  fs.symlinkSync(b, link, "junction");
  sameFolder(null, b);
  sameFolder(link, b);
  sameFolder(path.join(root, "deleted"), b);
  assert.throws(() => sameFolder(a, b), /the board of .*a is installed/);
  fs.rmSync(root, { recursive: true });
});

test("one dispatcher at a time, and a dead one does not count", () => {
  const file = path.join(temp(), "lock");
  const release = lock(file);
  const { TZ, LC_ALL } = process.env;
  Object.assign(process.env, { TZ: "Asia/Tokyo", LC_ALL: "fr_FR.UTF-8" });
  assert.throws(() => lock(file), /already runs/, "from anywhere, in any language");
  for (const [name, value] of Object.entries({ TZ, LC_ALL })) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  release();
  fs.writeFileSync(file, `${process.ppid} Mon Jan  1 00:00:00 2001`);
  lock(file)();
  assert.equal(fs.existsSync(file), false);
});

test("a dispatcher that holds the lock by its date, as all did at first, still counts", { skip: process.platform === "win32" }, async () => {
  const file = path.join(temp(), "lock");
  const date = (await exec("env", ["LC_ALL=C", "TZ=UTC", "ps", "-o", "lstart=", "-p", String(process.pid)])).trim();
  fs.writeFileSync(file, `${process.pid} ${date}`);
  assert.throws(() => lock(file), /already runs/);
});

test("the launch agent runs the dispatcher with the programs it needs", { skip: process.platform !== "darwin" }, async () => {
  const file = path.join(temp(), "a.plist");
  fs.writeFileSync(file, plist("/Users/a & b/board", ["/opt/homebrew/bin", "/opt/homebrew/bin"]));
  const read = JSON.parse(await exec("plutil", ["-convert", "json", "-o", "-", file])) as { ProgramArguments: string[]; EnvironmentVariables: { PATH: string } };
  assert.deepEqual(read.ProgramArguments, ["/opt/homebrew/bin/node", "/Users/a & b/board/state/app/bin/agent-board.ts", "run"]);
  assert.equal(read.EnvironmentVariables.PATH, "/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin");
  fs.writeFileSync(file, plist("/b", ["/opt/homebrew/bin"], GUARD));
  const guard = JSON.parse(await exec("plutil", ["-convert", "json", "-o", "-", file])) as { Label: string; ProgramArguments: string[]; StartInterval: number; KeepAlive?: boolean };
  assert.deepEqual([guard.Label, guard.ProgramArguments.at(-1), guard.StartInterval, guard.KeepAlive], ["local.agent-board.guard", "guard", 30, undefined]);
});

test("a GitHub remote by any address, and its checks", () => {
  for (const url of ["git@github.com:o/r.git", "https://github.com/o/r", "ssh://git@ssh.github.com:443/o/r.git", "https://github.com/o/r.git/"]) assert.equal(slugOf(url), "o/r", url);
  assert.equal(slugOf("git@gitlab.com:o/r.git"), null);
  const run = (name: string, conclusion: string | null, run_number = 1, event = "push", head_branch = "main") => ({ name, head_branch, conclusion, run_number, event, status: conclusion ? "completed" : "in_progress" });
  assert.equal(checksOf([], false, "main"), "passed");
  assert.equal(checksOf([], true, null), "none");
  assert.equal(checksOf([run("a", "success"), run("b", "skipped")], true, "main"), "passed");
  assert.equal(checksOf([run("a", "success", 1, "pull_request")], true, "main"), "none", "those of the push are still to come");
  assert.equal(checksOf([run("a", "success", 1, "push", "card/1")], true, "main"), "none");
  assert.equal(checksOf([run("a", "success", 2), run("a", "cancelled", 1)], true, "main"), "passed", "only the last run of a workflow counts");
  assert.deepEqual(checksOf([run("a", "success", 2), run("a", "failure", 1, "pull_request")], true, "main"), { failed: ["a"] });
  assert.equal(checksOf([run("a", null)], true, "main"), "running");
});

test("what the pull requests of a branch say of a commit", () => {
  const pull = (number: number, sha: string, merged = false, ref = "main") => ({ number, state: merged ? "closed" : "open", merged_at: merged ? "2026-12-22T12:00:00Z" : null, merge_commit_sha: `m${number}`, head: { sha }, base: { ref } });
  assert.deepEqual(pullsOf([], "a", "main"), { merged: null, open: null });
  assert.deepEqual(pullsOf([pull(2, "b"), pull(1, "a", true)], "a", "main"), { merged: { commit: "m1", base: "main" }, open: null });
  assert.deepEqual(pullsOf([pull(2, "b"), pull(1, "a", true)], "b", "main"), { merged: null, open: 2 }, "a fix after the merge");
  assert.deepEqual(pullsOf([pull(3, "a", false, "dev"), pull(4, "a", true, "dev")], "a", "main"), { merged: { commit: "m4", base: "dev" }, open: null }, "a stacked one keeps its base once merged");
  assert.deepEqual(pullsOf([{ ...pull(5, "a"), state: "closed" }], "a", "main"), { merged: null, open: null });
});

test("Git: the trailers of a squashed branch, each once", async () => {
  const dir = temp();
  const git = (...args: string[]) => exec("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args]);
  await git("init", "-q", "-b", "main");
  for (const message of ["first", "a\n\nNote: this is a sentence\nand no trailer.\n\nCo-Authored-By: A <a@example.com>", "b\n\nCo-authored-by: A <a@example.com>\nCo-Authored-By: B <b@example.com>", "c"]) await git("commit", "-q", "--allow-empty", "-m", message);
  assert.equal(await trailers(dir, "HEAD~3..HEAD"), "Co-Authored-By: A <a@example.com>\nCo-Authored-By: B <b@example.com>");
  assert.equal(await trailers(dir, "HEAD~1..HEAD"), "");
});

test("Git: base, free branch, and what is not handed over", async () => {
  const dir = temp();
  const git = (...args: string[]) => exec("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args]);
  await git("init", "-q", "-b", "main");
  await git("commit", "-q", "--allow-empty", "-m", "first");
  assert.equal(await realGit.defaultBase(dir), "main");
  assert.equal(await realGit.freeBranch(dir, "card/1-x"), "card/1-x");
  await git("checkout", "-q", "-b", "card/1-x");
  assert.equal(await realGit.freeBranch(dir, "card/1-x"), "card/1-x-2");
  assert.equal(await realGit.freeBranch(dir, "Card/1-X"), "Card/1-X-2", "some file systems see no difference");
  // Another computer pushed one of that name since this one last fetched.
  const [remote, here] = [temp(), temp()];
  await exec("git", ["init", "-q", "--bare", remote]);
  await exec("git", ["clone", "-q", remote, here]);
  await git("push", "-q", remote, "card/1-x");
  assert.equal(await realGit.freeBranch(here, "card/1-x"), "card/1-x-2");
  assert.match((await realGit.unfinished(dir, "main"))!, /no commit/);
  fs.writeFileSync(path.join(dir, "a"), "1");
  assert.match((await realGit.unfinished(dir, "main"))!, /not committed/);
  await realGit.check(dir, "main");
  await assert.rejects(realGit.check(dir, "nope"), /has no `nope`/);
  await assert.rejects(realGit.check(path.join(dir, "none"), "main"), /not a Git repository/);
  fs.mkdirSync(path.join(dir, "sub"));
  await assert.rejects(realGit.check(path.join(dir, "sub"), "main"), /a folder of a Git repository/);
  await git("add", ".");
  await git("commit", "-q", "-m", "second");
  assert.equal(await realGit.unfinished(dir, "main"), null);
  const tree = path.join(temp(), "tree");
  await git("worktree", "add", "-q", "-b", "card/2-y", tree, "card/1-x");
  assert.equal(await realGit.start(dir, tree, "main"), (await git("rev-parse", "main")).trim());
  assert.equal(await realGit.start(dir, temp(), "main"), null);
  assert.equal(await realGit.tip(dir, "card/1-x"), (await git("rev-parse", "card/1-x")).trim());
  // The remote's main is ahead of the local one, and the work left it there.
  await git("update-ref", "refs/remotes/origin/main", "card/1-x");
  assert.equal(await realGit.start(dir, tree, "main"), await realGit.tip(dir, "card/1-x"));
  // A person looks at the branch in the repository itself, then merges it.
  await git("update-ref", "-d", "refs/remotes/origin/main");
  const done = await realGit.tip(dir, "card/1-x");
  assert.equal(await realGit.landed(dir, "card/1-x", done, "main"), null);
  await git("checkout", "-q", "main");
  await git("merge", "-q", "--no-ff", "-m", "merge", "card/1-x");
  assert.equal(await realGit.landed(dir, "card/1-x", done, "main"), done);
});

test("Git: the same work before and after a rebase, and what comes after a merge", async () => {
  const origin = temp();
  const dir = temp();
  await exec("git", ["init", "-q", "--bare", "-b", "main", origin]);
  await exec("git", ["clone", "-q", origin, dir]);
  const git = async (...args: string[]) => (await exec("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args])).trim();
  const commit = async (file: string, text: string) => {
    fs.writeFileSync(path.join(dir, file), text);
    await git("add", ".");
    await git("commit", "-q", "-m", file);
    return git("rev-parse", "HEAD");
  };
  await git("checkout", "-q", "-B", "main");
  await commit("a", "1\n");
  await git("push", "-q", "origin", "main");
  await git("fetch", "-q");
  await git("remote", "set-head", "origin", "main");
  await git("checkout", "-q", "-b", "work");
  const before = await commit("b", "x = 1\n");
  await git("checkout", "-q", "main");
  const main = await commit("c", "3\n");
  await git("push", "-q", "origin", "main");
  await git("checkout", "-q", "work");
  await git("rebase", "-q", "origin/main");
  const after = await git("rev-parse", "HEAD");
  assert.notEqual(after, before);
  assert.equal(await realGit.sameWork(dir, before, after), true);
  await git("checkout", "-q", "--detach", "origin/main");
  await git("merge", "-q", "--no-ff", "-m", "merge", after);
  assert.equal(await realGit.sameWork(dir, before, after, `${await git("rev-parse", "HEAD")}^`), true, "a branch rebased, then merged");
  await git("checkout", "-q", "work");
  assert.equal(await realGit.sameWork(dir, before, await commit("b", "  x = 1\n")), false, "an indentation counts");
  assert.equal(await realGit.sameWork(dir, after, await git("rev-parse", "HEAD")), false);
  await git("push", "-q", "origin", "work");
  const pushed = await git("rev-parse", "HEAD");
  await assert.rejects(realGit.deleteRemote(dir, "work", after), /stale/, "somebody pushed more");
  await realGit.deleteRemote(dir, "work", pushed);
  await realGit.deleteRemote(dir, "work", pushed);
  assert.equal(await git("ls-remote", "origin", "refs/heads/work"), "");

  // The work is merged as one commit, and another one follows it.
  await git("checkout", "-q", "main");
  await git("merge", "-q", "--squash", "work");
  await git("commit", "-q", "-m", "work (#1)");
  const merged = await git("rev-parse", "HEAD");
  const later = await commit("d", "4\n");
  await git("push", "-q", "origin", "main");
  assert.deepEqual(await realGit.since(dir, merged, pushed, pushed), { nothing: merged });
  assert.deepEqual(await realGit.since(dir, merged, pushed, later), { nothing: later });
  assert.deepEqual(await realGit.since(dir, merged, pushed, main), { nothing: merged }, "a default branch from before the merge");
  await git("checkout", "-q", "-B", "work", "main");
  assert.deepEqual(await realGit.since(dir, merged, pushed, await commit("b", "fixed\n")), { base: later, stale: false });
  await git("checkout", "-q", "-B", "work", pushed);
  assert.deepEqual(await realGit.since(dir, merged, pushed, await commit("e", "5\n")), { base: main, stale: true });
});

test("Dependabot's own commits, and what they are signed off by", async () => {
  const message = "Bump actions/setup-node in the actions group\n\nBumps the actions group with 1 update.\n\n---\nupdated-dependencies:\n- dependency-name: actions/setup-node\n  dependency-version: 7.2.0\n...\n\nSigned-off-by: dependabot[bot] <support@github.com>";
  assert.equal((await trailersOf(message)).trim(), "Signed-off-by: dependabot[bot] <support@github.com>");
  const commit = (login: string | null, verified: boolean) => ({ author: login ? { login } : null, commit: { message, verification: { verified } } });
  assert.equal(isDependabot(commit("dependabot[bot]", true)), true);
  assert.equal(isDependabot(commit("dependabot[bot]", false)), false);
  assert.equal(isDependabot(commit("someone", true)), false);
  assert.equal(isDependabot(commit(null, true)), false);
});

test("a compaction that T3 starts by itself, and what it resumes of it, is no run that somebody asked for", () => {
  const run = (n: number) => `run:thread:x:ordinal:${n}`;
  const said = (role: string, n: number, text: string) => ({ role, runId: run(n), text });
  const shown = (latest: number, ...messages: ReturnType<typeof said>[]) => ({ thread: { latestRunId: run(latest) }, messages: [said("user", 2, "Go on."), said("assistant", 2, "Done."), ...messages] });
  const compact = said("system", 3, "/compact");
  const resumed = said("user", 4, "Continue where you left off.");
  assert.equal(askedRun(shown(3, compact)), 2);
  assert.equal(askedRun(shown(4, compact, resumed, said("assistant", 4, "Nothing is left."))), 2);
  assert.equal(replyIn(shown(4, compact, resumed, said("assistant", 4, "Nothing is left."))), "Done.");
  assert.equal(askedRun(shown(4, compact, said("user", 4, "Take the first one."))), 4);
  assert.equal(askedRun(shown(3, said("user", 3, "Continue where you left off."))), 3, "work that a limit stopped goes on");
  assert.equal(askedRun(shown(3, said("user", 3, "/compact"))), 3, "a person's");
  assert.equal(askedRun(shown(3)), 3, "a run without a message");
  assert.equal(askedRun({ thread: { latestRunId: null } }), 0);
  assert.equal(askedRun(shown(4, said("system", 4, "/compact"))), 2, "run 3 never started");

  const thread = readThread({ id: "x", status: "failed", latestRunId: run(3), lastError: "limit", lastErrorClass: "usage_limit", usageLimitResetAt: "2026-12-22T16:23:38.000Z" });
  assert.equal(asOf(thread, 3), thread);
  assert.deepEqual(asOf(thread, 2), { ...thread, latestRunId: run(2), status: "completed", errorClass: null, error: null, limitResetAt: null });
});

test("only what those who may write to the repository say on our own pull request is heard", () => {
  const said = (url: string, more = {}) => ({ url, authorAssociation: "MEMBER", viewerDidAuthor: false, author: { __typename: "User", login: url }, ...more });
  const review = (url: string, state: string, more = {}) => ({ ...said(url, more), state, body: "", submittedAt: "2026-12-02T00:00:00Z", authorCanPushToRepository: true, comments: { totalCount: 0 }, ...more });
  const comment = (url: string, more = {}) => ({ ...said(url, more), createdAt: "2026-12-03T00:00:00Z" });
  const pull = (url: string, more: Partial<PullNode> = {}): PullNode => ({ url, viewerDidAuthor: true, closedAt: null, mergeable: "UNKNOWN", headRefOid: "a", baseRefName: "main", comments: { nodes: [] }, reviews: { nodes: [] }, ...more });
  const of = (...pulls: PullNode[]) => ourPullOf(pulls, ["merges"]);
  const theirs = pull("theirs", { viewerDidAuthor: false });
  assert.equal(of(), null);
  assert.equal(of(theirs), null, "another fork has a branch of that name");
  assert.equal(of(pull("ours"), theirs)!.url, "ours");
  const closed = pull("closed", { closedAt: "2026-12-01T00:00:00Z" });
  assert.equal(of(pull("open"), closed)!.url, "open");
  assert.equal(of(closed)!.closedAt, "2026-12-01T00:00:00Z");
  assert.equal(of(pull("ours"))!.conflicts, false, "GitHub does not know yet");
  assert.equal(of(pull("ours", { mergeable: "CONFLICTING" }))!.conflicts, true);
  const hidden = { authorAssociation: "CONTRIBUTOR" };
  const comments = { nodes: [comment("member"), comment("owner", { authorAssociation: "OWNER" }), comment("contributor", hidden), comment("merges", hidden), comment("reviews", hidden), comment("bot", { author: { __typename: "Bot", login: "b" } }), comment("me", { viewerDidAuthor: true }), comment("deleted", { author: null })] };
  const reviews = {
    nodes: [
      review("changes", "CHANGES_REQUESTED"), review("approval", "APPROVED"), review("remarks", "APPROVED", { comments: { totalCount: 2 } }), review("reviews", "APPROVED", { ...hidden, body: "And this?" }),
      review("stranger", "COMMENTED", { ...hidden, body: "Hm", authorCanPushToRepository: false }), review("dismissed", "DISMISSED", { body: "No" }),
    ],
  };
  assert.deepEqual(of(pull("ours", { comments, reviews }))!.asks.map((a) => a.url), ["changes", "remarks", "reviews", "member", "owner", "merges", "reviews"], "oldest first");
});

test("the board says how each account is used, line by line", () => {
  const { config } = fakes();
  const body = "Words.\n\n```accounts\r\nclaude:  Cards , keep 20 %\r\n\r\ncodex: reviews\r\n```\r\nMore.";
  const { config: c, problems } = withUses(config, body);
  assert.deepEqual(problems, []);
  assert.deepEqual([c.accounts.claude!.weeklyReserve, c.accounts.claude!.weeklyMax, c.accounts.claude!.reviewer], [20, 80, false], "no margin that nobody asked for");
  assert.deepEqual([c.accounts.codex!.weeklyReserve, c.accounts.codex!.weeklyMax], [10, 0], "what a line does not say stays");
  assert.equal(config.accounts.claude!.weeklyMax, undefined, "the configuration itself does not change");
  assert.deepEqual(Object.values(c.accounts).map(useOf), ["cards, 1 at once, start until 80%, keep 20%", "reviews, 2 at once, keep 10%"]);
  assert.equal(useOf(withUses(config, "```accounts\nclaude: spare, keep 0%\n```").config.accounts.claude!), "spare, 1 at once, start until 100%, keep 0%");
  assert.equal(useOf(withUses(config, "```accounts\nclaude: off, keep 0%\n```").config.accounts.claude!), "off");
  assert.equal(withUses(config, null).config, config);
  assert.equal(useOf(withUses(config, "```accounts\nclaude: off").config.accounts.claude!), "off", "without its last fence");
});

test("a line says how many cards at once, and where new ones stop", () => {
  const { config } = fakes((c) => {
    c.accounts.claude!.weeklyMax = 80;
    c.accounts.codex!.weeklyMax = 0;
  });
  const of = (line: string) => {
    const { config: c, problems } = withUses(config, `\`\`\`accounts\n${line}\n\`\`\``);
    assert.deepEqual(problems, []);
    const a = c.accounts[line.split(":")[0]!]!;
    return [a.slots, a.weeklyMax, a.weeklyReserve];
  };
  assert.deepEqual(of("claude: keep 0%, start until 95%, 4 at once, cards"), [4, 95, 0]);
  assert.deepEqual(of("claude: cards"), [1, 80, 10], "config.json says the rest");
  assert.deepEqual(of("claude: cards, start until 100%, keep 5%"), [1, 95, 5], "never what is kept");
  assert.deepEqual(of("codex: cards, 1 at once, keep 0%"), [1, 100, 0]);
  config.accounts.codex!.slots = 0;
  assert.deepEqual(of("codex: cards, 3 at once"), [0, 90, 10], "a computer that does not have the account");
});

test("a line that cannot be read is told, and the others count", () => {
  const { config } = fakes();
  const { config: c, problems } = withUses(config, "```accounts\nclaude: card\ncodex: spare\ncodex: off\ntoString: off\nclaude: cards, keep 101%\n```");
  assert.equal(c.accounts.claude, config.accounts.claude);
  assert.equal(c.accounts.codex!.reviewer, true);
  assert.equal(problems.length, 4);
  assert.match(problems.join("\n"), /`claude: card` cannot be read[^]*second line[^]*keep 101%` cannot be read[^]*`config\.json` has no account `toString`, only `claude`, `codex`/);
});

test("the issue of the accounts is an open one with the block, and never a card that quotes it", () => {
  const f = fakes();
  f.uses("claude: off", 5);
  f.uses("claude: cards", 4);
  f.card(1);
  f.cards.at(-1)!.body += "\n```accounts\nclaude: off\n```";
  assert.equal(usesOf(f.cards)!.number, 4);
  f.cards.find((c) => c.number === 4)!.open = false;
  assert.equal(usesOf(f.cards)!.number, 5);
  assert.equal(usesOf(f.cards.slice(2)), null);
});

test("one command writes the use of an account, and leaves the rest of the issue alone", () => {
  const { config } = fakes();
  const lines = (body: string) => /```accounts\n([^]*?)\n```/.exec(body)![1]!.split("\n");
  const first = changeUse(config, null, "codex", "reviews");
  assert.deepEqual(lines(first), ["codex: reviews"], "nothing changes for the others");
  assert.deepEqual(parseUses(first).problems, []);
  const off = changeUse(config, `$& before\n${first}after`, "claude", "off");
  assert.deepEqual(lines(off), ["codex: reviews", "claude: off"]);
  assert.match(off, /^\$& before\n[^]*after$/);
  const more = changeUse(config, off, "claude", "cards, keep 25%, 3 at once");
  assert.deepEqual(lines(more), ["codex: reviews", "claude: cards, 3 at once, keep 25%"]);
  assert.deepEqual(lines(changeUse(config, more, "claude", "start until 70%")), ["codex: reviews", "claude: cards, 3 at once, start until 70%, keep 25%"], "the other parts stay");
  assert.deepEqual(lines(changeUse(config, "```accounts\nclaude: cadrs\n```", "claude", "spare, keep 0")), ["claude: spare, keep 0%"], "it repairs a line");
  assert.deepEqual(lines(changeUse(config, "```accounts\n```", "claude", "1 at once")), ["claude: cards, 1 at once"]);
  assert.throws(() => changeUse(config, "```accounts\nclaude: of, keep 10%\n```", "claude", "1 at once"), /cannot be read/, "nothing is guessed");
  assert.deepEqual(lines(changeUse(config, "```accounts\ncodex: off keep 10%\n```", "codex", "1 at once")), ["codex: off, 1 at once, keep 10%"], "a line without commas");
  const { config: other } = fakes((c) => {
    c.accounts.claude!.reviewer = true;
    c.accounts.codex!.weeklyMax = 0;
  });
  assert.deepEqual(["claude", "codex"].map((n) => lines(changeUse(other, null, n, "1 at once"))[0]), ["claude: spare, 1 at once", "codex: reviews, 1 at once"], "config.json says the use");
  assert.throws(() => changeUse(config, null, "cody", "cards"), /no account is called cody: there are claude, codex/);
  for (const parts of ["", "card", "cards, keep 101", "cards, keep x", "start until 101%", "cards, off", "keep 1, keep 2"]) assert.throws(() => changeUse(config, null, "codex", parts), /^Error: usage/, parts);
});
