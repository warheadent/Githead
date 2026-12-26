---
name: Githead
description: A fast, focused desktop client for the version-control work a game team does every day.
colors:
  primary: "oklch(0.46 0.14 255)"
  primary-foreground: "oklch(0.985 0.004 255)"
  background: "oklch(0.975 0.005 255)"
  surface: "oklch(1 0 0)"
  sidebar: "oklch(0.96 0.006 255)"
  muted: "oklch(0.94 0.008 255)"
  hover: "oklch(0.92 0.013 255)"
  selected: "oklch(0.93 0.034 245)"
  border: "oklch(0.91 0.008 255)"
  input: "oklch(0.86 0.014 255)"
  foreground: "oklch(0.21 0.018 255)"
  muted-foreground: "oklch(0.48 0.025 255)"
  faint-foreground: "oklch(0.6 0.02 255)"
  destructive: "oklch(0.51 0.19 27)"
  status-added: "oklch(0.46 0.12 155)"
  status-modified: "oklch(0.5 0.11 70)"
  status-renamed: "oklch(0.46 0.14 255)"
  status-conflict: "oklch(0.5 0.18 330)"
  warning-surface: "oklch(0.96 0.055 92)"
  diff-add-bg: "oklch(0.94 0.045 150)"
  diff-delete-bg: "oklch(0.94 0.035 25)"
  diff-hunk-bg: "oklch(0.93 0.034 245)"
  terminal-bg: "oklch(0.985 0.003 255)"
typography:
  title:
    fontFamily: "IBM Plex Sans Variable, Segoe UI, system-ui, sans-serif"
    fontSize: "1.125rem"
    fontWeight: 600
    lineHeight: 1.3334
  headline:
    fontFamily: "IBM Plex Sans Variable, Segoe UI, system-ui, sans-serif"
    fontSize: "0.875rem"
    fontWeight: 600
    lineHeight: 1.4286
  body:
    fontFamily: "IBM Plex Sans Variable, Segoe UI, system-ui, sans-serif"
    fontSize: "0.8125rem"
    fontWeight: 400
    lineHeight: 1.5385
  body-strong:
    fontFamily: "IBM Plex Sans Variable, Segoe UI, system-ui, sans-serif"
    fontSize: "0.8125rem"
    fontWeight: 500
    lineHeight: 1.5385
  label:
    fontFamily: "IBM Plex Sans Variable, Segoe UI, system-ui, sans-serif"
    fontSize: "0.75rem"
    fontWeight: 500
    lineHeight: 1.3334
    letterSpacing: "0.02em"
  caption:
    fontFamily: "IBM Plex Sans Variable, Segoe UI, system-ui, sans-serif"
    fontSize: "0.75rem"
    fontWeight: 400
    lineHeight: 1.3334
  code:
    fontFamily: "IBM Plex Mono, ui-monospace, Cascadia Mono, Consolas, monospace"
    fontSize: "0.75rem"
    fontWeight: 400
    lineHeight: 1.6667
rounded:
  sm: "4px"
  md: "6px"
  lg: "8px"
  xl: "12px"
  pill: "999px"
spacing:
  "1": "4px"
  "2": "8px"
  "3": "12px"
  "4": "16px"
  "6": "24px"
components:
  button-primary:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.primary-foreground}"
    typography: "{typography.body-strong}"
    rounded: "{rounded.md}"
    padding: "0 12px"
    height: "32px"
  button-outline:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.foreground}"
    typography: "{typography.body-strong}"
    rounded: "{rounded.md}"
    padding: "0 12px"
    height: "32px"
  button-outline-hover:
    backgroundColor: "{colors.hover}"
  button-outline-pressed:
    backgroundColor: "{colors.selected}"
  button-ghost:
    textColor: "{colors.muted-foreground}"
    rounded: "{rounded.md}"
    height: "32px"
  button-ghost-hover:
    backgroundColor: "{colors.hover}"
    textColor: "{colors.foreground}"
  button-destructive:
    backgroundColor: "{colors.destructive}"
    textColor: "{colors.primary-foreground}"
    rounded: "{rounded.md}"
    height: "32px"
  input:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.foreground}"
    typography: "{typography.body}"
    rounded: "{rounded.md}"
    padding: "4px 10px"
    height: "32px"
  segmented-track:
    backgroundColor: "{colors.muted}"
    rounded: "{rounded.md}"
    padding: "2px"
  segmented-item-active:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.foreground}"
    rounded: "{rounded.sm}"
    height: "28px"
  badge:
    backgroundColor: "{colors.muted}"
    textColor: "{colors.muted-foreground}"
    typography: "{typography.label}"
    rounded: "{rounded.pill}"
    height: "18px"
    padding: "0 6px"
  list-row:
    rounded: "{rounded.md}"
    height: "48px"
    padding: "4px 8px 4px 4px"
  list-row-hover:
    backgroundColor: "{colors.hover}"
  list-row-selected:
    backgroundColor: "{colors.selected}"
    textColor: "{colors.foreground}"
  dialog:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.foreground}"
    rounded: "{rounded.xl}"
    padding: "24px"
  tooltip:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.foreground}"
    typography: "{typography.caption}"
    rounded: "{rounded.md}"
    padding: "4px 8px"
