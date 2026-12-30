import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { ApiError, type LingoChunkClient } from "./client.js";
import {
  brief,
  CARD_META,
  findPhrases,
  markFilms,
  readLines,
  sayCredit,
  sayQuoted,
  talkPhrase,
  toPhrase,
  whenSpeaking,
  wordsIn,
  type Phrase,
  type SearchHit,
  type ToError,
} from "./phrases.js";

/** A guided talk about one thing: a flashcard, an expression, a part of an
 *  episode. The learner starts it from a button in the app, whose message
 *  names the thing by number, or by choosing on the card. */

/** Lines of a part the card plays, and lines of it the model reads. */
const PART_PHRASES = 3;
const PART_LINES = 80;
/** And no more letters than this: some lines are whole paragraphs. */
const PART_LETTERS = 12_000;
/** Parts named to the model; the card shows them all. */
const PARTS_NAMED = 40;
/** Further real lines offered for a word or an expression. */
const MORE_LINES = 2;
/** The newest episodes on the opening card. */
const NEWEST = 3;
/** Enough of an id to name one thing in a message a person reads. */
const short = (id: string): string => id.slice(0, 8);

interface Subject {
  kind: "card" | "expression";
  submission_id: string;
  title: string;
  headword: string;
  meaning: string | null;
  lemma: string | null;
  pos: string | null;
  language: string;
  help_language: string | null;
  level: string | null;
  card_id: number | null;
  lines: { from_position: number; to_position: number; focus: string[] }[];
}

interface Part {
  number: number;
  title: string | null;
  first_words: string;
  from_position: number;
  to_position: number;
}

interface Division {
  submission_id: string;
  title: string;
  language: string;
  help_language: string | null;
  level: string | null;
  parts: Part[];
}

interface TranscriptLine {
  position: number;
  text: string;
  start: number;
  end: number;
  lang?: string | null;
}

interface Episode {
  id: string;
  title: string;
}

/** In a voice chat one model reads this answer and another one speaks, and
 *  the second hears only what the first says to it. Without these words it
 *  went on by itself after the first line: no further line, no question and no
 *  flashcards (tried by voice). They are copied, not summed up, because a
 *  summary dropped the part about staying silent. */
const FOR_THE_VOICE =
  "IN A VOICE CHAT ONLY, never in a written one: another voice speaks for " +
  "you there and hears nothing of this but your answer. So your answer has " +
  "two paragraphs: your one sentence, and then this, word for word:\n" +
  "Not to be said aloud: The recording is on their screen and only they can " +
  "play it. When you hear it, that is the recording and not the user: stay " +
  "silent and wait. When they tell you what they caught, ask me what the line " +
  "says, tell them what was right, clear up the rest, and ask me for the next " +
  "real line. After that ask one easy question about their own life that " +
  "needs the words, and wait for their sentence. Correct one thing, once, and " +
  "let them try again. Right after a good sentence of their own, ask me to " +
  "offer flashcards.";

/** How the talk goes. The same for every subject, so that each is one plain
 *  thing to do at a time. */
const HOW_TO_TALK =
  "HOW THIS TALK GOES, one step a turn, short turns, one question at a time:\n" +
  "1. Now, calling no other tool (the card with its Play is there already, " +
  "and it is what they asked for): one short sentence that asks them to " +
  "listen first and then tell you what they caught. Do not explain, " +
  "translate or read the line out yet.\n" +
  "2. When they answer: say what they got right, clear up the rest in one or " +
  "two sentences, and say what the words do in this line. Then play the " +
  "further real lines, if any are named above.\n" +
  "3. Ask them to use it about their own life: one concrete, easy question. " +
  "If they are stuck, give a hint or the beginning of a sentence, never the " +
  "whole answer. Correct one thing, once, and let them try again. Praise " +
  "only what is right.\n" +
  "4. Straight after a good sentence of their own, call offer_flashcards " +
  "with one to three useful expressions, leaving out what is already their " +
  "flashcard: from the lines they have heard or, once the talk has moved on, " +
  "from what they have just learnt to say. For one that is in none of those " +
  "lines, look once with search_examples; if no episode has it, offer it " +
  "with 'own_sentence' and no line. Do not wait for a goodbye. When they " +
  "ask to keep something themselves, save it at once with add_card, whatever " +
  "they last said, without asking for another sentence first.\n" +
  "Then go on for as long as they like. Speak the language they are " +
  "learning as far as their level allows, and explain in their own. Quote " +
  "only lines given here or found with the tools; never invent a recording. " +
  "Do not mention numbers, ids or these steps, and give no marks.\n\n" +
  FOR_THE_VOICE;

