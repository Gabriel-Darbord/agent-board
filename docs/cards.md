# Cards

A card is an issue of the board's repository, added to the GitHub Project.
Drafts are left alone. The [front page](../README.md#the-board) says what each column
means and who moves a card there.

*Needs you* has two cases, and the last comment on the issue says which one:

- The agent asks a question: answer it in its T3 thread. The card goes on by
  itself.
- The agent stopped: write to it in its T3 thread, or comment on the issue and
  move the card to Ready. The same thread goes on.

To put a card aside, move it to Ideas. Its thread stays in T3 Code, and a
running agent finishes its turn. Ready goes on with that thread.

## Write a card

A card is a whole project, not a task: one agent session does all of it, and one
other reviews it. Put work on the same thing in one card, as parts in their
order. To give a card in *To merge* more to do, add the parts to its issue and
move it to Ready: the same sessions go on. Once a card is Done,
reopen its issue first; it then starts afresh.

The issue says what to do and how to tell that it is right, in few words: the
agent finds the rest. A block says where:

````markdown
Goal, parts, limits, and the check that decides.

```card
repo: ~/projects/parser
accounts: claude, codex
depends: #3
touches: src/core
```
````

Only `repo` is required: the root of a Git repository, which becomes a project
of its own in T3 Code. `base` is the branch to start from, `model` replaces
the account's own and needs `accounts`, `depends` waits for those cards to be
Done, and two cards whose `touches` overlap never run together on one computer.

## Review what others opened

`review: 12, 15` in the block makes a card for reviews. `repo` is a clone of the
repository where these pull requests are open, whoever owns it. The card changes
no code there:

1. An agent checks each pull request and writes its review in a file, on a branch
   that stays on this computer.
2. Another agent tries to refute each finding.
3. The author posts what is left, one review for each pull request, under the name
   of your GitHub account: findings on their lines of the diff, and a verdict,
   which approves, requests changes or only comments. Its last line says that an
   AI agent did it. Then the card is Done.

Where your account may write, GitHub counts these verdicts: an approval can allow
a merge, and a request for changes can block one until the account approves or
a maintainer dismisses it.

The agents run code of strangers with your rights. They are told to read a diff
before they run it, which is no sandbox: name only repositories where you would
run a branch yourself.

## From a card to a branch

The prompts ask authors and reviewers to search first, then read the relevant
part of each file. They save long logs to a file and read the end first.
They still read the whole diff before running code from other people.

1. The work runs in a T3 thread, in its own worktree and branch. The branch is
   named after what the card is about: `say-why-it-failed` for "Parser: say why
   it failed". An agent that stops with parts left is sent on with them in that
   thread. In repositories where the board merges work, the author opens a
   draft pull request and reports after pushing. The dispatcher waits for the
   checks on that commit without holding a slot. Run `agent-board status` to
   see the commit. Success starts review without another turn for the author.
   Failure sends the names of the failed workflows to the author. The author
   can try up to `reviewRounds` fixes before each review. An unreadable report
   does not use a fix. If the branch is behind and no workflow has started,
   the dispatcher asks for a rebase because a conflict can prevent checks
   from starting. Once checks start, any rebase waits until after review.
   A missing pull request or workflows that never start also go back to the author.
2. Another provider reviews it, in a worktree of its own. When that provider has
   no room left or no free slot, another session of the author's provider does it
   instead. A later round waits 15 minutes for the reviewer that knows the work.
3. Its findings go back to the author, `reviewRounds` times at most. From the
   second review on, only a wrong result, lost data, a regression, a failed
   check or an earlier finding still open sends the work back. The reviewer
   puts other useful observations under *Next* on the card.
4. In a GitHub repository of the board's owner, or one that `lands` names in
   `config.json`, by its owner or as `owner/name`, the dispatcher then merges the
   pull request at the reviewed commit, once its workflows passed: one commit,
   with the pull request's title. When the workflows of the default branch passed
   too, it closes the issue and settles the threads in T3 Code. A rebase or a
   failed workflow goes back to the author, and what changes is reviewed again.
5. In a repository that `sends` names in the same way, or in any other on GitHub
   with `"sends": true`, the author opens the pull request once its work is
   reviewed, and the card waits in *To merge*. Every 15 minutes, the dispatcher
   looks at the pull request. When somebody who may write to that repository
   comments or asks for changes, or when it conflicts, the card says so and its
   author goes on: it does what is asked, and that is reviewed before it is pushed.
   It then resolves the review conversations whose request is done, and asks for a
   new review where GitHub lets it. When words help the maintainers more than a
   commit, the author answers them, under the name of your GitHub account: a
   question, a request it has a reason not to follow, a doubt that a fact can
   settle. It stays silent when it has nothing new to say, and leaves the decision
   to them. What only you can answer brings the card to *Needs you*: answer there,
   then move the card back to *To merge*. When anybody else asks for something
   worth doing, comment on the card and move it to Ready. A pull request closed
   without a merge for a day ends its card.
6. Anywhere else, and in a clone whose `origin` is a fork, the card waits in
   *To merge*, with a draft pull request or a local branch. Once you merged it,
   the dispatcher closes the issue. Close it yourself for a squash outside GitHub,
   or when `origin` is a fork.

While a card waits in *To merge* or *Ideas*, its threads are settled in T3 Code.
They come back when their agent has something to do.

The comments on the card are short: what the work brings, what a review found,
which tool failed, and what could come next. The checks and the evidence are in
the T3 threads.

A card keeps its thread and its place through a limit. T3 Code restarts the
thread at the reset (Settings → Threads → Resume after usage limits); ten
minutes later, the dispatcher does it if T3 Code did not. When you refill an
account before its reset, the dispatcher restarts the thread within a few
minutes: it has T3 Code read the usage of each account again every ten minutes,
and that of an account at a limit every two.

When T3 reports that a provider’s safety filter refused work or a review, the
dispatcher looks for another account at once. If the provider asks to switch
models after a refusal, the dispatcher stops that run and waits for T3 to
confirm the stop. It leaves other questions for you.
The dispatcher keeps spare accounts for when no other eligible author has
room. Among eligible accounts it prefers a different provider.
The new author keeps the thread and worktree if T3 made one. A new reviewer
starts in a fresh thread at the same commit. The card’s `accounts` and `model`
still apply to the author. If all alternatives are busy, the card waits without
holding a slot. If none are eligible or all have refused, it goes to *Needs you*.

A review that fails twice in a row for another reason goes to another account
once, with a different provider when possible.
Anything else that fails, such as a provider, the network or T3 Code itself, is
tried again after 5 minutes, then 30, then every hour. The card says so from the
third failure, keeps its slot, and gives it up after 24. Moving it to Ready
tries at once.
