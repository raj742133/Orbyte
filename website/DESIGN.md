---
name: Orbyte Website
description: Marketing site for Orbyte, a Windows AI coding workspace where agents propose and you decide.
colors:
  ground: "#ffffff"
  soft: "#f3f6fb"
  soft-2: "#e6edf8"
  hairline: "#e1e7f0"
  ink: "#0c1424"
  ink-2: "#46506a"
  ink-3: "#5b6680"
  orbit-blue: "#185bc5"
  orbit-blue-deep: "#0f3d8a"
  link-blue: "#1450b0"
  drift-blue: "#2a6fe0"
  drift-violet: "#6a5cff"
  drift-cyan: "#0b8fc0"
typography:
  display:
    fontFamily: "Barlow, system-ui, Segoe UI, Roboto, sans-serif"
    fontSize: "clamp(3rem, 9vw, 6rem)"
    fontWeight: 800
    lineHeight: 0.98
    letterSpacing: "-0.03em"
  headline:
    fontFamily: "Barlow, system-ui, Segoe UI, Roboto, sans-serif"
    fontSize: "clamp(2rem, 4.4vw, 3.25rem)"
    fontWeight: 700
    lineHeight: 1.04
    letterSpacing: "-0.025em"
  statement:
    fontFamily: "Barlow, system-ui, Segoe UI, Roboto, sans-serif"
    fontSize: "clamp(2rem, 5.2vw, 3.9rem)"
    fontWeight: 700
    lineHeight: 1.08
    letterSpacing: "-0.025em"
  title:
    fontFamily: "Barlow, system-ui, Segoe UI, Roboto, sans-serif"
    fontSize: "1.25rem"
    fontWeight: 700
    lineHeight: 1.25
    letterSpacing: "-0.01em"
  lede:
    fontFamily: "Barlow, system-ui, Segoe UI, Roboto, sans-serif"
    fontSize: "clamp(1.15rem, 1.6vw, 1.35rem)"
    fontWeight: 400
    lineHeight: 1.5
  body:
    fontFamily: "Barlow, system-ui, Segoe UI, Roboto, sans-serif"
    fontSize: "1.125rem"
    fontWeight: 400
    lineHeight: 1.6
  label:
    fontFamily: "Barlow, system-ui, Segoe UI, Roboto, sans-serif"
    fontSize: "0.9375rem"
    fontWeight: 600
    lineHeight: 1
  small:
    fontFamily: "Barlow, system-ui, Segoe UI, Roboto, sans-serif"
    fontSize: "0.875rem"
    fontWeight: 400
    lineHeight: 1.5
  note:
    fontFamily: "Barlow, system-ui, Segoe UI, Roboto, sans-serif"
    fontSize: "1rem"
    fontWeight: 400
    lineHeight: 1.5
  copy:
    fontFamily: "Barlow, system-ui, Segoe UI, Roboto, sans-serif"
    fontSize: "1.0625rem"
    fontWeight: 400
    lineHeight: 1.6
  page-title:
    fontFamily: "Barlow, system-ui, Segoe UI, Roboto, sans-serif"
    fontSize: "clamp(2.6rem, 7vw, 4.75rem)"
    fontWeight: 800
    lineHeight: 0.98
    letterSpacing: "-0.03em"
  section-title:
    fontFamily: "Barlow, system-ui, Segoe UI, Roboto, sans-serif"
    fontSize: "clamp(1.75rem, 3vw, 2.25rem)"
    fontWeight: 700
    lineHeight: 1.04
    letterSpacing: "-0.025em"
  mono-small:
    fontFamily: "JetBrains Mono, ui-monospace, Consolas, Menlo, monospace"
    fontSize: "0.8125rem"
    fontWeight: 400
    lineHeight: 1.7
  mono:
    fontFamily: "JetBrains Mono, ui-monospace, Consolas, Menlo, monospace"
    fontSize: "0.9em"
    fontWeight: 400
    lineHeight: 1.7
rounded:
  sm: "6px"
  xs: "8px"
  md: "10px"
  lg: "14px"
  xl: "16px"
  panel: "28px"
  window: "12px"
  pill: "999px"
spacing:
  xs: "8px"
  sm: "12px"
  md: "18px"
  lg: "24px"
  xl: "48px"
  bar: "64px"