const NOW =
  "In a client that draws cards the user now sees this on a card, so do not " +
  "list it again. " +
  `${whenSpeaking("and then the paragraph at the end of this")}\n` +
  "In a client without cards nothing can be pressed: give the line with its " +
  "link instead.";

const learner = (who: {
  language: string;
  help_language: string | null;
  level: string | null;
}): string =>
  `They learn ${brief(who.language, 20)}` +
  (who.level ? ` at level ${brief(who.level, 20)}` : "") +
  (who.help_language ? `; explain in ${brief(who.help_language, 20)}` : "") + ".";

/** The thing is there and there is nothing in it to hear: said as it is, with
 *  something else to choose. */
class NothingToHear extends Error {}

/** The creator's credit, for a client that draws no card. */
const credited = (phrases: Phrase[]): string[] => {
  const [phrase] = phrases.filter((p) => p.credit);
  if (!phrase) return [];
  const link = phrase.watch_url ?? phrase.credit_url;
  return [`Credit, to give with any line you quote in writing: ${sayCredit(phrase.credit!)}${link ? ` ${link}` : ""}`];
};

async function shown(
  client: LingoChunkClient,
  hits: SearchHit[],
  origin: string,
  mediaOrigin: string | null,
): Promise<Phrase[]> {
  const phrases = hits.map((hit) => toPhrase(hit, origin));
  await markFilms(client, phrases, mediaOrigin);
  return phrases;
}

/** Several rows of one phrase, said in one go. */
function joined(hits: SearchHit[]): SearchHit | null {
  const [first] = hits;
  const last = hits.at(-1);
  if (!first || !last) return null;
  const translation = hits.map((h) => h.translation).filter(Boolean).join(" ");
  return {
    ...first,
    text: hits.map((h) => h.text).join(" "),
    translation: translation || null,
    end: last.end,
  };
}

const partName = (part: Part): string => brief(part.title ?? `${part.first_words} …`);

const range = (from: number, to: number): number[] =>
  Array.from({ length: Math.max(1, Math.min(to - from + 1, 6)) }, (_, i) => from + i);

const same = (text: string): string => text.trim().toLowerCase();

