---
version: 1
slug: "src-pages-index-astro"
primary_target: "src/pages/index.astro"
related_targets: ["src/pages/features.astro","src/pages/download.astro","src/pages/changelog.astro"]
---

# Surface brief: Orbyte marketing site, redesign (home, features, download, changelog)

Mode: Persuade. Audience: Windows developers deciding in seconds whether to download Orbyte; phone-heavy reel traffic. Job: understand "agents propose, you decide", then download. Proof: real screenshots of the running app (docs/images, website/public/img), the real v0.1.0 installer, verified numbers (488 Rust tests, 105 UI tests, 27 extensions, 31 MB), an honest not-yet list. Constraints: Astro static on Vercel with React islands; React Bits components required, including a React Bits hero matching the theme; must NOT resemble the Drift site; no invented claims; licence undecided. Redesign: the old look (white ground, Barlow, gradient word, black pills, dash ring, announcement bar) is an anti-reference.

## Direction contract

THESIS: The page is the view from orbit as dawn breaks: the ring of the Orbyte mark, then a night that turns cobalt, rose and white day as you scroll, one band per stage of the product (agents propose in the dark, you review, you approve, it ships). It refuses the white Drift-style product page and also the black-neon "AI IDE" page: here the light arrives, and the decision is the sunrise.

OWN-WORLD: Depthless night black (#04060c), cobalt band (the brand blue deepened), rose band, warm white day, in discrete horizon bands that blend only at their seams. Big Shoulders Display in tall condensed caps for headlines, Big Shoulders Stencil for lighting-plot cue labels, Hanken Grotesk for reading, JetBrains Mono for code and the checksum. A film-grain layer. App windows as glowing glass slabs. Recognizable without content: the glowing ring (React Bits Orb) and the dark-to-light bands with a stencil cue rail.

STORY: In seconds the visitor sees the ring and reads "Agents propose. You decide.", understands an agent works on their code but nothing lands until they approve each change, believes it because the screens are the real app and the numbers are real, and downloads at the end of the sunrise.

FIRST VIEWPORT: Full-height night. A floating React Bits PillNav at the top. A large React Bits Orb ring glowing behind and around the centred headline, orbiting light following the cursor. Headline "AGENTS PROPOSE. YOU DECIDE." in tall condensed caps (React Bits BlurText reveal), "decide" lit in dawn cobalt-to-rose. One primary action: a React Bits StarBorder "Download for Windows". A ShinyText line: Windows 10 or 11, 64-bit, not code-signed yet, bring your own Claude Code or Antigravity sign-in. A thin stencil cue rail on the right edge (NIGHT, COBALT, ROSE, DAY) with the current band lit. The top edge of the app window stage peeks at the fold.

FORM: Horizon bands with a cue rail (the cyclorama grammar), built from React Bits: Orb hero, ScrollReveal statement, CountUp proof numbers, ScrollStack for the feature sequence, SpotlightCard for the not-yet list, LightRays as the dawn at the download, Noise grain, PillNav. seed: 1515ac8df6d57b88 (assigned index 5; fused with the dealt "stagecraft cyclorama dawn" challenger's dark-to-light bands and cue rail).

FINISH: "unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance"
