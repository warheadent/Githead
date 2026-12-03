# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

Githead is an Electron desktop application (React + TypeScript renderer). It ships for Windows (NSIS installer) and Linux x64 (AppImage, `.deb`). No macOS build is planned; design for Windows and Linux desktop conventions.

## Users

Members of game development teams, across disciplines: engineers, artists, designers, and other studio staff. They open Githead throughout the working day to sync with their team, review and stage changes, write commits, and move between branches and worktrees, often in large repositories with long histories, big diffs, and binary assets. Some teams use Lore repositories alongside or instead of Git.

## Product Purpose

Githead keeps the version-control tasks a game team performs every day in one fast, focused desktop application: open or clone a repository, fetch/pull/push, inspect status and diffs, stage files or hunks, commit, browse history, and manage branches, worktrees, remotes, and submodules. Success means a team member finishes those daily jobs quickly and confidently, without leaving the client and without the app slowing down or losing state.

## Positioning

- **Speed under load.** Githead stays fast and correct on huge repositories, huge diffs, and long histories. Performance is a product feature, backed by benchmarks and performance contracts in the codebase, not an afterthought.
- **Focused daily tasks.** It does the everyday version-control jobs well rather than exposing every Git command.
- **GitHub and AI built in.** Workflow runs, pull requests, and issues (including Issue Forms), plus AI-generated commit messages and pull request text, live inside the client.

## Operating Context

- One selected local repository is the active workspace at a time; recent repositories are switched from the sidebar, the quick switcher, and the omnibox.
- Live Update: the view catches up automatically after on-disk changes or when the window regains focus.
- Commands stream live output into the activity log.
- Repository Actions: per-repository custom commands configured under `.githead`, run from the repository root.
- The product must behave predictably during restarts, reconnects, and partial streams (see `AGENTS.md`).

## Capabilities and Constraints

- Git: status and staging (file and hunk level; line-level staging is not available), text and image diffs, Markdown/table/diagram previews, commits, revert, reset, tags, commit graph, file history through renames, blame, branches, worktrees, remotes, submodules, conflict resolution, operation recovery.
- GitHub: workflow runs, pull requests, issues; create issues and pull requests; check out pull requests. Requires a GitHub Origin.
- AI text generation with global and repository-specific settings.
- Lore: open/clone and a supported subset of status, staging, revision, branch, and sync operations. Experimental; no full Git parity; tested against Lore CLI 0.8.x.
- Appearance is user-controlled: twelve bundled color themes (Githead, Tidepool, Ember, Orchid, Evergreen, Rosewood, Miku, Sunbeam, Graphite, Copper, Sakura, Midnight), interface font, code font, zoom level, file layout, and table columns. Any design change must hold across all themes and zoom levels.
- Terminology is fixed by the glossary in `CONTEXT.md` (Repository, Branch, Current Branch, Upstream, Remote, GitHub Origin, Live Update, File Status, Diff Preview, Repository Action). Use those terms and avoid the listed alternatives.
- Known limitations: limited repository/workflow test coverage; some layouts can break on small windows or with unusually large content.

## Brand Commitments

- Name: Githead.
- App icon: `resources/icon.svg` (derived from Lucide, ISC license in `resources/icon.LICENSE`). Interface icons are Lucide.
- Repository-type marks: `src/renderer/assets/git-icon-white.svg`, `src/renderer/assets/lore-icon-white.svg`.
- Documentation voice: short, plain, declarative sentences (see `README.md`).

## Evidence on Hand

- Feature list and known limitations: `README.md`.
- Domain glossary: `CONTEXT.md`.
- Showcase fixtures for feature demos: `.agents/skills/showcase-feature/references/fixtures.md`.
- Performance benchmarks: `npm run bench:perf` (`src/renderer/performance.bench.ts`).
- No testimonials, customer names, user counts, or published benchmark claims exist. Do not fabricate them.

## Product Principles

1. **Performance is a feature.** No design may add work that slows large repositories, large diffs, or long histories; correctness and recovery win over convenience.
2. **Daily jobs first.** Optimize the paths team members repeat every day; rare Git operations stay reachable but never crowd the common ones.
3. **Stay in the client.** GitHub and AI assistance belong where the work happens, not behind a context switch.
4. **The repository is the truth.** The interface reflects the actual repository state promptly and never implies an action succeeded before it did.
5. **Serve the whole team.** Artists and designers use Githead too; plain language and clear state matter as much as power features.

## Accessibility & Inclusion

- Every bundled theme must meet WCAG 2.2 AA contrast.
- Layouts must remain usable under the app zoom setting and OS display scaling (verification standard: 1920 × 1080 at 125%).