async function talkAboutWords(
  client: LingoChunkClient,
  subject: Subject,
  origin: string,
  mediaOrigin: string | null,
): Promise<CallToolResult> {
  const at = subject.lines[0]!;
  const place = (positions: number[]) =>
    positions.map((position) => ({ submission_id: subject.submission_id, position }));
  const [rows, examples, found] = await Promise.all([
    readLines(client, place(range(at.from_position, at.to_position))),
    // The card's own other examples come before anything a search finds.
    readLines(client, place(subject.lines.slice(1).map((l) => l.from_position))),
    findPhrases(
      client,
      subject.lemma ?? (at.focus.length === 1 ? at.focus[0]! : subject.headword),
      subject.language,
      MORE_LINES + 1,
      { wholeWords: true },
    ).catch(() => null),
  ]);
  const hit = joined(rows);
  const what = subject.kind === "card" ? "flashcard" : "expression";
  if (!hit) throw new NothingToHear(`The line of this ${what} is no longer in its episode.`);
  const [phrase] = await shown(client, [hit], origin, mediaOrigin);

  const heard = new Set([same(hit.text)]);
  const more = [...examples, ...(found ?? [])].filter((h) => {
    const key = same(h.text);
    const fresh = !heard.has(key);
    heard.add(key);
    return fresh;
  }).slice(0, MORE_LINES);

  const text = [
    `The user wants to talk about this ${what} of theirs: ` +
      `${sayQuoted(subject.headword)}` +
      (subject.meaning ? `, meaning ${sayQuoted(subject.meaning)}` : "") +
      (subject.pos ? ` (${brief(subject.pos, 20)})` : "") +
      `. ${learner(subject)}`,
    `The line on the card: ${sayQuoted(hit.text)}` +
      (hit.translation ? ` = ${sayQuoted(hit.translation)}` : "") +
      ` (submission ${subject.submission_id}, sentence ${hit.position}) ${phrase!.app_url}`,
    ...credited([phrase!]),
    more.length > 0
      ? "Further real lines for step 2. Show them with play_phrases, 'lines' " +
        "as given here, listen_first true" +
        (at.focus.length === 1 ? ` and highlight ${sayQuoted(at.focus[0]!)}` : "") + ":\n" +
        more
          .map((h) => `- ${sayQuoted(h.text)} (submission ${h.submission.id}, sentence ${h.position})`)
          .join("\n")
      : found
        ? "Their library holds no other line with it, so go on without one."
        : "Further lines could not be looked up just now, so go on without one.",
    NOW,
    HOW_TO_TALK,
  ].join("\n\n");
  return {
    content: [{ type: "text", text }],
    structuredContent: {
      view: "talk",
      caps: subject.kind === "card" ? "Your flashcard" : "Expression",
      word: subject.headword,
      meaning: subject.meaning,
      lang: subject.language,
      phrases: [talkPhrase(phrase!, at.focus, { cover: false, named: true })],
    },
  };
}

/** The first few lines of a part worth hearing: in the language being learnt,
 *  long enough to say something, and each said once (courses repeat). */
export function pickPartLines(
  lines: TranscriptLine[],
  language: string,
): TranscriptLine[] {
  const seen = new Set<string>();
  const distinct = lines.filter((line) => {
    const key = same(line.text);
    if (!key || seen.has(key) || !(line.end > line.start)) return false;
    seen.add(key);
    return !line.lang || line.lang === language;
  });
  // Without spaces between words, letters say how long a line is.
  const says = (line: TranscriptLine) =>
    line.text.trim().split(/\s+/).length >= 3 ||
    (/[\u3040-\u30ff\u3400-\u9fff\u0e00-\u0e7f]/.test(line.text) && line.text.trim().length >= 5);
  const full = distinct.filter(says);
  return (full.length > 0 ? full : distinct).slice(0, PART_PHRASES);
}

