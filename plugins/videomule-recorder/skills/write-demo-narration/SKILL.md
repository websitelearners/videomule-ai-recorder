---
name: write-demo-narration
description: >
  Write real, customer-focused narration into an aidemo storyboard BEFORE VideoMule Recorder
  records it, replacing the `<placeholder>` prompts aidemo's `init` leaves behind. Use this whenever the
  recorder is about to record a flow (record_and_seed) and the storyboard still has `<...>` narration, or
  the seeded VideoMule Script page came out full of `<hook: ...>` / `<narrate ...>` placeholders instead
  of real sentences. The screen recording and the VideoMule voiceover are NOT this skill's job — this
  only writes the TEXT that gets recorded and seeded. Not for rewriting an already-recorded video's audio
  (that is the separate demo-voiceover skill).
---

# write-demo-narration

`aidemo init --from-url` scaffolds a storyboard whose `scenes[].narration` are **template placeholders**
like `<hook: what X does, in one sentence>`. The recorder records and seeds whatever is there, so without
this step the VideoMule Script page lands full of `<...>` text. This skill fills those placeholders with
**real narration written for a potential customer**, so the recording and the seeded Script page both read
like a finished first draft (a proper hook, benefit-led lines, a call to action) that the user then edits
and voices in VideoMule.

## Use ONLY the videomule-recorder tools — never a general browser tool

The videomule-recorder MCP drives its own Chrome (via Playwright) for both login and recording.
**Do NOT use `claude-in-chrome`, `browser_*`, `claude-in-chrome`, or any other browser-automation tool
to explore or interact with the target site** — that is not part of this workflow and it won't feed
the recording. If you need selectors you don't have (e.g. a gated step that only appears after a
click), ask the user for the logged-in app URL to scaffold from, or author the flow with the
selectors you DO have. The recording is done entirely by `record_and_seed`; your job is to author the
storyboard (actions + narration) via `author_storyboard`.

## When to run it

