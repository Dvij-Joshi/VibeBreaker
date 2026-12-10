# Project Conventions

- Landing copy lives in `src/content.ts`; route files only lay it out (why: copy edits stay in one place).
- Hero intro state is set by an inline head script adding `html.intro` (CSS hides/scatters), GSAP finishes and removes it; a 7s timeout removes it as fallback (why: no flash of final page, never stuck hidden).
- Scroll motion uses GSAP + ScrollTrigger, imported dynamically inside `useEffect` (why: keeps SSR safe and skips for reduced motion).
- The landing identity uses semantic light paper, charcoal and yellow tokens; agent glyphs and engineering diagrams replace decorative image cards (why: keeps the user's editorial design coherent).
- Agent stage hand-offs use CSS sticky layout and scoped ScrollTrigger callbacks, with effect cleanup and a static reduced-motion fallback (why: reliable scroll behavior across screen sizes).
- Download page gates the download link behind a T&C checkbox; terms text lives verbatim in `src/content.ts` (why: owner-supplied legal copy stays unedited).
