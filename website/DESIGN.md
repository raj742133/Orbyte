---
name: Orbyte Website
description: Marketing site for Orbyte, a Windows AI coding workspace where nothing an agent writes lands until you say so, told as a dawn seen from orbit.
colors:
  night: "#04060c"
  night-2: "#0b1226"
  cobalt: "#0f35a8"
  cobalt-hi: "#2a6bff"
  sky: "#b9cffb"
  sun: "#ffb27a"
  day: "#fbf7f4"
  ink: "#0a0f1c"
  on-dark: "#eef2ff"
  on-dark-2: "#aab5d8"
  on-dark-3: "#8a96bb"
  on-cobalt-2: "#cddaff"
  on-sky-2: "#26365f"
  on-day-2: "#3d4258"
typography:
  display:
    fontFamily: "Big Shoulders Display, Arial Narrow, Impact, sans-serif"
    fontSize: "clamp(3.4rem, 15vw, 6rem)"
    fontWeight: 900
    lineHeight: 0.86
    letterSpacing: "0.005em"
  headline:
    fontFamily: "Big Shoulders Display, Arial Narrow, Impact, sans-serif"
    fontSize: "clamp(2.6rem, 7vw, 5rem)"
    fontWeight: 900
    lineHeight: 0.9
    letterSpacing: "0.005em"
  statement:
    fontFamily: "Big Shoulders Display, Arial Narrow, Impact, sans-serif"
    fontSize: "clamp(2rem, 6.4vw, 4.6rem)"
    fontWeight: 800
    lineHeight: 0.98
    letterSpacing: "0.005em"
  title:
    fontFamily: "Big Shoulders Display, Arial Narrow, Impact, sans-serif"
    fontSize: "clamp(1.9rem, 3.6vw, 2.75rem)"
    fontWeight: 800
    lineHeight: 0.95
    letterSpacing: "0.01em"
  stat:
    fontFamily: "Big Shoulders Stencil, Arial Narrow, Impact, sans-serif"
    fontSize: "clamp(3.4rem, 8vw, 6.5rem)"
    fontWeight: 800
    lineHeight: 0.9
  cue:
    fontFamily: "Big Shoulders Stencil, Arial Narrow, Impact, sans-serif"
    fontSize: "0.8rem"
    fontWeight: 800
    lineHeight: 1
    letterSpacing: "0.18em"
  lede:
    fontFamily: "Hanken Grotesk, system-ui, Segoe UI, Roboto, sans-serif"
    fontSize: "clamp(1.15rem, 1.5vw, 1.3rem)"
    fontWeight: 400
    lineHeight: 1.5
  body:
    fontFamily: "Hanken Grotesk, system-ui, Segoe UI, Roboto, sans-serif"
    fontSize: "1.0625rem"
    fontWeight: 400
    lineHeight: 1.65
  label:
    fontFamily: "Hanken Grotesk, system-ui, Segoe UI, Roboto, sans-serif"
    fontSize: "0.9375rem"
    fontWeight: 700
    lineHeight: 1
  mono:
    fontFamily: "JetBrains Mono, ui-monospace, Consolas, Menlo, monospace"
    fontSize: "0.9em"
    fontWeight: 400
    lineHeight: 1.7
rounded:
  sm: "6px"
  md: "14px"
  lg: "24px"
  xl: "28px"
  pill: "999px"
spacing:
  xs: "8px"
  sm: "12px"
  md: "24px"
  lg: "48px"
  xl: "clamp(110px, 16vw, 210px)"