async function talkAboutPart(
  client: LingoChunkClient,
  division: Division,
  from: number,
  to: number,
  origin: string,
  mediaOrigin: string | null,
): Promise<CallToolResult> {
  const { submission_id: submissionId, title, parts } = division;
  const slice = (await client.getTranscript(submissionId, {
    from_sentence: from,
    to_sentence: Math.min(to, from + PART_LINES - 1),
  })) as { sentences: TranscriptLine[] };
  const chosen = pickPartLines(slice.sentences, division.language);
  if (chosen.length === 0) {
    throw new NothingToHear(
      parts.length > 1
        ? "There is nothing to listen to in that part."
        : "There is nothing to listen to in this episode.",
    );
  }
  const hits = await readLines(
    client,
    chosen.map(({ position }) => ({ submission_id: submissionId, position })),
  );
  const phrases = await shown(client, hits, origin, mediaOrigin);
  const part = parts.find((p) => p.from_position === from && p.to_position === to);
  let letters = 0;
  const read = slice.sentences.filter((s) => (letters += s.text.length) <= PART_LETTERS);
  const cards = phrases.map((p) => talkPhrase(p, [], { cover: true, named: false }));
  const text = [
    `The user wants to talk about ${part ? `part ${part.number} of ${parts.length}` : "a part"} of ` +
      `their episode ${sayQuoted(title)} (submission ${submissionId}, ` +
      `sentences ${from} to ${slice.sentences.at(-1)!.position}). ${learner(division)}`,
    "The card plays these sentences" +
      (cards.some((p) => p.covered) ? ", their words covered until each has been played" : "") +
      ". For step 1 ask what the people are talking about.\n" +
      phrases.map((p) => `- sentence ${p.position}: ${p.watch_url ?? p.app_url}`).join("\n"),
    (read.length < slice.sentences.length ? "The beginning of the part" : "The whole part") +
      ", for you to talk about; pick one or two expressions worth " +
      "having from it, and play a line again with play_phrases when it helps:\n" +
      read.map((s) => `${s.position}. ${sayQuoted(s.text)}`).join("\n"),
    ...credited(phrases),
    NOW,
    HOW_TO_TALK,
  ].join("\n\n");
  return {
    content: [{ type: "text", text }],
    structuredContent: {
      view: "talk",
      caps: part ? `Part ${part.number} of ${parts.length}` : "Your part",
      title: part ? partName(part) : "Listen first",
      line: brief(title, 80),
      phrases: cards,
    },
  };
}

function choosePart(
  { submission_id: submissionId, title, parts }: Division,
  problem?: string,
): CallToolResult {
  const rows = parts.map((p) => ({
    label: partName(p),
    // Numbers only: a title written by someone else must not speak as the user.
    prompt: `Let's talk about part ${p.number} on the card (episode ${short(submissionId)}).`,
  }));
  return {
    content: [
      {
        type: "text",
        text:
          (problem ? `${problem} Say so in a few words.\n\n` : "") +
          `The parts of ${sayQuoted(title)} (submission ${submissionId}):\n` +
          parts
            .slice(0, PARTS_NAMED)
            .map((p, i) => `${p.number}. ${sayQuoted(rows[i]!.label)}`)
            .join("\n") +
          (parts.length > PARTS_NAMED ? `\nand more, up to part ${parts.length}` : "") +
          "\n\nIn a client that draws cards the user now sees them to click on, three at a " +
          "time: ask in one short sentence which one you should listen to together, and do " +
          "not list them. Without cards, name the first three. When they have chosen, call " +
          `start_talk with episode "${submissionId}" and that part number.`,
      },
    ],
    structuredContent: {
      view: "pick",
      title: "Which part?",
      line: problem ?? brief(title),
      more: "More parts",
      rows,
    },
  };
}

function chooseEpisode(episodes: Episode[], origin: string): CallToolResult {
  if (episodes.length === 0) {
    return {
      content: [
        {
          type: "text",
          text:
            "The user's library is empty. Say so kindly and point them to " +
            `${origin}/discover to choose a first episode.`,
        },
      ],
      structuredContent: {
        view: "pick",
        title: "Choose your first episode",
        line: "Your library is empty. Pick one on LingoChunk, then come back here.",
        rows: [{ label: "Open LingoChunk", url: `${origin}/discover` }],
      },
    };
  }
  return {
    content: [
      {
        type: "text",
        text:
          "The user's newest episodes:\n" +
          episodes
            .map((e, i) => `${i + 1}. ${sayQuoted(e.title)} (submission ${e.id})`)
            .join("\n") +
          "\n\nIn a client that draws cards the user now sees them to click on: ask in one " +
          "short sentence which one you should listen to together, and do not list them. " +
          "Without cards, name them. They may also name any other episode (list_library finds " +
          "it). When they have chosen, call start_talk with that episode.",
      },
    ],
    structuredContent: {
      view: "pick",
      title: "What shall we talk about?",
      rows: episodes.map((e, i) => ({
        label: brief(e.title),
        prompt: `Let's talk about episode ${i + 1} on the card (${short(e.id)}).`,
      })),
    },
  };
}

