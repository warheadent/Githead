# Githead Agent Guide

## Verification

Use the narrowest relevant checks for the change. For the normal project check, run `vp check`, `vp run typecheck`, and the relevant tests; run `vp run build` when build or packaging behavior is affected.

## Lore

When a task touches Lore commands, repository behavior, configuration, or data models, read the current official Lore documentation and source before designing, implementing, or reviewing the change. Use the source to resolve behavior that the documentation does not define, and report any conflict between them.

- [Lore source](https://github.com/EpicGames/lore)
- [System design](https://epicgames.github.io/lore/explanation/system-design/)
- [QuickStart](https://epicgames.github.io/lore/tutorials/quickstart/)
- [CLI command reference](https://epicgames.github.io/lore/reference/lore-cli-commands/)
- [CLI config reference](https://epicgames.github.io/lore/reference/lore-cli-config/)
