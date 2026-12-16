# Token Lab Design System

Canonical UI design reference for Token Lab (`public/style.css`, `public/index.html`, `public/app.js`, `public/experiments.js`). Follow this document for all new UI components, toolbars, modals, badges, and copy.

---

## 1. Visual Direction & Principles

- **Dark technical instrument**: Dense, calm, high-contrast telemetry dashboard built on obsidian surfaces (`#0b0e11` / `#13181c`), hairline borders (`#252f36`), and a single restrained mint accent (`#8fe8ad`).
- **Tinted emphasis over solid slabs**: In toolbars, headers, nav bars, and drawers, highlight primary or active actions using a translucent mint fill (`rgba(143, 232, 173, 0.08–0.14)`), a soft accent border (`rgba(143, 232, 173, 0.35–0.45)`), and `--accent` text — not loud solid bright fills.
- **Scale parity within a row**: Controls sitting side-by-side in a toolbar (pills, filters, action buttons) must share the same height, vertical density, font family, and border radius.
- **No emojis**: Never use Unicode emojis or pictographs in UI labels, headings, options, tooltips, or documentation unless explicitly requested.

---

## 2. Color Tokens

Defined on `:root` in `public/style.css` (`color-scheme: dark`):

| Token          | Value                       | Role                                                                              |
| -------------- | --------------------------- | --------------------------------------------------------------------------------- |
| `--bg`         | `#0b0e11`                   | Canvas background, inset inputs, code/diff wells, `.mini-btn` / `.cap-pill` fill  |
| `--panel`      | `#13181c`                   | Primary cards, panels, dialogs, slide-over drawer, default form controls          |
| `--panel-2`    | `#181f24`                   | Elevated popovers, active segment fill, hover states                              |
| `--border`     | `#252f36`                   | Default 1px structural borders, table row rules                                   |
| `--border-hi`  | `#34434e`                   | Interactive borders (`.mini-btn`, popovers, dialogs, hover emphasis)              |
| `--text`       | `#ebf1f2`                   | Primary copy, numeric values, active headings                                     |
| `--muted`      | `#8b9da6`                   | Secondary copy, labels, subtitles, table headers, timestamps                      |
| `--accent`     | `#8fe8ad`                   | Primary brand mint: active states, pass/positive deltas, live status, focus rings |
| `--accent-dim` | `rgba(143, 232, 173, 0.14)` | Tinted accent surface for active/selected pills and buttons                       |
| `--blue`       | `#7ab0e4`                   | Secondary series, informational tags, default pill badges, diff hunks             |
| `--cached`     | `#49657b`                   | Cached token chart segments                                                       |
| `--purple`     | `#bda2ea`                   | Codex provider badge, Playwright script chips (`.pw-chip`)                        |
| `--amber`      | `#e7c079`                   | Warnings, model switches, top-cost prompt highlight, diff file headers            |
| `--coral`      | `#f39a85`                   | Errors, fail badges, negative deltas, deletions, destructive hover states         |

### Translucent Surface Patterns

Use these rgba tints consistently rather than inventing new shades:

- Subtle accent tint (live pill, active session pill, `.ide-btn.primary-link`, `.mini-btn.accent`): `background: rgba(143, 232, 173, 0.08–0.10); border-color: rgba(143, 232, 173, 0.35–0.42); color: var(--accent);`
- Hover accent tint: `background: rgba(143, 232, 173, 0.14–0.16); border-color: var(--accent);`
- Semantic pill fills: `0.12–0.14` alpha of the semantic token (`--accent`, `--blue`, `--purple`, `--amber`, `--coral`) with the solid token as text color.

---

## 3. Typography

| Token / Usage    | Stack / Spec                                                                   | Where Used                                                                 |
| ---------------- | ------------------------------------------------------------------------------ | -------------------------------------------------------------------------- |
| `--font-display` | `'Avenir Next', 'SF Pro Display', 'Segoe UI', system-ui, sans-serif`           | Body (`14px/1.5`), headings, prose, inputs                                 |
| `--font-mono`    | `'SF Mono', 'JetBrains Mono', ui-monospace, 'Cascadia Mono', Menlo, monospace` | Eyebrows, KPIs, labels, toolbars, `.mini-btn`, badges, tables, diffs, code |

### Type Scale