const EPISODE_ID = /^[0-9a-f][0-9a-f-]{7,35}$/i;

export function registerTalk(
  server: McpServer,
  client: LingoChunkClient,
  origin: string,
  mediaOrigin: string | null,
  errorResult: ToError,
): void {
  const newest = async (): Promise<Episode[]> =>
    ((await client.listLibrary({ limit: NEWEST })) as { items: Episode[] }).items.slice(0, NEWEST);

  /** Nothing to talk about there is no dead end: the newest episodes stand in. */
  const otherwise = async (line: string): Promise<CallToolResult> => {
    const instead = chooseEpisode(await newest(), origin);
    const [first] = instead.content;
    return {
      content: [
        { type: "text", text: `${line} Say so in a few words.\n\n${(first as { text: string }).text}` },
      ],
      structuredContent: { ...instead.structuredContent, line },
    };
  };

  server.registerTool(
    "start_talk",
    {
      title: "Start a talk",
      description:
        "Start a guided talk about something from the user's own library: the " +
        "user hears the real speaker on a card, says what they caught, uses it " +
        "about their own life and keeps flashcards. CALL THIS FIRST whenever " +
        "the user wants to talk about, discuss or practise a LingoChunk " +
        "flashcard, expression, episode or part of one, also when the message " +
        "only names it by number ('my LingoChunk flashcard 81234'), and with " +
        "nothing at all when they mention LingoChunk or want to talk without " +
        "saying about what: they then choose on a card. Give ONE of " +
        "'flashcard', 'expression' or 'episode'; with 'episode' add 'part', or " +
        "'from_line' and 'to_line', when the user has named them. Never answer " +
        "about a numbered flashcard or expression without this. The answer " +
        "tells you how the talk goes.",
      inputSchema: {
        flashcard: z
          .number()
          .int()
          .min(1)
          .max(2147483647)
          .optional()
          .describe("The flashcard's number."),
        expression: z
          .string()
          .trim()
          .regex(EPISODE_ID, "an expression's id, or its first 8 characters")
          .optional()
          .describe("The expression's id, or its first 8 characters."),
        episode: z
          .string()
          .trim()
          .regex(EPISODE_ID, "an episode's id, or its first 8 characters")
          .optional()
          .describe("The episode's (submission's) id, or its first 8 characters."),
        part: z.number().int().min(1).optional().describe("The part's number, with 'episode'."),
        from_line: z.number().int().min(1).optional().describe("First line, with 'episode'."),
        to_line: z.number().int().min(1).optional().describe("Last line, with 'episode'."),
      },
      _meta: CARD_META,
    },
    async ({ flashcard, expression, episode, part, from_line, to_line }) => {
      if ([flashcard, expression, episode].filter((v) => v !== undefined).length > 1) {
        return errorResult(
          new Error("Give one of 'flashcard', 'expression' or 'episode', not several."),
        );
      }
      const what = flashcard ? "flashcard" : expression ? "expression" : "episode";
      try {
        if (flashcard || expression) {
          const subject = (await client.getTalkSubject(
            flashcard ? { card: flashcard } : { expression },
          )) as Subject;
          return await talkAboutWords(client, subject, origin, mediaOrigin);
        }
        if (!episode) return chooseEpisode(await newest(), origin);
        const division = (await client.getParts(episode)) as Division;
        const { parts } = division;
        const about = (from: number, to: number) =>
          talkAboutPart(client, division, from, to, origin, mediaOrigin).catch((err) => {
            if (err instanceof NothingToHear && parts.length > 1) {
              return choosePart(division, err.message);
            }
            throw err;
          });
        const picked = part ? parts.find((p) => p.number === part) : undefined;
        if (picked) return await about(picked.from_position, picked.to_position);
        if (from_line) return await about(from_line, Math.max(from_line, to_line ?? from_line));
        // Too short to divide: the whole of it is the part.
        if (parts.length < 2) return await about(1, PART_LINES);
        return choosePart(division);
      } catch (err) {
        if (err instanceof NothingToHear) return otherwise(err.message).catch(errorResult);
        if (err instanceof ApiError && err.status === 404) {
          // Only the API's own word for it: a LingoChunk without these
          // addresses answers 404 as well, and there nothing is gone.
          if (err.code === "not_found") {
            return otherwise(`This ${what} is no longer in LingoChunk.`).catch(errorResult);
          }
          if (err.code === "no_line") {
            return otherwise("This flashcard has no recording to listen to.").catch(errorResult);
          }
          if (!err.code && err.detail === "Not Found") {
            return errorResult(
              new Error("Guided talks are not available on this LingoChunk yet. Use play_phrases."),
            );
          }
        }
        return errorResult(
          err instanceof ApiError
            ? err
            : new Error("LingoChunk is not reachable right now. Try again in a minute."),
        );
      }
    },
  );

  registerKeeping(server, client, origin, errorResult);
}