components:
  button-primary:
    backgroundColor: "{colors.ink}"
    textColor: "#ffffff"
    typography: "{typography.label}"
    rounded: "{rounded.pill}"
    padding: "0 26px"
    height: "50px"
  button-light:
    backgroundColor: "#ffffff"
    textColor: "{colors.ink}"
    typography: "{typography.label}"
    rounded: "{rounded.pill}"
    padding: "0 26px"
    height: "50px"
  button-soft:
    backgroundColor: "{colors.night}"
    textColor: "{colors.on-dark}"
    rounded: "{rounded.pill}"
    padding: "0 26px"
    height: "50px"
  tab:
    backgroundColor: "{colors.night-2}"
    textColor: "{colors.on-dark-2}"
    typography: "{typography.label}"
    rounded: "{rounded.pill}"
    padding: "0 18px"
    height: "40px"
  tab-active:
    backgroundColor: "#ffffff"
    textColor: "{colors.ink}"
  slab:
    backgroundColor: "{colors.ink}"
    rounded: "{rounded.md}"
  feature-card:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.on-dark}"
    rounded: "{rounded.xl}"
    padding: "52px"
  notyet-card:
    backgroundColor: "#ffffff"
    textColor: "{colors.ink}"
    rounded: "{rounded.lg}"
    padding: "44px"
  release-tag:
    backgroundColor: "{colors.sun}"
    textColor: "{colors.ink}"
    typography: "{typography.cue}"
    rounded: "{rounded.pill}"
    padding: "4px 12px"
---

# Design System: Orbyte Website

## Overview

**Creative North Star: "The Dawn From Orbit"**

The site is the view from orbit as day breaks. It opens in depthless night around a glowing ring, then turns cobalt, sky and warm white as the visitor scrolls, one horizon band per stage of the product: agents propose in the dark, you review, you approve, it ships. The decision is the sunrise. Headlines are tall condensed capitals, labels are stenciled like cues on a lighting plot, and the real app appears only as glowing glass slabs.

It refuses two things. It is not the old white, Barlow-set, black-pill product page, and it is not the black-and-neon "AI IDE" page: here the light arrives, and the page ends in daylight. Colour changes by band, never inside a band: bands meet at one soft gradient seam and are otherwise flat or lit by a single radial glow.

**Key Characteristics:**
- Four horizon bands in a fixed order: night, cobalt, sky, day.
- Tall condensed all-caps display type; stencil caps only for cues and numbers.
- Real app screenshots as glowing slabs, never mock UI.
- Film grain over every page on fine pointers; light, not decoration, as the motion theme (orb, rays, spotlight).
- Sunrise gold (sun) is the single accent; it carries links, focus, the lit word and the primary glow.

## Colors

A night palette that dawns: near-black blue, a deepened brand cobalt, a pale sky blue, and warm white, with one sunrise-gold accent.