- **Page title (`h1`)**: `700 38px/1.02 var(--font-display)`, `letter-spacing: -1.6px` (`30px` on `<=720px`)
- **Eyebrow (`.eyebrow`)**: `600 10.5px/1 var(--font-mono)`, `letter-spacing: 2.2px`, uppercase, `--accent`
- **Panel title (`h2`)**: `600 15.5px/1.25 var(--font-display)`, `letter-spacing: -0.2px`
- **Section title (`h3`)**: `600 13px/1.3 var(--font-display)` (drawer/arena sub-headers: `600 11.5px/1.2 var(--font-mono)`, uppercase, `letter-spacing: 0.6–0.7px`, `--muted`)
- **KPI value (`.metric .value`)**: `700 28px/1.05 var(--font-mono)`, `letter-spacing: -1px`, `font-variant-numeric: tabular-nums`
- **Form/filter labels (`label`, `.filter-field`)**: `500 11px/1.2 var(--font-mono)`, uppercase, `letter-spacing: 0.6px`, `--muted`
- **Table headers (`th`)**: `500 10px/1.2 var(--font-mono)`, uppercase, `letter-spacing: 0.55px`, `--muted`
- **Compact controls (`.mini-btn`)**: `500 11px/1.2 var(--font-mono)`
- **Metadata / captions (`small`, `.muted`, `.panel-sub`)**: `12px`, `--muted`

Always use `font-variant-numeric: tabular-nums` (via `.mono`, tables, or KPI classes) for numbers that align or update live.

---

## 4. Surfaces, Borders & Elevation

- **Canvas (`body`)**: `--bg` with subtle mint/blue corner radial glows and a `24px × 24px` dot grid (`rgba(235, 241, 242, 0.045)`).
- **Panels & KPI cards (`.panel`, `.metric`)**: `background: var(--panel); border: 1px solid var(--border); border-radius: 10px; padding: 16px 18px; box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.035);`
- **Nested wells (`.work-box`, `.replay-step`, `.exp-judge-box`, `.diff-box`)**: `background: var(--bg); border: 1px solid var(--border); border-radius: 8px;`
- **Popovers & HUD (`.combo-popover`, `.hud`)**: `border: 1px solid var(--border-hi); border-radius: 9px; box-shadow: 0 12px 32px rgba(0, 0, 0, 0.55);`
- **Dialogs (`dialog`)**: `border: 1px solid var(--border-hi); border-radius: 12px; background: var(--panel); padding: 24px; box-shadow: 0 24px 60px rgba(0, 0, 0, 0.65);` with dimmed `blur(3px)` backdrop.

### Radius Scale

- `4px`: inline `.pill-badge`, `.setting-chip`, `.branch-pill`, `.insight-tag`
- `5px`: `.cap-pill`, `.delta`, `.seg button`
- `6px`: `.mini-btn`, `button.sm`, `.file-chip`, `.callout-pill`
- `7px`: standard `button`, `input`, `select`, `.seg`, `.tick`, `.ide-btn`
- `8–10px`: cards, nested wells, `.panel`, `.metric`
- `12px`: `<dialog>` modals
- `999px`: `.live-pill`, `.active-session-btn`, `.chip`, progress tracks

---

## 5. Buttons & Interactive Controls

Every button must use an existing class suited to its container. Never mix full-size sans-serif `button.primary` with compact monospace `.mini-btn` / `.cap-pill` controls in the same row.