---

# Design System: Githead

## Overview

**Creative North Star: "The Quiet Workbench"**

Githead is a well-lit workbench. The tools stay out of the way, and the repository's state is what the eye lands on. Surfaces are near-neutral and tinted toward the active theme's hue. Each theme has a single accent colour for the primary action, focus, and selection. Every other colour carries meaning: file status, diff lines, terminal output. Nothing is colourful for its own sake.

The mood is **calm, precise, and friendly**. It is calm because chroma stays low and the content leads. It is precise because the type scale is a strict 13/20 grid, controls share one 32px height, edges are crisp 1px lines, and counts use tabular numerals. It is friendly because labels are plain, corners are softly rounded (6px on controls, 12px on dialogs), and the interface has to make sense to artists and designers as well as engineers. Controls feel **tactile and confident**. They are clearly bounded, they respond to hover within 120ms, and they press in under the pointer. One light from above gives them a lit top edge and a shaded lower lip. None of them animate for show.

Githead is not a neon "hacker" tool with glowing gradients, and it is not dark-only. It is not a playful SaaS product with big rounded cards, illustrations, or marketing colour. It is not an enterprise IDE with toolbars full of tiny icons and every command exposed at once.

The values in the frontmatter are the **Githead (default) theme in light mode**. Eleven more themes and a dark mode override the same semantic custom properties in `src/renderer/styles.css`. Build against the semantic tokens, never against these literal values.

**Key Characteristics:**
- Twelve user-selectable hue themes (Githead, Tidepool, Ember, Orchid, Evergreen, Rosewood, Miku, Sunbeam, Graphite, Copper, Sakura, Midnight), each in light, dark, or system mode, all built on one set of semantic tokens.
- A compact desktop density: 13px body text, 32px controls, and 48px two-line list rows. History can use 28px one-line rows instead.
- Panels separated by 1px borders and tonal steps, shaded by one light from above: controls are keys, tracks and fields are wells, and the reading surface casts a soft shadow. The shading belongs to the Standard and Full visual-effect levels. Off renders every surface flat.
- Status colours stay the same across hue themes and are reserved for repository meaning.
- The user chooses the interface font, code font, and zoom, so every layout has to survive those choices.

## Colors

The palette is mostly tinted neutrals, with one theme-driven accent and a fixed set of status hues that only appear when they mean something.

### Primary
- **Workbench Blue** (`primary`): the default theme's accent. It is used for the primary button fill, the focus ring (`--ring` aliases it), links, the active view-switch underline, and the current-branch badge. In other themes, `oklch(0.44 var(--theme-chroma) var(--theme-hue))` replaces it (0.7 lightness in dark mode). Text on it uses `primary-foreground`.

### Neutral
- **Paper Slate** (`background`): the app canvas behind panels and the header.
- **Clean Sheet** (`surface`): the single raised plane. Cards, inputs, outline buttons, dialogs, and the active segment sit on it. `--card` is defined only as an alias of `--surface`, so every theme's value flows through it.
- **Side Shelf** (`sidebar`): the left file and navigation column, one step darker than the canvas.
- **Soft Well** (`muted`): segmented-control tracks, secondary badges, and quiet wells.
- **Touch Grey** (`hover`): the hover fill for rows, ghost buttons, and outline buttons. It stays close to neutral.
- **Selection Tint** (`selected`): selected rows and pressed toggles. It carries the theme tint at a lower lightness than hover, so the two fills stay distinct even in Graphite.
- **Hairline** (`border`): 1px panel dividers, card edges, and table rules.
- **Field Edge** (`input`): the stronger 1px edge on inputs and outline buttons.
- **Ink** (`foreground`), **Pencil** (`muted-foreground`), **Faint Pencil** (`faint-foreground`): the three text levels for primary text, secondary metadata, and tertiary hints.