components:
  button-dark:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.ground}"
    typography: "{typography.label}"
    rounded: "{rounded.pill}"
    height: "50px"
    padding: "0 24px"
  button-soft:
    backgroundColor: "{colors.soft}"
    textColor: "{colors.ink}"
    typography: "{typography.label}"
    rounded: "{rounded.pill}"
    height: "50px"
    padding: "0 24px"
  button-soft-hover:
    backgroundColor: "{colors.soft-2}"
  button-sm:
    height: "40px"
    padding: "0 18px"
  tab:
    backgroundColor: "{colors.soft}"
    textColor: "{colors.ink-2}"
    rounded: "{rounded.pill}"
    height: "38px"
    padding: "0 18px"
  tab-selected:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.ground}"
  swatch-chip:
    backgroundColor: "{colors.ground}"
    textColor: "{colors.ink}"
    rounded: "{rounded.pill}"
    height: "40px"
    padding: "0 16px 0 10px"
  cta-panel:
    backgroundColor: "{colors.soft}"
    rounded: "{rounded.panel}"
    padding: "88px 80px"
  facts-card:
    backgroundColor: "{colors.ground}"
    rounded: "{rounded.xl}"
    padding: "16px 22px"
  code-block:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.soft-2}"
    typography: "{typography.mono}"
    rounded: "{rounded.lg}"
    padding: "18px 20px"
  checksum-code:
    backgroundColor: "{colors.ground}"
    textColor: "{colors.ink-2}"
    rounded: "{rounded.md}"
    padding: "8px 12px"
  copy-button:
    backgroundColor: "{colors.ground}"
    textColor: "{colors.ink}"
    rounded: "{rounded.pill}"
    height: "34px"
    padding: "0 14px"
  release-tag:
    backgroundColor: "{colors.soft}"
    textColor: "{colors.ink-2}"
    rounded: "{rounded.pill}"
    padding: "4px 12px"
---

# Design System: Orbyte Website

> Status: first version. It deliberately follows the Drift marketing structure (white ground, black pills, hairlines, one gradient word, announcement bar, tour stage, scroll-lit statement, alternating feature rows, closing panel). The user has said a restyle from their own design reels is expected later. Parts most likely to change are marked **[likely to change]**.

## Overview

**Creative North Star: "The Orbit Chart"**

A pale technical chart on which one blue planet and its orbit are the only drawn things. The page is a calm white field, divided by hairlines, with real product screenshots as the evidence. Colour is rationed: ink for text and actions, Orbyte blue for emphasis, and a blue-violet-cyan gradient reserved for a single word and the hero's orbiting dashes. The site follows Drift's structure; the identity layer (blue, Barlow, the orbit canvas) is Orbyte's own.

Voice of the surface is plain and concrete, matching the product line "Agents propose. You decide." Nothing decorative is drawn that is not the product, the logo's orbit, or a rule line. The product's own UI avoids heavy gradients and glow, so the site keeps its gradient to one animated word and does not extend it to cards, panels or buttons.

**Key Characteristics:**
- White ground, hairline `#e1e7f0` section dividers, no card shadows except around product windows.
- Black (ink) pill buttons; soft-blue pills for secondary actions.
- Barlow 800 display at tight tracking; JetBrains Mono only for code, hashes and key caps.
- Product screenshots in a "window" frame (12px radius, layered shadow) carry the proof.
- Motion is reveal and cross-fade only, all gated by `prefers-reduced-motion`.

## Colors

A cool, bluish-neutral white palette with a single saturated blue and a three-stop gradient used sparingly.

