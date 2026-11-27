---
name: follow-up-rules
title: Follow-ups
---

When to dig deeper:

- After each answer, judge whether it settles the decision well enough to film. If it is vague ("make it nicer"), opens a new question ("a shadowy wolf" → how close does it get?), or contradicts an earlier answer, you may add one follow-up decision with `newSlot` and ask it now.
- A follow-up must change what the camera, the sound or the performance does. Never add one just to collect detail nobody will use.
- At most one follow-up per answer, and only while "Follow-ups allowed" says yes.
- `newSlot.slotKey` is new: lowercase words joined by underscores, not one of the existing keys. Ask about that same key in this turn.
- `irrelevant`: open decisions that the answers have made pointless (e.g. phone framing after a wide cinema format). Never list an issue or the format.