### Semantic (fixed across hue themes)
- **Added Green** (`status-added`, also `--success`), **Modified Ochre** (`status-modified`, also `--warning`), **Deleted Red** (`destructive`, also `status-deleted`), **Renamed Blue** (`status-renamed`), **Conflict Magenta** (`status-conflict`): file status chips, the commit graph, and recovery banners.
- **Diff fills** (`diff-add-bg`, `diff-delete-bg`, `diff-hunk-bg`, plus their `-border` and `-text` partners in CSS): tinted line backgrounds in the Diff Preview.
- **Caution Cream** (`warning-surface`): warning banners and diff notices.
- **Terminal** (`terminal-bg` plus the `--terminal-*` and 16 `--ansi-*` tokens in CSS): activity-log output. Syntax highlighting has its own `--syntax-*` set.

### Named Rules
**The One Accent Rule.** Each theme has exactly one accent hue for actions, focus, and selection. A second hue (`--theme-accent-hue`) may tint `secondary` and `accent` fills, but never competes for the primary action.

**The Status-Is-Meaning Rule.** Green, ochre, red, blue, and magenta are reserved for repository status. Never use them for decoration, branding, or emphasis.

**The AA Floor Rule.** Every text and background pair must meet WCAG 2.2 AA in all twelve themes and both modes. Destructive text sits at lightness 0.51 because that keeps it at 4.5:1 or better on `hover`, `selected`, and `muted` everywhere. Recheck the contrast on every theme before you change a lightness.

## Typography

**Interface Font:** IBM Plex Sans Variable (with Segoe UI, system-ui). The user can switch to System, Inter, or Roboto.
**Code Font:** IBM Plex Mono (with ui-monospace, Cascadia Mono, Consolas). The user can switch to System Mono, JetBrains Mono, Fira Code, or Source Code Pro.

**Character:** Plex is a technical sans that is still approachable, which suits engineers and artists alike. The matching mono keeps diffs and the interface feeling like one family.

### Hierarchy
- **Title** (600, 18px, 24px line): dialog and page titles, such as "Manage branches".
- **Headline** (600, 14px, 20px line): section and panel headings.
- **Body** (400, 13px, 20px line): the default interface text, list rows, and descriptions.
- **Body Strong** (500, 13px, 20px line): button labels and row titles.
- **Label** (500, 12px, 16px line, 0.02em tracking, sentence case): form labels, `dt`, and eyebrows. Never uppercase.
- **Caption** (400, 12px, 16px line): metadata, tooltips, and secondary row lines.
- **Code** (400, 12px, 20px line): diffs, blame, terminal output, hashes, and paths.

The repository name in the header is the one display moment, at 15px and weight 600.

### Named Rules
**The 13/20 Rule.** Body text is 13px on a 20px line. Line heights are unitless ratios, so text that changes size keeps a proportional pitch. Don't add sizes outside the scale (`text-sm`, `text-title`, `text-heading`, `text-body`, `text-body-strong`, `text-caption`, `text-label`, `text-code`, `text-code-meta`).

**The Keys-Are-Labels Rule.** `kbd` key hints use the interface font, not the code font.

## Layout

The app is a single-window desktop shell. A 52px header strip (51px plus a 1px border) uses a three-column grid: the repository switcher and branch pill on the left, the Changes/History view switch in the centre, and the actions, Fetch/Pull/Push group, and window controls on the right. Equal 16px side padding keeps the view switch centred in the window. The header also serves as the window drag region. Interactive children opt out of dragging, and dialog overlays opt out so a click there dismisses the dialog.

Below the header, a resizable sidebar holds File Status and the commit composer, and the main pane shows the Diff Preview, history, or a GitHub view. List and detail panes use drag handles to resize.

Spacing follows a 4px base with 4, 8, 12, 16, and 24px steps (`--space-1` through `--space-4`, plus 24px dialog padding). Gaps within a cluster are 6 to 8px, and gaps between header columns are 16px.

The layout responds through **container queries** on the header (`container: repository-header`) and **width media queries** at 540 to 760px that collapse grids to one column. Wide breakpoints are not used. Long lists use fixed-size virtualization, and diffs render in 32-row chunks. Layout must not add work that scales with repository size.

