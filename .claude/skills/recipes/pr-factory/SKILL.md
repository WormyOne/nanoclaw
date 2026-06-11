---
name: pr-factory
description: Recipe — compose the PR Factory (GitHub PR triage, review, and testing with human approval gates in Slack) from the component skills shipped in this folder. Stub — the recipe is under construction.
---

# PR Factory (recipe)

A recipe skill: it applies the component skills shipped inside this folder, in order, to compose the PR Factory on top of a stock NanoClaw install.

Planned layout:

```
.claude/skills/recipes/pr-factory/
  SKILL.md                  # this recipe
  skills/<component>/       # one folder per component:
    SKILL.md                #   apply steps
    REMOVE.md               #   full reversal (iff apply leaves anything)
    files.txt               #   manifest of in-tree files the component owns
    files/                  #   generated mirror (scripts/sync-skill-files.sh)
```

Planned components: `slack-bots`, `pr-factory-core`, `gh-action-approval`, `vm-test-orchestrator`, `slack-canvas`.

This SKILL.md is a placeholder; the recipe steps land with the components.