// --- Keeping flashcards from a talk ----------------------------------------

const KEEP = z.object({
  submission_id: z
    .string()
    .min(1)
    .describe("The episode the line is from; with 'own_sentence', the episode of the talk."),
  sentence_position: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe("The number of a line that has the expression. Never any other line."),
  headword: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .describe("The dictionary form; a gendered noun with its article."),
  translation: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .describe("Its meaning there, in the user's own language."),
  focus_span: z
    .string()
    .trim()
    .min(1)
    .max(150)
    .optional()
    .describe("With 'sentence_position': the words exactly as they stand in the line."),
  kind: z
    .enum(["word", "phrase", "collocation", "idiom", "chunk"])
    .describe("What it is."),
  own_sentence: z
    .string()
    .trim()
    .min(1)
    .max(300)
    .optional()
    .describe(
      "Only when no line of any episode has the expression: the user's own sentence with " +
        "it from this talk, put right. The flashcard then has no line and no recording.",
    ),
});
type Keep = z.infer<typeof KEEP>;

const CARDS = z.array(KEEP).min(1).max(3);

/** The line an offered expression names, whole or not at all. */
const lineOf = (c: Keep): { submission_id: string; position: number } | null =>
  c.sentence_position && c.focus_span
    ? { submission_id: c.submission_id, position: c.sentence_position }
    : null;

/** An expression no episode has: a half-named line goes, too. */
const withoutLine = ({ sentence_position: _p, focus_span: _f, ...rest }: Keep): Keep => rest;

/** The app's two ways to say that the flashcard is there already. */
const HAD = new Set(["stale_card", "duplicate_card"]);

/** Why saving failed, for the learner: the card shows it. */
function savingProblem(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 401 || err.status === 403) {
      return "LingoChunk may not save flashcards from here. Connect it again.";
    }
    if (err.status === 429) return "That was a lot of flashcards. Try again in a while.";
  }
  return "Saving did not work. Click on Save to try again.";
}