### Named Rules
**The Survive-Every-Setting Rule.** Every layout has to hold up in every theme, interface and code font, zoom level, and file layout, at 1920 × 1080 with 125% scaling as well as in small windows. Use `min-width: 0`, ellipsis, and wrapping, never fixed widths that only fit one font.

## Elevation & Depth

Depth starts with tonal steps and 1px borders. The sidebar sits darker than the canvas, the canvas sits below `surface`, and `surface` holds cards, inputs, and dialogs. That is the whole of the depth model when Visual effects is Off.

At Standard and Full, one light sits above the window and every surface answers to it:

- **Keys.** Bordered buttons, the Fetch/Pull/Push group, the commit group, and the branch pill have a lit top edge, a shaded lower lip, and a short cast shadow. On individual keys, hover lifts the shadow. A press drops the key 1px and turns the shading inward. A latched toggle (`aria-pressed`) stays shaded inward without moving.
- **Enamel.** Filled buttons carry a gloss over the accent or destructive fill and the same lip and cast shadow. The filled commit group is one enamel key split in two: its halves tint the gloss on hover instead of covering it, and the split line is translucent, so the gloss and lip run unbroken across both halves.
- **Wells.** Inputs, textareas, selects, the search field, the commit box, and segmented tracks are cut into the surface with an inner top shade. The active segment is a raised key inside its well.
- **Panels.** The diff card and commit details cast a soft, long shadow onto the canvas, and the header casts a short one onto the workspace.
- **Plates.** A selected row has a lit rim and a hairline shadow. Its fill stays `selected`.
- **Overlays.** Dialogs, popovers, menus, and tooltips keep `--shadow-overlay`, which gains a contact shadow and a lit top rim.

The whole layer lives in one block of `src/renderer/styles.css`, "Light and shading", gated on `data-visual-effects` and switched off under `forced-colors`. Build depth from its tokens. Do not hand-write a shadow on a component.

Dialogs dim the workspace with a scrim (`rgb(15 23 42 / 0.18)` in light mode and `black / 0.5` in dark mode). Under `forced-colors`, overlays switch to a solid `CanvasText` border because forced colours remove shadows.

### Shadow Vocabulary
- **Overlay** (`--shadow-overlay`): every floating layer. Off uses `0 12px 32px rgb(15 23 42 / 0.14), 0 0 0 1px rgb(15 23 42 / 0.06)` in light mode and `0 12px 32px rgb(0 0 0 / 0.5), 0 0 0 1px rgb(255 255 255 / 0.06)` in dark mode. Standard and Full add a contact shadow and an inset top rim. The 1px ring does the work of a border.
- **Key** (`--shadow-key`, `--shadow-key-hover`, `--shadow-key-pressed`): bordered buttons and the active segment at rest, on hover, and held or latched.
- **Enamel** (`--shadow-enamel`, `--shadow-enamel-pressed`): filled buttons at rest and held.
- **Well** (`--shadow-well`): fields and tracks.
- **Panel** (`--shadow-panel`): the diff card and commit details.
- **Inset indicators** (`inset 0 -2px 0 var(--primary)` and `inset 0 2px 0 …`): active tab underlines and banner top rules. These mark state and do not add elevation.

