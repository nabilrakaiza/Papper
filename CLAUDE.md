# Working in this repository

## Branch names

Name every branch after the change it holds, so anyone can tell what it is from
the name alone.

- Two to five plain words, lowercase, joined with hyphens: `sold-out-sauces`,
  `fix-startup-spinner`, `free-membership-voucher`. A `claude/` prefix is fine.
- Never keep a generated or vague name (`goofy-maxwell-1176fd`, `patch-1`,
  `updates`). If a tool made the branch, rename it with `git branch -m` as soon
  as the task is clear, and always before the first push.
- When starting another session for a task, give it a branch name that follows
  this rule.
- One change per branch. Delete the branch once its pull request is merged.