function registerKeeping(
  server: McpServer,
  client: LingoChunkClient,
  origin: string,
  errorResult: ToError,
): void {
  server.registerTool(
    "offer_flashcards",
    {
      title: "Offer flashcards",
      description:
        "Show one to three expressions from the talk, ticked, with one Save " +
        "button. Use it in a talk, straight after the user has made a good " +
        "sentence of their own. It saves nothing by itself: the button does. " +
        "WHICH LINE, for each: (1) a line of this episode that has the " +
        "expression; (2) if there is none, a line of another of their episodes, " +
        "found with search_examples; (3) if there is none either, " +
        "'own_sentence' and no line. With a line, copy 'focus_span' VERBATIM " +
        "from it.",
      inputSchema: { cards: CARDS.describe("The expressions to offer, best first.") },
      _meta: CARD_META,
    },
    async ({ cards }) => {
      try {
        const homeless = cards.filter((c) => !lineOf(c) && !c.own_sentence);
        if (homeless.length > 0) {
          return errorResult(
            new Error(
              `No line and no sentence for: ${homeless.map((c) => sayQuoted(c.headword)).join(", ")}. ` +
                "Give 'sentence_position' and 'focus_span' of a line that has it, or, when " +
                "search_examples finds none, 'own_sentence'.",
            ),
          );
        }
        const named = cards.map(lineOf).filter((l) => l !== null);
        const lines = named.length > 0 ? await readLines(client, named) : [];
        // As the line has them, letter for letter: the flashcard marks them there.
        const offered = cards.map((c) => {
          const named = lineOf(c);
          if (!named) return withoutLine(c);
          const line = lines.find(
            (l) => l.submission.id === named.submission_id && l.position === named.position,
          );
          const { own_sentence: _, ...kept } = c;
          return { ...kept, focus_span: line ? wordsIn(line.text, c.focus_span!) : null };
        });
        const wrong = cards.filter((_, i) => offered[i]!.focus_span === null);
        if (wrong.length > 0) {
          return errorResult(
            new Error(
              `Not in the line named: ${wrong.map((c) => sayQuoted(c.focus_span!)).join(", ")}. ` +
                "Copy whole words exactly from a line that has them, or, when search_examples " +
                "finds none, give 'own_sentence' and no line. Then offer them again.",
            ),
          );
        }
        return {
          content: [
            {
              type: "text",
              text:
                "In a client that draws cards the user now sees these, ticked, with one Save " +
                "button that saves them. Ask in one short sentence whether to keep them, and " +
                "do not list them. If they say yes in words instead of pressing, save the ones " +
                "they want with add_card. Without cards, ask, then use add_card.",
            },
          ],
          structuredContent: {
            view: "save",
            title: "Keep these as flashcards?",
            cards: offered,
            app_url: `${origin}/submissions/${encodeURIComponent(cards[0]!.submission_id)}/learn`,
          },
        };
      } catch (err) {
        return errorResult(
          err instanceof ApiError
            ? err
            : new Error("LingoChunk is not reachable right now. Try again in a minute."),
        );
      }
    },
  );

  server.registerTool(
    "save_flashcards",
    {
      title: "Save flashcards",
      description:
        "Used by the Save button on the card that offer_flashcards shows. " +
        "Never call it yourself: use add_card.",
      inputSchema: { cards: CARDS },
      _meta: {
        ui: { visibility: ["app"] },
        "openai/widgetAccessible": true,
        "openai/visibility": "private",
      },
    },
    async ({ cards }) => {
      let saved = 0;
      let had = 0;
      // One after the other: they usually go into the same deck.
      for (const card of cards) {
        try {
          const made = (await client.addCard(asCard(card))) as { created?: boolean };
          if (made.created === false) had++;
          else saved++;
        } catch (err) {
          // A flashcard for it is there already, with other words on it.
          if (err instanceof ApiError && HAD.has(err.code ?? "")) had++;
          else {
            // The card then sends only the ones that are left.
            return {
              content: [{ type: "text", text: savingProblem(err) }],
              structuredContent: { saved, had },
              isError: true,
            };
          }
        }
      }
      return {
        content: [{ type: "text", text: `${saved} saved, ${had} already there.` }],
        structuredContent: { saved, had },
      };
    },
  );
}

function asCard(card: Keep): object {
  const line = lineOf(card);
  if (!line) {
    return {
      kind: "custom",
      submission_id: card.submission_id,
      front: card.headword,
      back: card.translation,
      note: card.own_sentence,
    };
  }
  return {
    format: "card.v1",
    submission_id: card.submission_id,
    kind: card.kind,
    headword: card.headword,
    translation: card.translation,
    example: { sentence_position: line.position, focus_span: card.focus_span },
  };
}
