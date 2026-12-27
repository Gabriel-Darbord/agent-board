# Repositories

## Protect a new repository

```sh
agent-board protect owner/name
```

This gives the repository a ruleset, `protect-default-branch`: changes reach the
default branch only through a pull request whose `All jobs passed` job passed,
and nobody bypasses it. The workflows need a job of that name, which passes when
the others did. A private repository needs a paid GitHub plan for it. The last
comment on a card says when its repository has no such protection.

It also sets the message of a squash merge: the pull request's title and number,
then the co-authors.

## Updates of dependencies

Once a day, the dispatcher merges the open pull requests of Dependabot whose
workflows all passed, when all their commits are Dependabot's own: in the
board's own repository, and in those that its cards name and that are the owner's
or in `lands`. A repository with a card under way waits until that card is over.