### Primary
- **Dawn Cobalt** (#0f35a8): the cobalt band ground; its glow rises from below in rgb(70 130 255 / 0.65). Bright variant **Signal Blue** (#2a6bff) is used in the Orb, the StarBorder trail and the slab glow, never as text on light.
- **Sunrise Gold** (#ffb27a): the one accent. Links, focus ring, selection, the lit word "decide", the release tag, step numerals, rail and link hovers.

### Secondary
- **Sky Band** (#b9cffb): the sky band ground, lit from its top by rgb(255 255 255 / 0.6).

### Neutral
- **Depthless Night** (#04060c): page, body and footer ground. **Night Two** (#0b1226) is a secondary dark.
- **Warm Day** (#fbf7f4): the day band ground. **Ink** (#0a0f1c): text on sky and day, and the dark ground of slabs and feature cards.
- Text steps on dark: **#eef2ff** primary, **#aab5d8** secondary, **#8a96bb** tertiary. Per band: **#cddaff** on cobalt, **#26365f** on rose, **#3d4258** on day.

### Named Rules
**The One Seam Rule.** Each band starts with exactly one gradient seam (up to 420px tall) fading from the previous band's colour, and carries at most one radial glow. No other gradient fills a surface.

**The Solid Text Rule.** Text is always a solid colour. Gradient or clipped-gradient lettering is not used; the lit word "decide" is plain Sunrise Gold.

**The Band Contrast Rule.** Text colour is chosen per band from the matching on-band step; dark-band greys never appear on sky or day.

## Typography

**Display Font:** Big Shoulders Display (variable 100-900, Arial Narrow and Impact fallback). **Stencil Font:** Big Shoulders Stencil 800. **Body Font:** Hanken Grotesk (variable, system-ui fallback). **Mono Font:** JetBrains Mono.

Display is tall, tight and uppercase; the stencil face is held back for things that behave like cues and counters; Hanken carries every sentence.

### Hierarchy
- **Display** (900, clamp 3.4rem to 6rem, 0.86): the hero headline only, one line per clause.
- **Headline** (900, clamp 2.6rem to 5rem, 0.9): h1 and h2 of band and page openers.
- **Statement** (800, clamp 2rem to 4.6rem, 0.98): the ScrollReveal sentence in the cobalt band.
- **Title** (800, clamp 1.9rem to 2.75rem, 0.95): h3, feature card titles.
- **Stat** (Stencil 800, clamp 3.4rem to 6.5rem): the four verified proof numbers.
- **Cue** (Stencil 800, 0.8rem, 0.18em tracking, vertical): the rail labels NIGHT, COBALT, SKY, DAY; also the release tag and step numerals.
- **Lede / Body** (Hanken 400, 1.15 to 1.3rem / 1.0625rem, 1.5 / 1.65): reading text, max 62ch.
- **Label** (Hanken 700, 0.9375rem): buttons, tabs, swatches.
- **Mono** (JetBrains 0.9em): code, checksum, commands, kbd.

## Layout

A single centred wrap of min(1180px, 100% - 48px); the app stage widens to 1220px. Vertical rhythm is generous and fluid: band padding clamp(110px, 16vw, 210px) at the top, and the stage slab overlaps the hero by up to 110px so its top edge peeks at the fold. Feature cards are a 5fr / 7fr copy-and-media grid; inner pages use 4fr / 8fr (groups) and 3fr / 9fr (releases) with definition-list rows split 3fr / 7fr; proof is four equal columns. Breakpoints: 900px collapses grids to one column, hides the cue rail and the grain; 520px stacks hero actions and shrinks tabs. The first viewport is full-height (100svh).

## Elevation & Depth

Depth is light, not shadow: elements glow. Slabs rest on a hairline ring plus a coloured bloom and a deep drop, and a layer lifts only by getting brighter. There are no hard offset shadows.

**Shadow Vocabulary**
- **Slab glow** (`0 0 0 1px rgb(255 255 255 / 0.1), 0 0 90px -12px rgb(42 107 255 / 0.4), 0 44px 80px -34px #000`): app screenshots on night.
- **Sun slab glow** (`0 0 0 1px rgb(255 255 255 / 0.1), 0 0 70px -16px rgb(255 178 122 / 0.35)`): slabs inside feature cards.
- **Card lift** (`0 0 0 1px rgb(255 255 255 / 0.08), 0 30px 70px -30px rgb(10 25 80 / 0.7)`): ScrollStack cards on the sky band.
- **Button lift** (`0 14px 30px -12px rgb(255 178 122 / 0.6)`): light button hover.

### Named Rules
**The Light Not Shadow Rule.** Elevation is a coloured bloom or a ring. A black offset shadow under a bright surface is never used.

## Shapes

Soft and round at the edges, hard-edged in type. Pills (999px) for every button, tab, swatch and tag; 14px on slabs; 24px on the not-yet card; 28px on feature cards and the CTA panel; 6px on kbd and focus. One-pixel rgb(255 255 255 / 0.14) hairlines divide rows on dark; slabs and cards clip their images to the radius.

## Components

### Navigation
React Bits PillNav, floating and centred, fixed 14px from the top, in dark theme with a glass surface, joined layout, glide hover and a dot indicator. Links: Features, Download, Changelog, GitHub. The logo is the Orbyte mark.

### Cue Rail
A fixed, vertical column on the right edge (16px in) of stencil caps NIGHT, COBALT, SKY, DAY. Each label is dim (45% opacity) until its band is on screen, then full; colour follows the band (white on cobalt, #26365f on rose, #3d4258 on day). Hidden under 900px.

### Buttons
Hero and dawn download actions are React Bits StarBorder pills on #0a1020 or #0a0f1c with a travelling gold and blue edge (2px, 5s); the dawn one is wrapped in Magnet. Plain links on inner pages use `btn-dark` (white on ink, lifts with a pink glow), `btn-soft` (transparent, inset hairline), and a 40px small size. Press scales to 0.97. Focus is a 2px Sunrise Gold outline, 3px offset.

### Glass Slab
The real app screenshot as a 14px-rounded slab on #0a0f1c with the slab glow. The tour slab crossfades 0.7s between six screens; tabs below it (40px pills) fill with pink across the dwell time and have a pause control. The look slab swaps theme screenshots from swatch buttons.

### Feature Cards (ScrollStack)
React Bits ScrollStack with window scroll: ink cards, 28px radius, copy at left and a slab at right, stacking with 22px offsets, 0.92 base scale and 0.28 dimming on the sky band. Each ends with an arrow link in Sunrise Gold.

### Orb Hero
React Bits Orb in signal blue, pale blue and Sunrise Gold on night, glow 1.15, following the pointer; the headline (BlurText, word by word) sits over it with a night text shadow, with ShinyText for the requirements note. Orb is dimmed to 72% under 520px.

### Proof, Statement and Not-Yet
ScrollReveal sets the statement on cobalt; CountUp animates four stencil numbers over a white hairline. The not-yet list is a white 24px card (SpotlightCard, light theme, pink spotlight at 0.5) with a two-column definition list on the day band.

### Dawn Panel
A bottom-of-page panel on the day band: React Bits LightRays from bottom-centre in #ffb27a (mouse influence 0.15), masked in from 42% height over a pink wash, with ink headline, one download action and the SmartScreen note.

### Inner Pages
Night ground with a cobalt radial head glow (70% 90% at top). Grouped definition rows, a facts card (18px, hairline), a monospace checksum chip with a copy button, numbered steps with Sunrise Gold stencil numerals, release rows with a pink stencil tag, and a closing CTA panel.

### React Bits Sources
Vendored unmodified in `src/rb`: Orb, BlurText, StarBorder, ShinyText, PillNav, ScrollReveal, CountUp, ScrollStack, SpotlightCard, LightRays, Magnet, Noise. They are themed only through props and the colour tokens above; they are not part of the system's own vocabulary and are not edited. Grain mounts Noise at 0.035 opacity, 8fps, overlay blend, only on screens wider than 900px with a fine pointer and no reduced-motion preference.

## Do's and Don'ts

### Do:
- **Do** keep bands in the order night (#04060c), cobalt (#0f35a8), sky (#b9cffb), day (#fbf7f4), with one seam gradient each.
- **Do** use Big Shoulders Display, uppercase, 0.86 to 0.98 line-height, for every heading; Hanken Grotesk for sentences; stencil only for cues, numerals and tags.
- **Do** show the real app in glass slabs with a coloured glow, and keep image radius at 14px.
- **Do** give every motion a reduced-motion path: smooth scroll, slab crossfades and tab fills are switched off, and grain does not mount.
- **Do** use Sunrise Gold (#ffb27a) as the single accent for links, focus and the lit word.
- **Do** keep copy honest: verified numbers and the not-yet list.

### Don't:
- **Don't** put a kicker, eyebrow or small caps line above a heading.
- **Don't** return to the white-page Drift look: white ground, Barlow, gradient word, black pills, dashed ring, announcement bar.
- **Don't** use gradient text; text is solid colour.
- **Don't** stack more than one gradient seam per band or add decorative gradients inside bands.
- **Don't** use hard offset or black drop shadows, glyph icons, or system display faces for headlines.
- **Don't** add a fifth band colour or neon-on-black treatment; the page must end in daylight.
- **Don't** run grain on touch devices or under 901px.
