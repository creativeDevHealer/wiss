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

## Sharpness and local preview (21 October 2026)

Feature chat, steps, speakers, sky textures and the wordmark now retain the original Framer pixel dimensions. In particular the chat illustration was previously reduced from 2338px to 512px. Responsive Next Image derivatives use quality 90 and sizes matching their rendered bounds. The assistant feature source is only 622px wide in Framer itself; it is preserved at its native resolution, not artificially upscaled.

A development server without database configuration reads the published public plan catalogue anonymously from `https://app.wiss.co.il/api/v1/plans`. It forwards no request data, cookies or credentials, uses no stored price fallback and fails visibly on errors. Production and database-configured development keep the existing catalogue and billing path. Pricing cards are immediately visible when loaded; they do not wait for a scroll animation threshold.

The 390px Framer viewport was measured at 335×266px for step artwork. Following the owner's feedback about oversized imagery in wider mobile panels, step and feature artwork now cap at 360px below 810px (remaining fluid below that size). The hero composition caps at 390px; its WhatsApp illustration is deliberately enlarged from 126px to 176px per the owner's request. This is an intentional refinement of the wide-mobile Framer layout, not an exact copy of its unbounded scaling.
