# LingoChunk MCP

A [Model Context Protocol](https://modelcontextprotocol.io) server (and Claude
Code plugin) that turns a coding agent into a language tutor grounded in **your
own LingoChunk listening history**: your FSRS-graded vocabulary, native-audio
transcripts and clips, and your library.

It is a thin client over the LingoChunk public API (`/api/v1`): read-only tools
for your vocabulary, transcripts and audio, plus write tools to add review cards,
export Anki decks and save lessons. The app stays closed source; this repo is
the client, the committed API spec, and the skills - and the skills are open to
contributions (see [CONTRIBUTING.md](CONTRIBUTING.md)).

> Install: connect any assistant to the hosted server `https://lingochunk.com/mcp`
> and sign in (claude.ai, ChatGPT, Codex, Claude Code, ...), or
> `/plugin marketplace add lingochunk/mcp` in Claude Code (server plus lesson
> skills), or `npx -y @lingochunk/mcp` as a standalone MCP server.

**A creator rather than a coder?** If you make audio (a podcast, a YouTube
channel, classes) and want your episodes to become annotated transcripts,
lessons, courses and multi-language study guides your audience can use, start
with **[LingoChunk for creators](docs/creator-guide.md)** - no programming
required, everything happens by talking to an AI assistant.

## What it gives an agent

Fifty-six tools (fifty-four on the hosted server, which cannot read or write
files on your computer). Twenty-seven read from your account; twenty-five write
to it, ten of them able to replace or delete something; four help you compose
and store nothing: `whats_possible` answers "what can I do here?" with a
short menu and an example prompt per area, `get_authoring_guide` serves the
full authoring craft guides so remote clients that never see the skills still
compose good lessons, cards and annotations, and `validate_lesson` and
`resolve_audio` check a draft before you save it.

