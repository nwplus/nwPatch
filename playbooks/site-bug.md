---
kind: site-bug
opens_pr: true
gate: auto
---

# Site bug

Something on the site is objectively broken: overflow, overlap or cutoff at some size, text unreadable over art or particles, an animation that doesn't play, a broken interaction, a typo in copy that lives in the repo.

## 1. Reproduce first

1. Build: `{{BUILD}}`. The packages are already installed (`{{INSTALL}}` ran before you started), so don't install again: it can't write where it needs to from your shell. The build lands in `{{OUT}}/`.
2. Open {{LOCAL_URL}} in the browser at {{VIEWPORT}} (`browser_resize`) and get to the state the report describes: the slide, the open popup, the scroll position (scroll up and down for scroll bugs). Find the reported element in the snapshot before you read any code, then trace it to its component.
3. Screenshot the section at the report's viewport ({{VIEWPORT}}) from the local build: {{BROWSER_NOTE}} If the bug only shows after an interaction, take this one with the browser instead, in that state.
4. Save it as `{{REPORT_DIR}}/shots/before-{{VIEWPORT}}.png` and look at it. Compare it with the reporter's images: {{IMAGES}}.
5. Before changing anything, also save `before-<W>x<H>.png` at each verify viewport: {{VIEWPORTS}}.
6. If it doesn't reproduce locally, try the deployed site once ({{SITE_URL}}). If it still won't reproduce, stop and write what you tried in the summary. WebKit is close to iOS Safari, not identical, so don't guess.

## 2. Design reference

{{FRAME_NOTE}}

## 3. Fix

Fix the cause in the smallest way that matches the surrounding code. Same-cause items (one ticket listing several sections) get one fix that covers all of them.

## 4. Verify

1. Rebuild and serve `{{OUT}}/` again.
2. Repeat the steps that reproduced it in the browser. If the bug needed an interaction, take `after-{{VIEWPORT}}.png` with the browser, in the same state.
3. Save after shots of the section at the same viewports ({{VIEWPORTS}}) as `{{REPORT_DIR}}/shots/after-<W>x<H>.png`.
4. Look at every after shot. The reported problem must be gone at the report's viewport, and nothing else may break at the others (check the JSON for overflow).
5. Run the checks: {{CHECKS}}. They must pass.
