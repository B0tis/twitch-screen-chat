---
paths:
  - "src/{overlay,settings}/**"
---

# Overlay and settings UI

- Settings window: use the tokens at the top of `src/settings/settings.css` (colours, type scale, control width, radii).
  Every control works with the keyboard, shows its focus and has a label. A change is visible in the preview at once.
- Overlay: readable above bright, dark and busy scenes. Check very long names, emote-only messages, long words and
  links, and a fast chat.
- Texts are German, short, and say what the setting does for the viewer.

## Prove it

Take screenshots with `scripts/capture.js`: test messages for several roles (`TSC_TESTS`), a game backdrop
(`TSC_FAKE_GAME=1`), and the changed settings section (`TSC_SCROLL`). Look at them, compare with the version before, and
fix what looks off before you show it.