| Class                                | Appearance                                                                                                                                        | Allowed Context                                                                                     |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `.mini-btn`                          | `11px` mono, `4px 8px` padding, `6px` radius, `--bg` fill, `--border-hi` border                                                                   | Panel toolbars (`.exp-presets`), inline table actions, modal step actions, preset chips             |
| `.mini-btn.accent`                   | Same geometry as `.mini-btn` with translucent mint fill (`rgba(143, 232, 173, 0.10)`), mint border (`rgba(143, 232, 173, 0.42)`), `--accent` text | Highlighted primary action inside a compact toolbar (e.g., `Replay PR / Branch`, `Run Full Battle`) |
| `.mini-btn.active`                   | `--accent` border, `--accent-dim` fill, `--accent` text                                                                                           | Selected toggle/tab/rating state inside a compact toolbar                                           |
| `.mini-btn.danger`                   | Same as `.mini-btn`; hover turns border and text `--coral`                                                                                        | Destructive toolbar actions (`Stop`, `Delete`, remove row)                                          |
| `button` (default)                   | `14px` display, `7px 11px` padding, `7px` radius, `--panel` fill, `--border`                                                                      | Header controls (`Refresh logs`), modal `Cancel` buttons                                            |
| `button.primary`                     | Same geometry as default `button`, solid `--accent` fill, `#0e1e15` text, `font-weight: 600`                                                      | **Modal footer submit buttons only** (inside `dialog .actions`, paired with default `Cancel`)       |
| `button.ghost.sm`                    | Transparent background, `--border`, `4px 9px` padding, `12px`                                                                                     | Low-emphasis inline triggers (`Show all`, `Overview`, `Close`)                                      |
| `.ide-btn` / `.ide-btn.primary-link` | `11.5px` mono, `6px 11px` padding, `7px` radius                                                                                                   | Session X-Ray drawer quick actions (`Open repo`, `Copy resume cmd`)                                 |
| `.seg button`                        | Segmented toggle inside `var(--bg)` track; `.active` uses `--panel-2` + `--accent`                                                                | View/mode switches (`Calendar` / `Hour × Day`, `Per event` / `Cumulative`)                          |
| `nav button`                         | Borderless top-level tab with `2px` bottom indicator (`--accent` when `.active`)                                                                  | Main navigation bar only                                                                            |

### Focus & Disabled States

- Focus ring: `outline: 2px solid var(--accent); outline-offset: 2px;` on `:focus-visible`.
- Hover border transitions to `--accent` (or `--coral` for `.danger`) in `0.15s ease`.

---

## 6. Badges, Pills & Status Indicators

- **`.cap-pill` (`.ok` / `.miss`)**: CLI capability status in panel toolbars (`10.5px` mono, `3px 7px`, `5px` radius).
- **`.pill-badge`**: Inline status/category badge (`11px` mono, `2px 7px`, `4px` radius). Variants: default (`--blue`), `.copilot` / pass (`--accent`), `.codex` (`--purple`), `.warn` (`--amber`), `.fail` (`--coral`), `.running` (`--accent`).
- **`.live-pill` / `.active-session-btn`**: `999px` pill with a `6–7px` circular status dot.
- **`.chip`**: Active filter chip with dismiss `×`; `.chip.clear` for `Clear all`.
- **`.setting-chip`**: Compact `10px` mono metadata tag inside experiment variant cells.

---

## 7. Icons & Symbols Policy

- **Never use emojis** in buttons, headings, dropdowns, badges, empty states, or docs unless the user explicitly asks for them.
- **Minimal monochrome typographic glyphs** are permitted where they clarify structure or state without visual clutter:
  - Status / checks: `✓`, `×`, `✕`
  - Navigation / external links / flow: `→`, `←`, `↗`, `▾`
  - Separators / empty values: `·`, `—`
  - Manual numeric ratings: `★`
  - Keyboard / git shortcuts in X-Ray drawer: `⌘`, `⎇`
- Plain concise text is the default for action buttons (e.g., `Replay PR / Branch`, `+ New A/B Experiment`, `Synthesize Blind Spec`, `Export HTML`, `Run Full Battle`).

---

## 8. Layout & Responsiveness

- **Container**: `main` max-width `1920px` (fills laptop and 1080p screens edge-to-edge), centered, `24px 24px 44px` padding (`18px 14px 32px` at `<=720px`).
- **Grids**:
  - `.grid`: 4-column KPI strip (`2` columns `<=1020px`, `1` column `<=440px`).
  - `.split`: `1.45fr 1fr` main chart + breakdown (`1fr` `<=1020px`).
  - `.exp-grid-2` / `.exp-grid-3` / `.arena-2col`: multi-column form and comparison grids collapsing to `1fr` at `<=1020px`.
- **Drawer**: Right slide-over (`width: min(700px, 96vw)`) for Session X-Ray and Run Inspector.
- **Reduced motion**: `@media (prefers-reduced-motion: reduce)` disables all animations and transitions globally.

---

## 9. Checklist for New UI Work

1. Reuse existing CSS custom properties from `:root` — do not hardcode arbitrary new colors or fonts.
2. Match control height and font (`--font-mono` vs `--font-display`) to sibling controls in the same row.
3. Use `.mini-btn.accent` for highlighted toolbar actions; reserve `button.primary` strictly for `<dialog>` footer submit buttons.
4. Keep all labels emoji-free and concise.
5. Verify hover, `:focus-visible`, disabled, and mobile (`<=1020px`, `<=720px`) states.