### Primary
- **Orbit Blue** (#185bc5): brand colour, focus ring, the highlighted words in the statement ("propose", "decide."), logo tile. Deep variant **Orbit Blue Deep** (#0f3d8a) is defined but not used in any component yet.
- **Link Blue** (#1450b0): inline links only; slightly darker than Orbit Blue for text contrast.

### Secondary (gradient stops)
- **Drift Blue** (#2a6fe0), **Drift Violet** (#6a5cff), **Drift Cyan** (#0b8fc0, darkened from #12a9d8 so the gradient word keeps 3:1 against white): the `--grad` stops for the gradient headline word. The hero canvas dashes use a lighter palette (#2a6fe0, #185bc5, #6a5cff, #12a9d8, #8fb0f2, #b7c9f5) because they are decorative. The active tour tab shows its progress as a lighter fill sweeping across the ink pill.

### Neutral
- **Ground** (#ffffff): page background, nav, chip fill.
- **Soft** (#f3f6fb) and **Soft 2** (#e6edf8): announcement bar, secondary buttons, tabs, CTA panel, hover fill.
- **Hairline** (#e1e7f0): every divider and quiet border.
- **Ink** (#0c1424): text, dark buttons, selected tab, code block ground.
- **Ink 2** (#46506a) and **Ink 3** (#5b6680): secondary and tertiary text (ledes, captions, muted copy).

### Named Rules
**The One Gradient Rule.** The gradient appears on one word per page headline (animated `shift`, 9s) and in the hero canvas dashes. It does not fill buttons, panels, borders or backgrounds.
**The Ink Action Rule.** The primary action is always an ink pill; blue is for emphasis and focus, never for the main button.

## Typography

**Display / Body Font:** Barlow (400, 500, 600, 700, 800, self-hosted latin woff2, `system-ui` fallback). A condensed-leaning grotesque that gives the headlines weight at tight tracking.
**Mono Font:** JetBrains Mono (variable 100-800, self-hosted) for code, hashes, commands and key caps.

### Hierarchy
- **Display** (800, clamp 3rem-6rem, 0.98, -0.03em): home hero h1 only; the inner-page h1 drops to clamp 2.6-4.75rem.
- **Headline** (700, clamp 2rem-3.25rem, 1.04, -0.025em): section h2; group headings in inner pages scale to clamp 1.75-2.25rem.
- **Statement** (700, clamp 2rem-3.9rem, 1.08, -0.025em): the word-reveal paragraph, centred block up to 1000px.
- **Title** (700, 1.25rem, 1.25): h3, step titles, brand name.
- **Lede** (400, clamp 1.15-1.35rem, 1.5, Ink 2): the paragraph under each headline.
- **Body** (400, 1.125rem, 1.6, max 65ch; 1.0625rem under 520px).
- **Label** (600, 0.9375rem): buttons, tabs, chips, captions use 0.9375rem at 400.
- **Mono** (0.9em inline; 0.9rem/1.7 in the code block; 0.8125rem in the checksum).

## Layout

Single column container `.wrap`: `min(1120px, 100% - 48px)` centred; the tour stage widens to `min(1200px, 100% - 32px)`. Sticky header 64px tall (`--bar`), translucent white with blur, border appears after 8px scroll. Section rhythm is fluid with `clamp()`, 60-170px vertical padding, separated by 1px hairlines rather than background changes.

Feature rows: two-column grid 5fr copy / 7fr media, every other row flipped (`.flip`, 7fr/5fr, copy order swapped), gap clamp 32-88px, centred vertically. Inner pages use a 4fr / 8fr "group" grid (heading left, definition rows right) and a 3fr / 9fr release grid. Breakpoints: 860px (all grids collapse to one column, nav becomes a drop-down with a 44px menu button) and 520px (smaller body, full-width stacked buttons with the download button first, tighter tabs). Base spacing steps seen: 8, 12, 18, 24, with large section padding by clamp.

## Elevation & Depth

Flat, with tonal layering (white / soft / soft-2) and hairlines. Depth is reserved for the product window and the primary button's hover lift.

**Shadow Vocabulary**
- **Window** (`0 0 0 1px rgb(12 20 36 / 0.08), 0 2px 4px rgb(12 20 36 / 0.04), 0 24px 48px -20px rgb(12 20 36 / 0.32)`): every screenshot frame (`.win`).
- **Button lift** (`0 12px 24px -12px rgb(12 20 36 / 0.6)` with `translateY(-2px)`): dark button hover only.
- **Mark glow** (`0 10px 24px -10px rgb(24 91 197 / 0.6)`): the 64px logo tile in the hero.

### Named Rules
**The Window-Only Shadow Rule.** Shadows belong to screenshots and the lifted main button. Cards, panels and chips are bordered, not shadowed.

## Shapes

Pills (999px) for every interactive control, tag and chip; 12px for product windows; 14-16px for code blocks and the facts card; 10px for the checksum code; 28px for the closing CTA panel; 8px on the brand tile. Media reveals clip to a 14px round inset. Focus ring is 2px Orbit Blue, 3px offset, 6px radius.

## Components

### Buttons
Pill, 50px tall (40px `btn-sm`), 600 weight, 18px inline SVG icon with 10px gap. **Dark**: ink fill, white text; hover lifts 2px with shadow. **Soft**: Soft fill, ink text; hover to Soft 2. Active scales to 0.97. Transitions use `--ease` (cubic-bezier 0.16, 1, 0.3, 1).

### Announcement bar and header
Soft-fill 44px bar with a dismiss button (dismissed per version via localStorage, `no-announce` class). Header: logo tile + wordmark left, nav links as pills (hover/current fill Soft), small dark Download button. **[likely to change]**

### Hero orbit field (signature)
A `<canvas>` behind the centred headline: 280-1100 short rounded dashes (6-16px long, 1.8-3.2px stroke) orbiting on a slightly tilted (-0.14 rad) elliptical annulus, coloured from the blue-violet-cyan palette. Dashes fade out behind the headline block, are pushed up to 44px away from the pointer within 150px, grow in over 1.6s, pause offscreen/hidden, and render as a still frame under reduced motion. **[likely to change]**

### Tour stage with tab pills (signature)
A window-framed stack of six screenshots (1400:875) cross-faded by opacity (0.7s). Below it, a row of pill tabs (`role=tablist`); the selected tab turns ink and shows a 3px cyan progress bar that fills over `--tour` (3.4s) before advancing. Autoplay stops when paused or still; the caption under the stage swaps per tab. **[likely to change]**

### Word-reveal statement (signature)
A large centred paragraph where each word starts at 0.16 opacity and lights up as the section scrolls through the viewport; two words are Orbit Blue. Static at full opacity under reduced motion or `?static=1`. **[likely to change]**

### Feature rows with media reveal
Alternating copy/media grid. Copy children fade up 18px with staggered `--d` delays (0.08s steps); the media figure reveals with a `clip-path: inset(10% 5% 0 5% round 14px)` to `inset(0 round 14px)` over 1s. Each row ends in a bold "About X" arrow link. **[likely to change]**

### Look picker
Pill chips (40px, colour dot + label) that switch which of six theme screenshots is shown (opacity 0.5s). Pressed chip gets an ink border and Soft fill. Dots are the real accent colours of each theme.

### Closing CTA panel and checksum row
Soft panel, 28px radius, hairline border, centred headline, lede, two buttons. Below: a `hash` row with the SHA-256 in a bordered white mono code chip and a small pill Copy button, then a muted SmartScreen note.

### Dark code block
`pre.cmd`: ink background, Soft 2 text, mono 0.9rem/1.7, 14px radius, horizontal scroll. Used for the source clone commands on the download page.

### Inner-page patterns
Definition rows (`dl.rows`, hairline-separated, bold term / secondary-colour description); a bordered "facts" card around them; numbered steps with 44px ink circle counters; release entries with a pill version tag. **[likely to change]**

### Key caps
`kbd`: mono 0.82em, Soft fill, hairline border with a 2px bottom edge, 6px radius.

## Do's and Don'ts

### Do:
- **Do** keep the main action an ink (`#0c1424`) pill, 50px tall, with Soft pill as the secondary.
- **Do** separate sections with 1px `#e1e7f0` hairlines on the white ground.
- **Do** frame every product screenshot in the `.win` window shadow and pair it with an honest caption (scripted demo content is labelled as such).
- **Do** gate every reveal, cross-fade, gradient shift and canvas animation behind `prefers-reduced-motion` and keep content visible without JS (`.js` class scoping).
- **Do** use Ink 3 (#5b6680) as the lightest text colour on white; it is the contrast floor.
- **Do** keep copy plain and concrete, and claim only what PRODUCT.md supports (Windows only, unsigned, no pricing, no licence claim).

### Don't:
- **Don't** spread the gradient beyond one headline word and the hero dashes.
- **Don't** add shadows to cards, chips or panels; use a border.
- **Don't** introduce a second display face or system-font headlines; Barlow carries all headings, mono only for code.
- **Don't** add icons as glyph characters; the only icons are inline stroked SVG (download arrow, menu).
- **Don't** animate layout properties; reveals use opacity, transform, clip-path only.

## Not canonized

Drift-lineage devices carried in this first version and expected to be replaced in the reel restyle: the gradient-word animation, the announcement bar, and the hero dash field. Inline `style=` overrides in pages (button row alignment, margins) are build drift, not system rules. `--brand-d` (Orbit Blue Deep) is defined but unused.
