---
name: lingochunk-upload
description: Take the user's own audio or video recording from this chat to a finished LingoChunk episode. LingoChunk transcribes it with the time of every word; you correct what was misheard, translate it and write the meaning, dictionary form and level of every word yourself. Use when the user wants to upload, import or study a recording of theirs from the chat, has just attached or sent one, or asks you to finish an episode they uploaded this way.
---

# From a recording to an episode

LingoChunk does the one thing you cannot do from a chat: it listens to the
recording and gives the time of every word. Everything a language model does
better is yours: hearing from the sense of a line that a word was misheard,
translating, giving each word its meaning. The episode that comes out is an
ordinary one, with the real speaker behind every card.

This skill uses the `lingochunk` MCP tools. If they are not available, tell the
user to add the LingoChunk MCP server and stop.

## 1. Settle what it is

You need `native_language` (what translations are written in) before the file is
sent, because it cannot be changed afterwards. Take it from the conversation or
from their other episodes; ask only when you cannot tell. Pass
`learning_language` when you know what is spoken; leave it out when you do not,
and it is detected. Pass `level` only when the user named one.

The recording must be the user's own, or one they may use. A YouTube video is
never uploaded: it is added in the LingoChunk app, by its link, and plays in
YouTube's player.

## 2. Get the file in (`start_upload`)

There are three ways, and the answer's `next` always says what to do:

- **The user attached it to this chat** and `start_upload` has a `file`
  argument: pass it. If the file cannot be taken over, the answer has the link
  instead.
- **You can run commands where the file is** (a coding agent, a terminal): pass
  `file_name` and the exact `size_bytes`, run the `curl` you get back, then
  call `finish_upload`.
- **Anything else, and always as the way out:** give the user `page_url` as a
  link to click on. They choose the file there, without signing in. Tell them
  the link is theirs alone, then end your turn. When they say it is sent, call
  `get_upload`.

Never paste the link anywhere but into this conversation: whoever has it can add
one file to the user's account. It lives for a day and takes one file.

Then poll `get_submission_status` with the `submission_id` every 30 seconds or
so until `ready`: usually under a minute for a few minutes of speech.

## 3. Read all of it, then correct what was misheard

Page through the whole episode with `get_translation_source` before you write
anything. Every `pivot_meaning` is empty: that layer is yours. Read it as a
text, because most mishearings only show in context:

- a name spelled three ways, or a common word where a name belongs;
- a word that makes no sense in its line but sounds like one that does (German
  "rechtum" for "recht dumm");
- two words run together, or one cut in two;
- a sentence ended in the wrong place inside a line;
- a line with no `tokens` although it is in the episode's language: it was taken
  for another language.

Put those right with `correct_transcript`: the whole line, as it is spoken, up
to 40 lines a call. Use what you know of the recording (its title, a published
text it is read from, what the user tells you) to be sure, but **write what the
speaker says, not what the book says**: where the reading differs from the text,
the recording wins. Leave dialect, slips and the speaker's own grammar as they
are. When you are not sure, leave the line, or play it with `play_phrases` and
ask the user. An invented correction is worse than a mishearing: the user will
hear one thing and read another.

The answer has those lines' new `tokens`. A corrected line has lost the
transcriber's translation, which was of the misheard words, so it needs yours.
Draft from these, not from what you
read before. Correct first and draft second: once the meanings are committed the
text is locked here.

## 4. Write the meanings, and fix the dictionary forms

This is the cold fill of `get_authoring_guide` topic `add-language`: read its
"Cold fill" chapter now if you have not. In short: for every line one
`translation`, and in `meanings` exactly one entry per token, in order, drafted
with `put_language_translations` into the episode's own `pivot_language`, 25 to
50 lines at a time.

With each batch send `token_details` where you are confident:

- `cefr` and, for a noun, `gender`;
- `lemma`, **only where the source's is wrong**. The analyser is right about 98
  times in 100; the rest are old or rare forms, words it took for another, and
  verbs in two parts. For "fing ... an" both "fing" and "an" get `anfangen`,
  and "an" keeps its `pos` (`ADP`), so it makes no word of its own. The words a
  user learns are grouped by this form, so a wrong one makes a card for
  a word that does not exist;
- `pos`, only where it is wrong. A name is `PROPN` and makes no study word.

Leave everything that is right out: an absent field keeps what is there.

## 5. Commit, and hand it over

`commit_language` with the episode's own `pivot_language` when every position is
drafted. It fills the episode in place: the words, the levels and the cards are
there when it completes. LingoChunk looks for the expressions in the finished
text shortly afterwards, by itself.

Then tell the user what they have, in two or three lines: the title, how many
words and at which levels, anything you corrected that they may want to check.
Offer the next step: play a few phrases from it here (`play_phrases`), a lesson
from it (topic `lesson`), or cards for the lines they liked (topic `cards`).

## If something stops you

- **403 about finishing a lesson with your own agent:** the user's plan does not
  include this. They can upload in the LingoChunk app, where LingoChunk writes
  the meanings. Do not retry.
- **`problem` in the upload:** the file could not be used, and it says why
  (too long, too large, no sound in it). The link still takes another file.
- **The status is `failed`:** say so, with its error, and offer to start again.
- **409 `transcript_locked`:** the meanings are committed. A line can still be
  corrected in the app, which moves its cards along.