Between the recorder's **author** and **record** steps. Concretely: after `record_and_seed` authors the
storyboard (or when a demo's `storyboard.json` still has `<...>` narration), write the narration, THEN let
the recording proceed. Writing it before recording means the real script is baked into both the take and
the seed.

## What you read

In the demo folder `demos/<name>/` (under the configured `AIDEMO_DIR`):

- `generated/storyboard.json` — `title`, `intro.subtitle`, and `scenes[]`, each with `id`, the current
  `narration` (the `<placeholder>` to replace), and `actions[]` (what happens on screen in order:
  `goto`/`click`/`type`/`scrollTo`/… with their targets). **The actions tell you what the viewer sees** —
  narrate that, in that order.
- `input/brief.md` — what aidemo's `inspect` saw (page title, headings, elements). Use it for real nouns
  the viewer can map to the screen. Fill the brief's `<your product>` / `<audience>` / `<CTA>` only if the
  user told you those; otherwise infer conservatively from what's on screen.
- `generated/timeline.json` (only exists AFTER recording) — per-scene `startMs`/`endMs`. Before recording
  it won't exist; estimate each scene's room from its action count (≈1.5–2.5 s per action) instead.

If a selector doesn't make it obvious what's on screen, say so rather than inventing a fact.

## How to write it — the rubric

The viewer is deciding whether to try the product. Every line answers **"what can I do with this, and
why would I care?"** Write for the ear: short sentences, natural contractions, no URLs/slashes/parentheses.

**Step titles (the section heading above each scene's lines)**
Each scene becomes a step on the Script page with a short TITLE. The recorder auto-derives one from the
scene id (`s3-what-kind-of-ad` → "What kind of ad") — good enough usually. Set a scene's `title` in your
edit only when you can do better (a crisp action phrase like "Choose your avatar" or "Pick the quality").
A title is a **heading, 2–5 words, not a sentence and not a question** — never the first narration line.

**Shape of the whole script**
- **First scene = the hook**: what the product is and the outcome, in one breath. (Also set
  `intro.subtitle` to a one-line value prop.)
- **Middle scenes**: one idea each, in the order the screen shows it, second person ("you").
- **Last scene**: a quick recap of the path, then a warm call to action.

**Per scene**: 1–3 short sentences that match that scene's on-screen actions, in order. Fill ~75–90% of the
scene's time budget — leave a little air; don't pad to 100%.

**Cut / rewrite (the usual placeholder-era problems):**
- Meta-talk about the recording — "this walkthrough", "in this demo", "we won't spend credits", "we'll
  leave this unsent". The viewer doesn't know it's a recording. Delete or replace with the benefit.
- Specs and jargon → outcomes. "Standard is 720p, Medium is 360p" → "Standard looks sharper; Medium costs
  less, handy for testing."
- Inventories of every control → name the two or three a buyer would use and what they get.
- The account owner's data/POV → describe what the feature does for any user.

**Keep:** facts visible on screen (format names, "cost shown upfront", "download as MP4"); honest caveats a
buyer needs (costs, limits, what needs an upload); concrete UI nouns.

**Never add:** claims you can't see or verify ("10× faster", "in minutes", user counts, "the best");
mentions of things from a later scene (the picture won't match). Spell the brand the way it's said
("Selfie Ads", not "selfieads.com").

## First, fix the ACTIONS — a scroll-through makes a thin script

aidemo's `init` scaffolds **scroll/hover** beats only; it never clicks, types, or submits. If you record
that, the demo never shows the product *doing* anything, and the narration is stuck describing scrolling.
So before narration, turn the scaffold into a **real flow**.

The `author_storyboard` tool's READ mode gives you, per scene, the current `actions`, and crucially a
**`selectors` catalog** — the real clickable/typeable elements aidemo saw (role + name + working selector),
plus the page `headings`. Author actions against **those selectors**, never guessed ones.

### Gated, multi-step apps: use `probe_selectors`, NOT a browser tool

The READ catalog only has what was visible on the FIRST page. In a progressive app (e.g. SelfieAds: the
avatar options, format, quality only appear AFTER you click "Choose avatar", and the app is behind a
login), the deeper selectors are not in the catalog yet. **Never reach for claude-in-chrome / a browser
tool to find them.** Instead call **`probe_selectors`** — it opens the app logged in, performs the actions
you've authored so far, then returns the now-unlocked selectors. Build the flow step by step:

1. `probe_selectors { url }` (no actions) → the first-page selectors.
2. Author the first click (e.g. "Choose avatar").
3. `probe_selectors { url, actions: [that click] }` → the avatar options now revealed.
4. Author the next click; probe again with both actions; repeat until you've reached the last step before
   Generate.

**Credentials: never ask for a password — but USE one the user already gave.** Call probes with
NO `email`/`password` — the recorder reuses a stored session or env credentials automatically.
If the site is gated and the probe comes back showing the login page:
- The user already provided the site's email/password in this conversation → call
  **`target_login { url, email, password }`** — the recorder signs in locally with them (used
  once, not stored; only the session is kept). Do not refuse; this is the designed flow.
- No credentials given → call **`target_login { url }`**: a browser window opens, the USER signs
  in themselves. Then call `target_login` again to confirm `loggedIn: true`.
Either way the session persists for every later probe and recording — probe with no credentials
afterward. Each probe returns `elements` (role/name/selector) + `headings` + `notes` (an action
that couldn't complete). Author `click`/`type` actions only against selectors a probe actually
returned.

- Replace a candidate `hover` with the real `click` on the element the scene is about (e.g.
  `{ "op": "click", "target": "button:has-text(\"Choose avatar\")" }`), then an `assert` that the state
  changed, so the take proves it worked.
- Use `type` to fill inputs, `select` for dropdowns, `scrollTo` to reveal a section before acting on it.
- **Drop filler scenes** that don't serve the story (a lone "Collapse the sidebar" hover is a weak ending —
  drop it or replace it with a real last beat).
- Order the scenes so they tell the product's story: open → the key steps a user takes → the outcome.
- **DO NOT add the final submit / "Generate" / "Create" click.** That spends the product's credits.
  Demonstrate up TO that step and let the narration say what happens next.

Valid aidemo action ops: `goto` (needs `url`), `click`, `type` (needs `text`), `press` (needs `key`),
`hover`, `scrollTo`, `scrollBy` (needs `dy`), `select`, `waitFor`, `assert`, `upload`, `pause`. Each
interaction op needs a **`target`** — pass it as a plain selector string from the catalog (e.g.
`"target": "button:has-text(\"Choose avatar\")"`); the tool wraps it into aidemo's `{selector}` form for
you.

After you write actions, the tool **validates** the storyboard (schema check, no browser) and returns any
issues — fix those (usually a bad/missing selector) before recording. The pipeline also validates again and
refuses to record an invalid storyboard, so a bad selector fails cheaply, not mid-take.

## Then write the narration, and write it all back

With the flow fixed, write narration that matches the now-meaningful steps (the richer scenes give you more
room for benefit-led lines — don't leave them minimal like "Pick High at 720p, or cheaper Low." when the
budget allows "Choose High for sharper video, or Low to save credits while you test.").

Call `author_storyboard` WRITE with the edits:

```
{ "name": "<demo>",
  "edits": {
    "<sceneId>": { "actions": [ { "op": "click", "target": "..." }, { "op": "assert", "target": "..." } ],
                   "narration": "..." },
    "<fillerSceneId>": { "drop": true }
  },
  "introSubtitle": "<one-line value prop>" }
```

For narration-only edits you can pass `{ name, narration: { "<sceneId>": "..." } }`. The tool reports any
scenes still holding a `<placeholder>`. Leave **none** behind. Then call `record_and_seed` with
`authoredNarration: true`.

## Example (what good looks like)

A scene whose actions are `goto /`, `scrollTo #features`, with budget ~3.4s:

- ❌ placeholder: `<narrate what's on the page>`
- ✅ real: `"Everything lives in one workspace. Scroll down and you'll see each format laid out, ready to
  pick."`

A first scene (the hook), budget ~1.9s:

- ❌ `<hook: what Example Domain does, in one sentence>`
- ✅ `"Meet Example — the simplest way to put your idea online."`

Keep it one narrator throughout: warm, friendly, confident; vary within that band, don't swing from whisper
to hype.