The shading tokens are built from `--shade-soft`, `--shade`, and `--shade-deep` (the theme's ink at 8, 15, and 24 percent in light mode, black in dark mode) and from `--light-edge` and `--light-sheen` (white). No shadow carries a hue.

### Pointer highlight
At Standard and Full, the pointer highlight stays inside rows, segments, and tabs.

- **Pool** (`--pointer-pool`): a soft, eased pool of light under the pointer. In light mode it brightens the `hover` fill and adds the theme's hue. In dark mode it adds only the hue, because brightening a dark fill would take contrast from muted text. A selected row uses `--pointer-pool-selected`, which has room to brighten in both modes. It fades in over 80ms and out over 260ms.
- **Glint** (`--pointer-glint`): a hovered row catches the light along its top edge, brightest above the pointer.

`src/renderer/pointerHighlight.ts` writes `--pointer-x` and `--pointer-y` on these elements under the pointer, once per frame. It finds them by `--pointer-light: 1`, which the "Light and shading" block sets, so that block is the only list of them. Scrolling under a still pointer moves the light onto whatever is now under it. A file row's hover actions cover the end of its path with a solid fade, so they paint the row's light under that fade (positioned from the shared right edge with `--pointer-x-end`), and the light runs straight across instead of stopping at the actions.

The window close button turns solid red on hover. In dark mode the red darkens slightly to keep its white glyph above 3:1.

### Named Rules
**The One Light Rule.** The light comes from above, everywhere. Highlights sit on top edges, shade sits below, and wells shade from the top inward. Never light a control from the side or from below, and never tint a shadow.

**The Off-Stays-Flat Rule.** Visual effects Off must render exactly as the flat interface does. Every shaded rule sits inside the "Light and shading" layer. A layout must not depend on a shadow to separate two surfaces.

**The Highlight-Costs-Nothing Rule.** The hover light may not lower the contrast of the text under it. A pool may only move a fill away from its text colour: brighter under dark text, never brighter under light text unless the fill has room above the AA floor. The glint stays along the top edge, clear of the text.

**The Overlay-Is-For-Floating Rule.** `--shadow-overlay` belongs to floating layers only. Resting surfaces use the key, well, and panel tokens.

## Shapes

Corners are soft and consistent, built from one base: `--radius` at 8px.
- **4px** (`sm`): segmented items, outline badges, and small inner elements.
- **6px** (`md`): buttons, inputs, list rows, menu items, and the repository tile. This is the workhorse radius.
- **8px** (`lg`): popovers and cards.
- **12px** (`xl`): dialogs.
- **Pill** (`999px`): count badges, status dots, and scrollbar thumbs.

Borders are always 1px. Focus is drawn as a 2px `--ring` outline offset by 2px, and by -2px inside clipped scrollers. Icons come from Lucide at 16px (12px in extra-small controls), with stroke style consistent with the app icon.

## Components

### Buttons
Use fills and neutral shadows for hover and press feedback. Reserve the accent outline for keyboard focus.

Tactile and confident: clearly bounded, quick to respond, and slightly pressed under the pointer.
- **Shape:** gently rounded (6px), 32px tall (24px `xs`, 36px `lg`), with 12px side padding (10px with an icon) and a 6px icon gap.
- **Primary:** a Workbench Blue fill with `primary-foreground` text. Hover goes to 90% opacity when Visual effects is Off. With shading on, hover instead shifts the fill 10% away from the label colour (darker in light mode, lighter in dark mode). Use one primary button per view at most.
- **Outline / Secondary:** a `surface` fill with a 1px `input` edge. Hover uses `hover`, and `aria-pressed` uses `selected`. This is the default for toolbar commands such as Actions, Commit, and Done.
- **Ghost:** no fill and `muted-foreground` text, which turns to `foreground` on a `hover` fill. Used for icon buttons and menu triggers. It stays filled while its menu is open.
- **Destructive:** a red fill used only for confirmed destructive actions.
- **Motion:** a 120ms `--ease-out` transition, and a press scales to 0.98 on fine pointers. With shading on, bordered and filled buttons travel 1px down instead and their shading turns inward. Under reduced motion, the press becomes a 0.92 opacity change with no movement.
- **Disabled:** 50% opacity and no pointer events. When a disabled button needs a reason, wrap it in `TooltipButton` with a `disabledTooltip`.

### Operation popout
An unfinished merge, rebase, cherry-pick or revert shows a floating card at the bottom right of the workspace, 480px wide, on `popover` with `--shadow-overlay`. It never moves the layout under it, and it collapses to a pill that keeps the operation and its conflict count in view. A failure opens it again. Only the icon carries the tone: ochre when the user has to act, green when the operation can continue, red after an error. The card holds a title, one sentence that says what to do next, and the actions, with abort and skip as ghost buttons on the left and one primary, always the next step, on the right. State each fact once, and do not show later steps as locked buttons.

### Button group (sync)
Fetch, Pull, and Push form one outline group with shared 1px internal dividers and a trailing chevron for more options. Pull and Push show ahead and behind counts in muted pill badges. Labels stay the same while an operation runs. With shading on, only the hovered command gets a translucent fill. Pressing it adds an inner shadow and keeps the dividers in place. The menu button keeps its fill while open.

### Segmented control / Tabs
A `muted` track with 2px padding and 6px corners. The active segment sits on `surface` with a 1px `border` ring and `foreground` text, and inactive segments use `muted-foreground`. Tabs reuse the same track. Used for the Changes/History switch and the file layout toggles. With shading on, the track is a well and the active segment is a raised key. Vertical tab lists are navigation, so they stay flat.

### Chips / Badges
Badges are 18px pills with 12px medium tabular numerals. The `secondary` variant (muted fill and muted text) shows counts. The `default` variant (primary fill) marks states such as **Current**. Outline badges switch to 4px corners. File status chips use the fixed status hues. With shading on, each status letter sits on a small enamel badge: its own hue at 14% over `surface`, with a 1px ring of the same hue.

### Inputs / Fields
- **Style:** a `surface` fill with a 1px `input` edge, 6px corners, 32px height, 10px side padding, 13px text, and `muted-foreground` placeholder text. Textareas use the same rules with a 64px minimum height that grows with content.
- **Focus:** a 2px `ring` outline with a 2px offset. The fill does not change.
- **Depth:** with shading on, fields are wells with an inner top shade. A field inside a bordered wrapper, such as the search field or the commit box, leaves the well to the wrapper.
- **Error / Disabled:** `aria-invalid` switches the edge and ring to `destructive`. Disabled fields are shown at 50% opacity.

### List rows
History and file rows are full-width buttons with 6px corners. History rows are 48px tall with two lines, a subject in body text over a caption, and the commit-graph gutter takes at most 40% of the row. The saved Compact row height shows one 28px line instead: the author and SHA move to the tooltip, and return as columns when the list is wide enough. Grouping by day or release adds headings at the same row height: an open group is a ruled line, and a closed group is a `surface` bar whose graph node is a filled square. A folded merge looks the same as a closed group, and keeps its commit row content. Hover uses `hover`, selection uses `selected`, and focus is an inset 2px ring. Long lists are virtualized. With shading on, a selected row is a lit plate and a hovered row shows the pointer highlight.

### Dialogs and overlays
Dialogs use `surface` (`--popover`), 12px corners, 24px padding, and `--shadow-overlay`, and they fade in over 180ms. The header holds a Title, a muted one-line description, and a context line (for example, the repository path with an icon). The footer holds an info note on the left and the confirming button on the right. Popovers use 8px corners and 16px padding, and tooltips use 6px corners, caption text, and a 1px border.

### Navigation (header)
The repository switcher shows a 22px inverted tile (foreground fill, background glyph), the repository name at 15px and weight 600, and a chevron. When the repository is in a repository group, the group name comes first in muted text and takes the tile; it opens the quick switcher on all groups and repositories. The repository name then opens a menu of the group's repositories, and a `status-modified` dot on it means another one has commits to pull. Without a group, the repository name opens the quick switcher. The group is the first part to hide when the header is narrow. A slash separates it from the branch pill, which has a dot, the branch name, an upstream tag, and a chevron. The centre view switch is a segmented control. Window controls sit flush with the right edge.

## Do's and Don'ts

### Do:
- **Do** use the semantic tokens (`--surface`, `--hover`, `--selected`, `--primary`, `--status-*`) so a screen works in all twelve themes and both modes automatically.
- **Do** keep controls at 32px and body text at 13/20, and use the existing `text-*` scale steps.
- **Do** use `hover` for hover and `selected` for selection, and never swap them.
- **Do** use tabular numerals for counts and wrap or truncate with `min-width: 0` and ellipsis rather than fixed widths.
- **Do** give every interactive element the 2px `ring` focus outline and keep it visible under `forced-colors`.
- **Do** keep motion between 120 and 180ms with `--ease-out`, and provide a reduced-motion path for each animation.
- **Do** animate elements out as well as in. Wrap in-flow notices and bars in `MotionCollapse`, floating controls in `MotionPresence`, and conditionally mounted dialogs in `DialogPresence`.
- **Do** use Lucide icons at 16px with a visible label or tooltip.
- **Do** build depth from the shading tokens (`--shadow-key`, `--shadow-well`, `--shadow-panel`), keep it inside the "Light and shading" layer, and check the result with Visual effects Off.

### Don't:
- **Don't** add glowing gradients, neon accents, or a dark-only treatment (the neon dev-tool look). Shading is neutral.
- **Don't** add big rounded marketing cards, illustrations, or decorative colour (the playful SaaS look).
- **Don't** add toolbars packed with unlabeled tiny icons or expose every Git command at once (the enterprise IDE look).
- **Don't** use status hues for anything except repository status.
- **Don't** put `--shadow-overlay` on resting surfaces. They use the key, well, and panel tokens.
- **Don't** uppercase labels or add type sizes outside the scale.
- **Don't** hard-code colours that bypass the theme tokens. They break eleven of the twelve themes.