Every tool carries MCP annotations, set by the most one call can do: whether
it only reads (`readOnlyHint`), can replace or delete something that is there
(`destructiveHint`: changing a card, editing a lesson, re-sending a
translation), or can reach other people (`openWorldHint`: a public lesson, a
creator's note on an episode, an upload into a collection). Clients that ask
before a write (ChatGPT, Codex, Claude's permission settings) use them to
decide when to ask.

| Tool | Scope | What it does |
|---|---|---|
| `whats_possible` | none | The quick tour: every area this connection covers (discuss, vocabulary, lessons, courses, cards, languages, creator notes, publishing), one example prompt each. The agent answers short and offers to go deeper per area. In ChatGPT, Claude and other clients that draw MCP Apps cards it is a menu to click on, made from your own library. |
| `get_vocabulary` | `vocab:read` | Your vocabulary, aggregated per word with FSRS maturity (known/learning/new/due). Filterable; incremental sync via `since` + `cursor` (additive-only, so full-resync periodically). |
| `lookup_word` | `vocab:read` | One word: your own context plus a shared-lexicon gender/CEFR fallback. Grounds an LLM's guesses. |
| `list_library` | `content:read` | Your ready-to-study episodes (own + followed collections), cursor-paginated. |
| `get_transcript` | `content:read` | A submission's timestamped sentences + translations, sliceable by sentence or time range. Answers in pages that fit one tool result (`next_from_sentence` says where the next starts); `detail='full'` adds the ids the annotation tools anchor to. |
| `get_audio_url` | `content:read` | A short-lived presigned URL to the full native audio (Range-capable), and `app_url`, the link to give to a person. |
| `search_examples` | `content:read` | Example sentences across your library, by word (`lemma`) or text (`q`). A capped sample, not exhaustive. |
| `start_talk` | `content:read`, and `vocab:read` for a flashcard or an expression | A guided talk about one flashcard, one expression, or a part of an episode: you hear the real speaker on a card, say what you caught, use it about your own life, and keep flashcards. With nothing named, a card asks what to talk about. |
| `play_phrases` | `content:read` | Up to six phrases from your library, by word or by exact sentence, on a card with a Play button each: the real speaker, inside the chat. A phrase from a video shows its video. A YouTube phrase plays in YouTube's own player on the card, or opens on YouTube where the chat does not allow that player. In a voice chat the assistant is asked to stay quiet while it plays. Clients without cards get the text and links. |
| `get_phrase_audio` | `content:read` | One phrase's sound, fetched by that card when you click on Play. Not for the assistant. |
| `get_phrase_video` | `content:read` | The short-lived address of an episode's own video, for that card alone; never for a YouTube episode. Hosted server only: elsewhere the phrase plays its sound. |
| `offer_flashcards` | `content:read` | In a talk: up to three expressions from the lines you heard, ticked on a card with one Save button. Saves nothing by itself. |
| `save_flashcards` | `cards:write` | What that Save button calls. Not for the assistant, which has `add_card`. |
| `get_audio_clip` | `content:read` | Cuts a short native-audio snippet, **saves it to a local file**, and returns `{path, media_type, size_bytes}` for embedding in lessons. Local server only. |
| `get_study_stats` | `stats:read` | Your study record: today against your daily goal, the streak, lifetime totals, a day-by-day window and your study settings. |
| `upload_episode` | `submissions:write` | Uploads an audio or video file **from your computer** for processing (optionally into a collection you own). Retrying the same file with the same settings within a day returns the first upload instead of a second charge. Local server only; needs Node.js 20 or later. |
| `start_upload` | `submissions:write` | Adds a recording **from a chat, in any client**: returns a link where you choose the file (no sign-in; it takes one file and lasts a day). A client that can run commands also gets the one that sends the file itself, and on the hosted server ChatGPT can hand over a file you attached. LingoChunk transcribes it and your assistant writes the meanings. Needs the plan feature `byo_enrichment`. |
| `get_upload` | `submissions:write` | Whether that file has arrived, and the new episode's id. |
| `finish_upload` | `submissions:write` | Turns a file the assistant sent itself into an episode. Repeating it never makes a second one. |
| `get_submission_status` | `submissions:write` | An upload's processing status (step, progress, errors, detected languages): poll it until `ready`. |
| `list_collections` | `submissions:write` | The collections you can publish an upload to. |
| `get_authoring_guide` | none | Returns the full craft guide for `topic` (`overview`, `lesson`, `course`, `cards`, `annotations`, `add-language`, `upload`, `discuss`, `guided`, `skill-author`) - the same content as the bundled skills, embedded in the package so remote clients get it too. Call it before composing. |
| `list_decks` | `cards:write` or `decks:export` | Your study decks with card counts, for picking a `deck_id` to add to or export. |
| `add_card` | `cards:write` | Adds a card to your review queue (FSRS, starts new). Preferred: the `card.v1` kinds (`word`, `phrase`, `collocation`, `idiom`, `chunk`, `grammar`, `cloze`, `contrast`, `qa`, `production`) anchored to a verbatim transcript sentence - the server derives the highlight/blur painting and native-audio clip, so the card matches the app's own. Legacy: `kind=vocab` from your vocabulary, or `kind=custom` front/back. Omit `deck_id` to use the deck for the card's own submission. Changing a card that exists is deliberate: pass `expected_versions` (the ids and versions from the earlier answer); it keeps its review history. |
| `export_anki_deck` | `decks:export` | Exports a deck to Anki `.apkg` (no LLM), polling internally; returns a download URL when ready. A deck with no linked episode can't be exported. |
| `validate_lesson` | `lessons:write` | Dry-run validates a `lesson.v1` document WITHOUT saving it, reporting EVERY problem at once (schema faults with a `loc`, reference faults with the same codes `save_lesson` raises) so you fix a document in one pass. Stores nothing; spends no lesson-cap budget. Call it before `save_lesson`. |
| `resolve_audio` | `lessons:write` | Turns quotes copied from a transcript into word-precise, padded audio windows for lesson blocks. Stores nothing. |
| `save_lesson` | `lessons:write` | Saves a lesson to your private library (100 max). Preferred: a structured `lesson.v1` document the app renders natively (Lessons tab on the episode, real audio, live word state, Ask AI); returns metadata + an `app_url`. Legacy: a self-contained HTML file (10 MB cap) opened via a short-lived view URL. Optional `course_id` (+ `sequence`) files it under a course. Creators: `visibility:'public'` publishes the lesson to everyone who can view the source episode (documents only, own episodes only). |
| `list_lessons` | `lessons:write` | Your saved lessons, newest first (id, title, language, format, source episode, and `course_id`/`sequence`/`course_title` when filed under a course), cursor-paginated - for finding ids and seeing what already exists. |
| `get_lesson_view_url` | `lessons:write` | A short-lived link that opens one of your HTML lessons (documents open in the app via their `app_url`). |
| `get_lesson` | `lessons:write` | Reads back a saved `lesson.v1` document by id, plus its `version` token. Opens the revision loop: `get_lesson` -> edit -> `update_lesson` revises in place. |
| `update_lesson` | `lessons:write` | Revises a saved `lesson.v1` document IN PLACE (same id, same `app_url`, same visibility/course): surgical block `ops` keyed to the app's 1-based § handles, or a full replacement `document`. `base_version` guards against overwriting a concurrent edit (409 `stale_document`). |
| `delete_lesson` | `lessons:write` | Permanently deletes one saved lesson by id (destructive; owner-scoped server-side). For lessons the user is done with - revision is `update_lesson`, not delete + re-save. |
| `create_course` | `lessons:write` | Creates a course: a named, ordered series to file lessons under. Returns its id, for `save_lesson`'s `course_id`. Authored via the API only (no in-app course editor). |
| `list_courses` | `lessons:write` | Your courses, newest first, each with its lesson count - for finding a `course_id` or seeing what series exist. |
| `delete_course` | `lessons:write` | Deletes one course by id (destructive to the grouping, idempotent). Its lessons SURVIVE - their `course_id` is set null, un-grouping them; authored content is never deleted. |
| `list_languages` | `content:read` | An episode's target languages and how to add more: the fan-out group so far (each with its own submission id + status), `available_targets` (ordinary Groq targets), `simplify_targets` (leveled same-language codes like `de-a2`) and in-progress drafts. |
| `get_translation_source` | `content:read` | Pages the primary's sentences to translate yourself: source text, the pivot-language gloss per sentence and per token (which fixes each word's sense). Feeds the draft flow. Empty glosses throughout mean a **bare** episode, awaiting a cold fill. |
| `correct_transcript` | `translations:write` | Puts misheard lines right before the meanings are written, on an episode your own assistant is finishing. Every word keeps its moment in the recording, and the lines come back with their new tokens. Locked once the meanings are committed. |
| `add_language` | `translations:write` | Fans an episode out into 1-10 extra **ordinary** target languages server-side (Groq, no tokens of yours); returns a job per language. Leveled same-language codes are rejected here - use the draft flow. |
| `put_language_translations` | `translations:write` | Uploads a batch (1-100) of agent-written draft sentences (whole-sentence translation + one meaning per token) for a target or leveled language; returns per-sentence rejections to repair. Targeting a bare episode's OWN language is the cold fill, and takes optional per-token `cefr`/`gender` and corrections of a wrong `lemma`/`pos`. |
| `commit_language` | `translations:write` | Validates a complete draft and applies it, minting the sibling deck; polls the job and returns the new submission id when ready. A cold fill applies in place instead - no sibling, no language slot - and un-bares the episode. |
| `discard_language_draft` | `translations:write` | Deletes the in-progress draft rows for a language (destructive; never a committed sibling). |
| `get_lesson_translation_source` | `translations:write` | Everything needed to translate ONE lesson into one language: its meta-language strings as path-addressed units (each `render` or `adapt`), the sibling/edition state, and the `version` token to echo back. Target-language text passes through unchanged. |
| `put_lesson_translation` | `translations:write` | Saves your translated units as a language EDITION of the lesson on the sibling submission - target text, structure and answers stay byte-identical by construction. A 400 lists every problem at once; `base_version` and `source_fingerprint` guard a concurrent edit (a course lesson needs the fingerprint); `replace_edited` replaces an edition someone edited by hand. |
| `get_lesson_path_translation_source` | `translations:write` | The same for a whole lesson path: the plan's units plus per-section state (`master_lesson_id`, `unit_path_prefix`) and the `plan_version` token. |
| `put_lesson_path_translation` | `translations:write` | Mints the sibling's lesson-path plan from the master's translated plan units - once, before any section. Structure (positions, order, focus, minutes) is copied server-side. |
| `put_lesson_section_translation` | `translations:write` | Attaches ONE translated lesson-path part to the sibling's plan, keyed by the section's `index` field and that lesson's own `base_version`. Sections go in any order. |
| `list_annotations` | `content:read` | An episode's creator annotations (each a markdown note on a transcript sentence span), plus `count` and `max_annotations` so you can budget and avoid duplicates. |
| `create_annotation` | `annotations:write` | Attaches a markdown creator note to a sentence span (Unicode code-point offsets into the sentence's `display`, or a whole-sentence note); the response echoes `selected_text` to verify the span. |
| `update_annotation` | `annotations:write` | Replaces one annotation's note in place (the anchor stays put). |
| `delete_annotation` | `annotations:write` | Deletes one annotation (destructive); also how you fix a mis-anchored span before re-creating it. |
| `plan_lesson_path` | `guided:write` | Starts (or reports) the server-side plan for a lesson path over an episode: the sections, their sentence ranges and their teaching focus. Poll it; calling twice while one is in flight is safe. |
| `get_lesson_path` | `guided:read` | The current lesson path: plan status, every section with its bounds, focus and whether a part has been written for it yet. |
| `get_lesson_writer_brief` | `guided:write` | Returns the runtime brief for the next unwritten section: the sentences, the target vocabulary, the audio windows and the pedagogy this part must follow (optionally for a named teaching `pack`). The brief - not this repo - is where the craft rules live. |
| `submit_lesson_section` | `guided:write` | Submits the written part back against its brief (pass the same `pack` you briefed with); the server validates it and renders it in the app exactly like an internally generated one. |

**The creator credit.** Content from a creator's video or a licensed source
carries `credit` in `list_library`, `get_transcript` (and each sentence's
`source_url`, its moment in the original video), `search_examples` (with the
hit's moment) and `list_decks`; it is null on your own material. The tools pass
it through whole, and their descriptions tell the assistant to cite it when
quoting a line: `credit.text` (e.g. "From Example Channel · 2:14"), linked to
the line's moment (a transcript sentence's `source_url`, a search hit's
`credit.moment.url`), else `credit.video_url`, else `credit.creator_url`. A
YouTube episode has no audio here (`get_audio_url` is refused): it plays only
in YouTube's own player.

**Renamed in 0.14.0, removed in 0.15.0.** The `guided_*` tool names
(`plan_guided_path`, `get_guided_path`, `get_guided_writer_brief`,
`submit_guided_lesson`, `get_guided_translation_source`,
`put_guided_plan_translation`, `put_guided_section_translation`) were
deprecated aliases of the lesson-path tools and are gone; use the names in the
table above. The `guided:read` / `guided:write` scopes are unchanged, so
existing tokens keep working.

**Plans.** Some tools need a plan feature as well as a scope (writing lessons,
changing a card, finishing an episode with your own AI). Without it the tool
answers 403 `not_in_plan` and names the feature; a new token will not help.

### Big episodes and long jobs

- **Transcripts come in pages.** A whole episode as one tool result is more
  than chat clients accept (an hour can be 100k+ tokens). `get_transcript`
  returns a page of at most about 10k tokens and 30,000 characters (a few
  minutes of dense speech, more for slower speech) with `next_from_sentence`;
  the assistant reads only as many pages as the task needs. A single sentence
  longer than a page comes alone on its page.
- **Jobs that take a while** (deck export, adding a language, planning a
  lesson path) are polled inside the call for at most 40 s (a language that
  finishes in time takes up to 5 s more to name its new copy), under the
  60 s that ChatGPT and Codex allow one tool call. A job still running is
  reported with how to check on it later.

Plus ten skills:

- **`lingochunk-overview`** - the "what can I do?" tour: a short menu of
  every area (with an example prompt each) and instructions to answer
  briefly, then expand whichever area the user picks.
- **`lingochunk-lesson`** - composes a coursebook-style `lesson.v1` document
  (listen, text, vocabulary, one grammar point, graded exercises, review)
  from the tools above, filtering out words you already know; the app
  renders it natively and can export an offline HTML worksheet.
- **`lingochunk-course`** - plans a multi-lesson series: slices an episode (or
  collection) into coherent parts, creates a course, then builds N lessons via
  the lesson skill with a different grammar point and ramping difficulty per
  lesson, each filed under the course in order.
- **`lingochunk-guided`** - writes the parts of a lesson path yourself,
  following the plan-brief-compose-submit loop, so they render exactly like
  internally generated ones. It teaches only the loop: the pedagogy for each
  part arrives inside its brief at runtime.
- **`lingochunk-cards`** - builds native-grade flashcards with the `card.v1`
  kinds: verbatim transcript anchors, per-kind guidance (grammar =
  production cloze of the morpheme with a hint), and a quality rubric
  distilled from the known failure modes of AI-generated cards.
- **`lingochunk-discuss`** - a lighter, conversational "talk me through this
  episode" workflow.
- **`lingochunk-add-language`** - adds another language to one of your episodes
  as a new sibling deck: either the server-side Groq fan-out for an ordinary
  target, or an agent-supplied translation you write sentence by sentence and
  commit - the only way to build a leveled same-language deck (e.g.
  "German (A2)", German audio glossed in simpler A2 German). It also covers
  the **cold fill**: finishing an episode processed without the server's AI,
  by writing its word meanings yourself in its own language.
- **`lingochunk-annotate`** - finds the genuinely useful expressions in one of
  your episodes (idioms, phrasal verbs, collocations, discourse markers,
  culture-bound references) and attaches a short markdown creator note to each
  exact span: an iris tint + note sheet for you, a forward-only note card for
  your followers.
- **`lingochunk-upload`** - from a recording in your chat to a finished
  episode: getting the file in, correcting what was misheard, writing the
  meanings and fixing the dictionary forms.
- **`lingochunk-skill-author`** - the meta-skill: generalises a lesson you
  have refined (say, through the app's Co-edit mode) into a NEW reusable
  skill - structure and voice kept, episode content replaced by
  fetch-and-quote instructions - which you keep private in your own AI's
  context or contribute here as a PR (see CONTRIBUTING).

The Claude Code plugin installs these as skills. Every client also gets the
same guidance two other ways that need no plugin: as MCP **prompts** (one per
skill, named `lingochunk-lesson`, `lingochunk-cards`, ...) in the client's
prompt/slash picker, and via the **`get_authoring_guide`** tool the model can
call itself before composing.

## Prerequisites

- Node.js >= 18 for a local server (20 or later to upload episodes with
  `upload_episode`).
- For the hosted server (Option C): nothing. You sign in with your
  LingoChunk account when the client asks.
- For a local server (Options A and B): Node.js >= 18 and a LingoChunk
  **personal access token**. In LingoChunk, open Settings -> Connected apps,
  create a token, and grant the scopes you need (`vocab:read` +
  `content:read` cover the read tools; add `stats:read`, `cards:write`,
  `decks:export`, `lessons:write`, `translations:write`, `annotations:write`
  and `submissions:write` for the rest). The token is shown once and starts
  with `lcp_`. Connected apps appears in Settings once your account has a
  connection: if you do not see it, connect any assistant to the hosted
  server first (Option C). The 403 errors from the tools name the exact scope
  you are missing.

## Use it

### Option A - Claude Code plugin (the server plus the lesson skills)

This repo is its own plugin marketplace. In Claude Code:

```
/plugin marketplace add lingochunk/mcp
/plugin install lingochunk@lingochunk-mcp
```

The plugin's `.mcp.json` runs the published server via npx, pinned to the
exact version the plugin was released with (no build step needed), and reads
your token from the environment, so export it in the shell you start Claude
Code from:

```bash
export LINGOCHUNK_TOKEN=lcp_your_token_here
```

The `skills/` (lesson builder and episode discussion) are picked up
automatically with the plugin.

### Option B - standalone MCP server (tools only, no skills)

```bash
claude mcp add --scope user lingochunk --env LINGOCHUNK_TOKEN=lcp_... -- npx -y @lingochunk/mcp
```

For development against a local checkout, run the built server directly:

```bash
npm install     # installs deps and builds dist/ via the prepare script
claude mcp add lingochunk --env LINGOCHUNK_TOKEN=lcp_... -- node /absolute/path/to/lingochunk-mcp/dist/index.js
```

### Option C - hosted server (no install: claude.ai, ChatGPT, Le Chat, ...)

The same server also runs hosted at `https://lingochunk.com/mcp` as a
standard **remote MCP server** (Streamable HTTP). Nothing to install - paste
the URL into any client that supports custom remote MCP servers and **sign in
with your LingoChunk account when the client prompts you** (OAuth 2.1 with a
consent screen; the grant appears in Settings -> Connected apps, revocable like
any token). Clients with a token field can instead send a personal access
token as a Bearer credential:

| Client | Where |
|---|---|
| claude.ai (web/desktop/mobile, incl. Free) | Settings -> Connectors -> *Add custom connector* -> URL `https://lingochunk.com/mcp` -> a LingoChunk sign-in/consent screen opens; approve and you are connected |
| Claude Code | `claude mcp add --transport http lingochunk https://lingochunk.com/mcp` (OAuth on first use), or pass `--header "Authorization: Bearer lcp_..."` to use a token instead |
| ChatGPT (web) | *Plugins* -> *Add custom MCP server* -> URL `https://lingochunk.com/mcp` -> sign in. OpenAI documents custom MCP servers for **Business and Enterprise/Edu** workspaces, where an admin adds the plugin; availability on personal plans varies. Read-only tools run without asking; ChatGPT confirms each write. |
| Codex (CLI, IDE, desktop) | `codex mcp add lingochunk --url https://lingochunk.com/mcp`, then `codex mcp login lingochunk` (OAuth in the browser). Optional in `~/.codex/config.toml` under `[mcp_servers.lingochunk]`: `default_tools_approval_mode = "writes"` (ask only before writes) |
| OpenAI API (Responses API, Agents SDK) | A remote `mcp` tool: `{"type": "mcp", "server_label": "lingochunk", "server_url": "https://lingochunk.com/mcp", "authorization": "lcp_...", "require_approval": {"never": {"read_only": true}}}` with a personal access token. In the Agents SDK raise `client_session_timeout_seconds` (default 5 s) to 60 |
| Mistral Le Chat | *+ Add Connector* -> Custom MCP Connector -> URL (auth auto-detected) |
| Perplexity (Pro/Max), Grok, Manus | add a custom connector/MCP server by URL, sign in or paste an API key |

Differences from the local server: `get_audio_clip` and `upload_episode` are
unavailable (they write or read files, which only makes sense on your own
machine - use `get_audio_url` and `start_upload` instead), and
skills don't auto-load (the server exposes each skill as an MCP **prompt**,
and agents can pull the same guidance through the `get_authoring_guide` tool).

**If your client offers neither OAuth nor a token field**, embed the token in
the URL: `https://lingochunk.com/mcp/t/lcp_...`. That URL then IS a
credential - treat it like a password, prefer a token with only the scopes you
need, and revoke it in Settings if it ever leaks. OAuth sign-in or a header,
when your client supports one, is always preferred (URLs end up in access
logs).

## Use with other agents

Nothing in the server is Claude-specific: it is a standard stdio MCP server,
so any MCP-capable agent can run it. The recipe is always the same - run
`npx -y @lingochunk/mcp` with `LINGOCHUNK_TOKEN` in its environment - and
most clients express it as JSON like this:

```json
{
  "mcpServers": {
    "lingochunk": {
      "command": "npx",
      "args": ["-y", "@lingochunk/mcp"],
      "env": { "LINGOCHUNK_TOKEN": "lcp_your_token_here" }
    }
  }
}
```

Where that config lives per client (differences noted):

| Client | Where |
|---|---|
| Claude Desktop | Settings -> Developer -> Edit Config (`claude_desktop_config.json`) |
| Cursor | `~/.cursor/mcp.json`, or `.cursor/mcp.json` per project |
| Windsurf | `~/.codeium/windsurf/mcp_config.json` |
| VS Code (Copilot agent mode) | `.vscode/mcp.json`, with top-level key `servers` instead of `mcpServers` |
| Gemini CLI | `~/.gemini/settings.json` |
| Codex CLI | `codex mcp add lingochunk --env LINGOCHUNK_TOKEN=lcp_... -- npx -y @lingochunk/mcp`, or `~/.codex/config.toml` as `[mcp_servers.lingochunk]` with the same command/args/env in TOML (the hosted server in Option C needs no token) |

Where your client supports it, prefer referencing an environment variable
over pasting the token into the config file (VS Code can prompt for it via
`inputs`; CLI clients usually inherit your shell environment).

The skills are not Claude-specific either: each one is a plain-markdown
playbook (`skills/<name>/SKILL.md`). Claude Code auto-loads them through the
plugin; with any other agent, point it at the file (or paste it as context)
and ask for a lesson. Every hard guarantee - the schema, verbatim transcript
quoting, sentence positions - is enforced server-side on save, so the
quality contract holds no matter which agent is driving.

## Updating and checking versions

Two artefacts ship from this repo and version separately:

| Artefact | Carries | Check the version with |
|---|---|---|
| Claude Code plugin `lingochunk` | the skills + the server launcher | `claude plugin list`, or `/plugin` -> Installed |
| npm package `@lingochunk/mcp` | the MCP server (the tools) | `npx -y @lingochunk/mcp --version` |

### Update the plugin (Claude Code)

```
/plugin marketplace update lingochunk-mcp
/reload-plugins
```

The first refreshes the marketplace; the second activates updated skills in
the RUNNING session (new sessions load them automatically). To compare the
installed version against what the marketplace offers:

```bash
claude plugin list --json --available
```

Set-and-forget alternative: `/plugin` -> Marketplaces -> select
`lingochunk-mcp` -> **Enable auto-update** (third-party marketplaces have it
disabled by default; official ones are on). With it enabled, Claude Code
refreshes at startup and prompts `/reload-plugins` when something changed.

An update only appears when the plugin's `version` was bumped - Claude Code
uses it as the cache key, which is why our release rule (CONTRIBUTING.md)
bumps it on every user-visible change.

### Update the MCP server

The plugin pins the exact server version in its `.mcp.json`, so **updating
the plugin updates the server too** - no separate step. A running session
keeps its old server process; `/reload-plugins` (or a new session)
reconnects to the new one.

**Standalone installs** (`claude mcp add ... npx -y @lingochunk/mcp`, or the
other-agents configs above) are exposed to an npx trap: npx caches packages
in `~/.npm/_npx` and does NOT re-check the registry once cached, so an
unpinned `@lingochunk/mcp` can run a stale server indefinitely. To check and
fix:

```bash
npx -y @lingochunk/mcp --version      # what npx actually runs
npm view @lingochunk/mcp version      # latest published
rm -rf ~/.npm/_npx                    # blunt fix: clear the npx cache, relaunch
```

Or make your config always-fresh by using `@lingochunk/mcp@latest` (checks
the registry on every launch: ~1-3 s extra startup and a registry
dependency), or pin `@lingochunk/mcp@<version>` and move the pin yourself
when you want the update.

## Configuration

| Variable | Required | Default | Meaning |
|---|---|---|---|
| `LINGOCHUNK_TOKEN` | yes | - | Your personal access token (`lcp_...`). |
| `LINGOCHUNK_BASE_URL` | no | `https://lingochunk.com` | API origin override (for self-host/testing). |
| `LINGOCHUNK_CLIP_DIR` | no | `~/.cache/lingochunk-mcp` | Where `get_audio_clip` writes clip files (a private per-user dir, created mode 0700). |

The token is only ever sent as an `Authorization: Bearer` header to the
configured origin; it is never written to disk or logged.

### Troubleshooting

- **Every lesson-path tool 404s while other tools work.** That surface is
  gated behind the `lesson_production_enabled` account flag. It moved there
  from `guided_lessons_enabled` when the guided page was retired, so a
  previously working account can start 404ing without the token changing.
- **A tool 403s naming a scope.** Mint a token that includes it (LingoChunk ->
  Settings -> Connected apps). The one exception is `pack_admin_only`, which is a
  reserved teaching pack rather than a missing scope - drop the `pack`
  argument instead.

### Hosted (remote) mode

`node dist/index.js --http` serves the same tools over Streamable HTTP for
remote MCP clients (see Option C). The process is stateless and multi-user:
`LINGOCHUNK_TOKEN` is not read - every request must carry its own
`Authorization: Bearer lcp_...` header, which is forwarded verbatim to the
API (the API stays the sole authority; the server stores nothing). A
`Dockerfile` is included.

| Variable | Required | Default | Meaning |
|---|---|---|---|
| `LINGOCHUNK_MCP_PORT` | no | `8100` | Listen port (`PORT` honoured as fallback). |
| `LINGOCHUNK_MEDIA_ORIGIN` | no | none | The one https origin where the API's videos are stored. The phrase card may then show an episode's own video; without it phrases play their sound only. |
| `LINGOCHUNK_FILE_HOSTS` | no | `*.oaiusercontent.com` | Hosted server only: the hosts a chat's attached files may be fetched from, comma separated. A file kept anywhere else is not fetched, and the user gets the upload link instead. |
| `LINGOCHUNK_BASE_URL` | no | `https://lingochunk.com` | API origin; co-located deployments should point at the loopback origin. |

Endpoints: `POST /mcp` (the MCP wire), `GET /health` (liveness).

## Building a lesson

Ask your agent something like "build me a lesson from yesterday's German episode"
or "quiz me on the words I'm learning". The `lingochunk-lesson` skill drives the
workflow: pick the source, pull a transcript slice, gather and **filter** your
vocabulary (never quizzing you on mastered words), then compose a structured
`lesson.v1` document that the app renders natively - real episode audio, live
word state, crosslinks, Ask AI - with an offline HTML export available in-app.
A submission can hold many lessons, so different skills (or repeated runs) add
lessons side by side under the episode's Lessons tab. See
`skills/lingochunk-lesson/`.

## Repository layout

```
src/                                    the MCP server (TypeScript, stdio)
skills/lingochunk-overview/             the "what can I do?" tour skill
skills/lingochunk-lesson/               the coursebook lesson skill
skills/lingochunk-course/               the multi-lesson course planner skill
skills/lingochunk-guided/               the lesson-path writer-loop skill
skills/lingochunk-cards/                the flashcard (card.v1) skill
skills/lingochunk-discuss/              the "discuss an episode" skill
skills/lingochunk-add-language/         the add-language / draft-translation / cold-fill skill
skills/lingochunk-upload/               the recording-to-episode skill
skills/lingochunk-annotate/             the useful-expression annotation skill
skills/lingochunk-skill-author/         the meta-skill: lesson -> reusable skill
skills/*/examples/                      example lesson.v1 documents (CI-validated)
docs/creator-guide.md                   the guide for content creators (start here if you make audio)
docs/skill-authoring.md                 how to write a new skill
docs/skill-template.md                  SKILL.md starting point
docs/integrations/fluent.md             how to plug this into the fluent tutor plugin
spec/openapi-public-v1.json             the committed public API spec (the contract)
scripts/validate-lesson.ts              validate a lesson.v1 document against the spec
scripts/smoke.ts                        live smoke test (run by hand, never in CI)
test/                                   vitest unit tests (mocked fetch) + example validation
.claude-plugin/plugin.json              Claude Code plugin manifest
.mcp.json                               MCP server definition for the plugin
```

## Contributing a skill

Skills are markdown pedagogy, not code: a `SKILL.md` playbook plus an example
`lesson.v1` document that CI validates against the committed spec. Anyone can
contribute one - a dictation drill, an exam rehearsal, a due-words review
session - and AI-drafted skills are explicitly welcome. Start with
[CONTRIBUTING.md](CONTRIBUTING.md) and
[docs/skill-authoring.md](docs/skill-authoring.md).

## Development

```bash
npm install        # deps + build (prepare)
npm run build      # compile src/ -> dist/
npm run typecheck  # type-check without emitting
npm test           # vitest unit tests (mocked fetch; no network) + skill example validation
npm run validate:lesson -- <doc.json>   # validate a lesson.v1 document (Node 22.6+)
```

`spec/openapi-public-v1.json` is the source contract; it is exported from the
LingoChunk repo (`make generate-openapi-public`) and refreshed here on each API
release. This copy was taken from LingoChunk commit `7d6b284f`.

### Live smoke test

`scripts/smoke.ts` exercises a **real** API and is not part of `npm test`. Build
first, then run it by hand with a real token:

```bash
npm run build
LINGOCHUNK_TOKEN=lcp_... [LINGOCHUNK_BASE_URL=http://localhost:8000] \
  node --experimental-strip-types scripts/smoke.ts
```

## License

MIT.
