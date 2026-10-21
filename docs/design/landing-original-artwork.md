# Landing artwork provenance

The landing illustrations are exported from Wiss's published Framer page (20 October 2026), rather than recreated as application text. The source is the archived public page at `wiss.co.il`, Framer project `eIpbDkRZNBcxc5qNaNsG-bQAuI`.

- `hero-assistant-original.svg`: original 582 × 316 desktop composition.
- `hero-assistant-tablet-original.svg`: original 429 × 290 tablet composition.
- `hero-assistant-mobile-original.svg`: original 316 × 238.1875 phone composition.
- `feature-summary-original.svg`: original 500 × 549 composition, including the sheet, people, destination icons, dashed outline and insight badge.
- `feature-summary-mobile.webp`: original Framer responsive asset `cUQLjG2VlOgFepugEX9um7VHxRE.png` (below 1200px).
- `cta-sky-mobile.webp`: original portrait CTA asset `kCXHSoDPSAWmAveBisFLLKU4.png` (below 810px).
- `meeting-controls-glass.webp`: original Framer asset `ZqWuEPtkyKmft7E2PJV5dhRb4OQ.png`.
- `metrics-grid.webp`: original Framer asset `yKhYjevICvseb70icSpwgt83USk.png`.

SVGs are self-contained image assets: computed visual layout, embedded Talent FS font and embedded WebP pictures; no scripts, external resources, analytics, links, or application behavior. Render them as images, not inline application HTML. Keep their natural aspect ratio and select the hero composition with `<picture>` at Framer's 810/1200px breakpoints.

The live prices, current FAQ answers, registration links, accessible alternative text and abbreviated testimonial surnames remain application content. They are intentionally not baked into artwork.

Motion follows the published Framer values: 48px entrance, mass 3 / damping 100 / stiffness 500; headline blur 4px with 50ms word stagger; step cards mass 2 / damping 20 / stiffness 120; half-visible scroll trigger; FAQ transition 400ms. Reduced-motion users see the content immediately.
