# DESIGN.md — Antigravity Lead Codex Console

## Direction: Calm Editorial Studio

A quiet, borderless-first workspace for long coding sessions. Structure comes from tonal elevation and spacing rhythm rather than heavy borders, purple glow frames, or nested card stacks.

## Surfaces & Polarity

### Light (Default)
- `--bg-canvas` / `--bg-rail`: `#f6f7f8` (mist canvas & left directory)
- `--bg-surface` / `--bg-page`: `#ffffff` (elevated working sheet, `12px` radius, `0 1px 3px rgba(15,23,42,0.05), 0 0 0 1px rgba(15,23,42,0.055)`)
- `--bg-subtle`: `#eef0f3` (quiet chips, progress tracks, secondary buttons)
- `--bg-selected`: `#eaecef` (active directory item, borderless)
- Text ladder: `#0f172a` -> `#334155` -> `#64748b` -> `#94a3b8`
- Primary action: `#0f172a` fill / `#ffffff` text (`--action-bg` / `--action-fg`)
- Semantic accent: `#2563eb` (focus rings, links, running state, citations)
- Approval callout: `#fffbeb` soft fill + `#ffffff` elevated command box + `#92400e` heading

### Dark
- `--bg-canvas` / `--bg-rail`: `#111317`
- `--bg-surface` / `--bg-page`: `#171a20` (`12px` radius, `1px` `rgba(226,232,240,0.065)` hairline)
- `--bg-subtle`: `#20242d` · `--bg-selected`: `#252a35`
- Text ladder: `#f1f5f9` -> `#cbd5e1` -> `#8b97aa` -> `#606c80`
- Primary action: `#f1f5f9` fill / `#0f172a` text
- Semantic accent: `#60a5fa`
- Approval callout: `rgba(245,158,11,0.11)` soft fill + `#171a20` command box + `#fcd34d` heading

## Pixel Purple Cat Mascot Contract

The 16x13 pixel purple cat (`plugins/codex-console/ui/cat-pet.js`) is the **sole brand purple signature** in the UI.
- Keep its exact pixel palette (`#9B7BF7`, `#C4B5FD`, `#7C5CE0`, `#F472B6`, `#38BDF8`, `#FBBF24`) untouched.
- Frame `.cat-runway` in a quiet `72x32px` stage inside `.topbar` (`overflow: visible`) so `Meow~` bubbles, `zZz`, and status badges never clip.
- Preserve all live states (`strolling`, `working`, `coding`, `thinking`, `reviewing`, `celebrating`, `blocked`, `sleeping`) and click reactions (`hop`, `happy`, `shake`, `angry`), including `@keyframes tail-wag` and narrow-pane (`<= 640px`) centered idle stabilization.

## Anti-Slop Guardrails (Enforced by `tests/test-wave5-design-guard.mjs`)

- No violet/lavender washes, gradients, or zero-offset glow halos in UI chrome outside the fenced `/* Pixel cat mascot */` block.
- No one-sided vertical accent stripes (`::before`) on rounded cards or rows.
- No `transition: all`; use explicit properties with `--ease-out: cubic-bezier(0.23, 1, 0.32, 1)` and `scale(0.97)` on button `:active`.
- Every numeric metric/counter uses `font-variant-numeric: tabular-nums`.
- Explicit `color-scheme`, `:focus-visible`, custom checkbox styling (`.dup-toggle input[type="checkbox"]`), and Windows dark-mode `<select>` option colors.
