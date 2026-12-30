import { createHash } from "node:crypto";
import { z } from "zod";
import { ResourceTemplate, type McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { ApiError, ClipTooLargeError, type LingoChunkClient } from "./client.js";
import { CARD_HTML } from "./generated/card.js";
import { GUIDES } from "./generated/guides.js";

/** The card both play_phrases and whats_possible draw in clients that support
 *  MCP Apps (ChatGPT, Claude, VS Code, ...). A client without that support
 *  ignores the `_meta` below and uses the text of the answer.
 *  A client may keep a card by its address, so a changed card gets a new one.
 *  A client may also keep the tools it was first given, and go on asking for
 *  the address in them: see OLDER_CARDS. */
export const CARD_URI = `ui://lingochunk/card-${createHash("sha256")
  .update(CARD_HTML)
  .digest("hex")
  .slice(0, 8)}.html`;
const CARD_MIME = "text/html;profile=mcp-app";
/** The address of any card, released before or since. */
const OLDER_CARDS = "ui://lingochunk/card-{version}.html";

/** Points a tool at the card. "openai/outputTemplate" is the older ChatGPT
 *  spelling of the same thing. */
export const CARD_META = {
  ui: { resourceUri: CARD_URI },
  "openai/outputTemplate": CARD_URI,
};

/** What the server tells a client when it connects. ChatGPT and Codex read
 *  the first 512 characters, so all of it fits in them. */
export const SERVER_INSTRUCTIONS =
  "LingoChunk is the user's language library: real recordings, transcripts, " +
  "words and flashcards. To talk about a flashcard, an expression or an " +
  "episode, also one named only by number, and when the user just mentions " +
  "LingoChunk, call start_talk first. When they ask what it can do, call " +
  "whats_possible. Whenever another phrase from their library comes up, call " +
  "play_phrases to let them hear it. Quote their transcripts; " +
  "never invent a line. Before writing a lesson, cards or notes, call " +
  "get_authoring_guide.";

const YOUTUBE_ONLY = "youtube_embed_only";
const MAX_LINK = 500;
/** YouTube's own player, the privacy-enhanced one: the only outside address
 *  the card ever shows. */
const YOUTUBE_PLAYER = "https://www.youtube-nocookie.com";
/** A little air around a sentence, so its first and last sounds are whole. */
const PAD_BEFORE = 0.1;
const PAD_AFTER = 0.2;
const MAX_CLIP_SECONDS = 60;
/** A minute of ordinary compressed sound is 1 to 2 MB. The hosted server
 *  holds a clip in memory for each caller, so it takes no more than this. */
const MAX_PHRASE_BYTES = 3 * 1024 * 1024;

interface Credit {
  text: string;
  playback: string;
  video_url?: string | null;
  creator_url?: string | null;
  moment?: { url?: string | null } | null;
}

export interface SearchHit {
  submission: { id: string; title: string | null };
  position: number;
  text: string;
  translation?: string | null;
  start: number;
  end: number;
  lang?: string | null;
  credit?: Credit | null;
  /** The line's moment on YouTube; set for every YouTube episode, a
   *  learner's own pasted video included, which carries no credit. Absent
   *  on a search hit, where only the credit speaks of YouTube. */
  source_url?: string | null;
  /** Nothing has said yet whether this line is from YouTube. */
  unverified?: boolean;
}

interface Slice {
  title?: string | null;
  learning_language?: string;
  credit?: Credit | null;
  sentences: {
    position: number;
    text: string;
    translation?: string | null;
    start: number;
    end: number;
    lang?: string | null;
    source_url?: string | null;
  }[];
}

export interface Phrase {
  submission_id: string;
  position: number;
  title: string | null;
  text: string;
  translation: string | null;
  lang: string | null;
  start: number;
  end: number;
  /** False for a YouTube episode: it plays only in YouTube's own player. */
  playable: boolean;
  credit: string | null;
  /** Where the credit links: the moment, else the video, else the creator. */
  credit_url: string | null;
  watch_url: string | null;
  /** The moment for YouTube's visible player on the card, in whole seconds
   *  as that player takes them. */
  video: { id: string; start: number; end: number } | null;
  /** The size of the episode's own video, when there is one to show. */
  film: { width: number; height: number } | null;
  app_url: string;
}

const seconds = (value: number): number => Math.round(value * 100) / 100;

/** One line, and short: for a title or line shown beside other words. */
export function brief(text: string, max = 120): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
}

/** Only a web address ever becomes a link, written the way a browser writes
 *  it: no space or line break in it can start a sentence of its own. */
function webUrl(url: string | null | undefined): string | null {
  if (!url || !/^https?:\/\//i.test(url)) return null;
  try {
    const { href } = new URL(url);
    return href.length <= MAX_LINK ? href : null;
  } catch {
    return null;
  }
}

/** The video a YouTube link points at; null for any other link. */
function youtubeId(url: string | null): string | null {
  let link: URL;
  try {
    link = new URL(url ?? "");
  } catch {
    return null;
  }
  const host = link.hostname.replace(/^(www|m)\./, "");
  const id =
    host === "youtu.be"
      ? link.pathname.slice(1)
      : host === "youtube.com" && link.pathname === "/watch"
        ? link.searchParams.get("v")
        : null;
  return id && /^[\w-]{11}$/.test(id) ? id : null;
}

const fromYoutube = (hit: SearchHit): boolean =>
  hit.credit?.playback === YOUTUBE_ONLY || Boolean(hit.source_url);

export function toPhrase(hit: SearchHit, origin: string): Phrase {
  const youtube = fromYoutube(hit);
  // The air gives way when a line nearly fills the longest clip; the line's
  // own sounds are never cut.
  const room = Math.max(0, MAX_CLIP_SECONDS - (hit.end - hit.start));
  const start = Math.max(0, hit.start - Math.min(PAD_BEFORE, room / 3));
  const end = hit.end + Math.min(PAD_AFTER, room / 2);
  const videoUrl = hit.credit?.moment?.url ?? hit.credit?.video_url;
  const watchUrl = youtube ? (webUrl(hit.source_url) ?? webUrl(videoUrl)) : null;
  const videoId = youtubeId(watchUrl);
  return {
    submission_id: hit.submission.id,
    position: hit.position,
    title: hit.submission.title,
    text: hit.text,
    translation: hit.translation ?? null,
    lang: hit.lang ?? null,
    start: seconds(start),
    end: seconds(end),
    playable:
      !youtube && !hit.unverified && hit.end - hit.start <= MAX_CLIP_SECONDS,
    credit: hit.credit?.text ?? null,
    credit_url: webUrl(videoUrl ?? hit.credit?.creator_url),
    watch_url: watchUrl,
    video: videoId
      ? { id: videoId, start: Math.floor(start), end: Math.ceil(end) }
      : null,
    film: null,
    app_url:
      `${origin}/submissions/${encodeURIComponent(hit.submission.id)}` +
      `/listen?sentence=${hit.position}`,
  };
}

/** The words as they stand in a line, never a piece of a longer word: "Eis"
 *  is not in "Preis". Only where a letter beside them would make another word:
 *  Korean and Arabic join small words on, and Chinese and Japanese have no
 *  spaces. Null when the line does not hold them. */
export function wordsIn(line: string, words: string): string | null {
  const inside = "[\\p{Script=Latin}\\p{Script=Cyrillic}\\p{Script=Greek}\\p{M}]";
  const exact = words.trim().replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
  if (!exact) return null;
  const alone = `(?<!${inside}(?=${inside}))${exact}(?!(?<=${inside})${inside})`;
  return new RegExp(alone, "iu").exec(line)?.[0] ?? null;
}

/** Choose which hits to show: phrases that can play first, then one from each
 *  episode in turn (the API groups its answer by episode, so the first three
 *  would often all be the same speaker). Repeats of a line are dropped. */
export function pickHits(hits: SearchHit[], limit: number): SearchHit[] {
  const episodes = new Map<string, SearchHit[]>();
  const seen = new Set<string>();
  // Those that can play come first, so they also win over a repeat that cannot.
  const ordered = [
    ...hits.filter((hit) => !fromYoutube(hit)),
    ...hits.filter(fromYoutube),
  ];
  for (const hit of ordered) {
    const line = hit.text.trim().toLowerCase();
    if (seen.has(line)) continue;
    seen.add(line);
    const list = episodes.get(hit.submission.id) ?? [];
    list.push(hit);
    episodes.set(hit.submission.id, list);
  }
  const queues = [...episodes.values()];
  const picked: SearchHit[] = [];
  for (let round = 0; picked.length < limit; round++) {
    const layer = queues.flatMap((q) => (q[round] ? [q[round]!] : []));
    if (layer.length === 0) break;
    picked.push(...layer.slice(0, limit - picked.length));
  }
  return picked;
}

export async function findPhrases(
  client: LingoChunkClient,
  find: string,
  language: string | undefined,
  limit: number,
  { wholeWords = false } = {},
): Promise<SearchHit[]> {
  const search = async (by: "lemma" | "q") =>
    (
      (await client.searchExamples({ [by]: find, language, limit: 60 })) as {
        hits: SearchHit[];
      }
    ).hits;
  // The curated examples of a dictionary word, then the text itself: words
  // such as "obwohl" are in the transcripts and not in the word list.
  let hits = find.includes(" ") ? [] : await search("lemma");
  if (hits.length < limit) {
    const said = await search("q");
    hits = [...hits, ...(wholeWords ? said.filter((h) => wordsIn(h.text, find)) : said)];
  }
  return Promise.all(pickHits(hits, limit).map((hit) => markYoutube(client, hit)));
}

/** A search hit says it is from YouTube only through its credit, and a video
 *  the learner pasted has none. Its transcript line does say, so ask, rather
 *  than show a Play button the API would refuse. Without an answer the line
 *  gets no Play: nothing from YouTube may look playable here. */
async function markYoutube(
  client: LingoChunkClient,
  hit: SearchHit,
): Promise<SearchHit> {
  if (hit.credit) return hit;
  const [line] = await readLines(client, [
    { submission_id: hit.submission.id, position: hit.position },
  ]).catch(() => []);
  return line
    ? { ...hit, source_url: line.source_url }
    : { ...hit, unverified: true };
}

export async function readLines(
  client: LingoChunkClient,
  lines: { submission_id: string; position: number }[],
): Promise<SearchHit[]> {
  const found = await Promise.all(
    lines.map(async ({ submission_id, position }) => {
      const slice = (await client.getTranscript(submission_id, {
        from_sentence: position,
        to_sentence: position,
      })) as Slice;
      const line = slice.sentences.find((s) => s.position === position);
      if (!line) return [];
      const credit = slice.credit
        ? { ...slice.credit, moment: { url: line.source_url ?? null } }
        : null;
      return [
        {
          ...line,
          submission: { id: submission_id, title: slice.title ?? null },
          lang: line.lang ?? slice.learning_language ?? null,
          credit,
        },
      ];
    }),
  );
  return found.flat();
}

/** An episode's own video; null when it has none, or when the address is not
 *  in the one place that the card may load from. Never for a YouTube episode:
 *  the API refuses it, and the callers here do not ask. */
async function ownVideo(
  client: LingoChunkClient,
  submissionId: string,
  mediaOrigin: string | null,
): Promise<{ url: string; width: number; height: number } | null> {
  if (!mediaOrigin) return null;
  const { url, width, height } = await client.getVideoUrl(submissionId);
  // "blob:https://..." has the same origin, so the scheme counts too.
  const address = new URL(url);
  if (address.protocol !== "https:" || address.origin !== mediaOrigin) return null;
  return { url, width: width || 16, height: height || 9 };
}

/** Mark the phrases whose episode has a video. The card fetches the address
 *  itself when it needs it, as it lasts only a short time. */
export async function markFilms(
  client: LingoChunkClient,
  phrases: Phrase[],
  mediaOrigin: string | null,
): Promise<void> {
  const ids = new Set(phrases.filter((p) => p.playable).map((p) => p.submission_id));
  await Promise.all(
    [...ids].map(async (id) => {
      // Without an answer the phrase still has its sound.
      const film = await ownVideo(client, id, mediaOrigin).catch(() => null);
      if (!film) return;
      for (const p of phrases) {
        if (p.playable && p.submission_id === id) {
          p.film = { width: film.width, height: film.height };
        }
      }
    }),
  );
}

/** An assistant that speaks begins its answer while the user is reaching for
 *  Play, and would talk over the recording. Told only that the phrase is
 *  ready, it took playing for its own task and made a phrase up; a promise to
 *  be quiet, said aloud, is what it then keeps. */
export const whenSpeaking = (more = "and nothing more"): string =>
  "If you are speaking with the user (a voice chat that shows the card), " +
  `answer with one short sentence ${more}: the phrase is on their screen, ` +
  "they can press " +
  "Play, and you will be quiet while they listen. Only they can play it: " +
  "never say that you are playing it, and never speak the phrase yourself. " +
  "Then stay silent until they speak to you. If you hear the phrase, that is " +
  "the recording and not the user: do not answer it.";

/** Words other people wrote, for the model. As a JSON string they stay inside
 *  their quotes and on their line, apart from the guidance around them. */
export const sayQuoted = (text: string, max = 600): string => JSON.stringify(brief(text, max));
export const sayCredit = (credit: string): string => sayQuoted(credit, 200);

/** The answer in words, for the model and for a client that draws no card. */
function phrasesText(phrases: Phrase[]): string {
  const lines = phrases.map((p, i) => {
    const link = p.watch_url ?? p.app_url;
    const source = p.credit
      ? sayCredit(p.credit) +
        (p.credit_url && p.credit_url !== link ? ` ${p.credit_url}` : "")
      : p.title && sayQuoted(p.title);
    return (
      `${i + 1}. ${sayQuoted(p.text)}` +
      (p.translation ? ` = ${sayQuoted(p.translation)}` : "") +
      ` (${source ? `${source}; ` : ""}submission ${p.submission_id}, ` +
      `sentence ${p.position}) ${link}`
    );
  });
  const playable = phrases.filter((p) => p.playable || p.video).length;
  const buttons =
    (playable === phrases.length
      ? "with a Play button each"
      : playable === 0
        ? "WITHOUT a Play button: they play only in LingoChunk or at their " +
          "source, through the links on the card"
        : `with a Play button on ${playable} of ${phrases.length}; the others ` +
          "play only in LingoChunk or at their source, through the links on the card") +
    (phrases.some((p) => p.video)
      ? " (a YouTube phrase plays in YouTube's own player on the card; some " +
        "chats, Claude among them, may show only its Watch on YouTube link)"
      : "");
  return (
    lines.join("\n") +
    "\n\nIn ChatGPT, Claude and other clients that draw cards the user now " +
    `sees these phrases ${buttons}. Do not list them again there. ` +
    (playable ? `${whenSpeaking()} In a written chat, say` : "Say") +
    " one short thing about them" +
    (playable ? " and ask what the user heard" : "") +
    ". In a client without cards, spoken or written, there is nothing to " +
    "press: give each phrase with its link instead."
  );
}

const clock = (seconds: number): string => {
  const s = Math.floor(seconds);
  const pad = (n: number) => String(n).padStart(2, "0");
  const rest = `${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`;
  return s >= 3600 ? `${Math.floor(s / 3600)}:${rest}` : rest.replace(/^0/, "");
};

/** A phrase as a talk shows it. */
export interface TalkPhrase extends Phrase {
  /** The words the talk is about, as they stand in the line, to mark them. */
  focus: string[];
  /** The words stay covered until the line has been played. */
  covered: boolean;
  /** The episode, and where in it. */
  where: string;
}

/** `cover`: listen before you read. Never on YouTube, whose player does not
 *  always tell the card that it has played. `named`: with the episode, which a
 *  card about one part of it has in its heading. */
export function talkPhrase(
  phrase: Phrase,
  focus: string[],
  { cover, named }: { cover: boolean; named: boolean },
): TalkPhrase {
  return {
    ...phrase,
    focus,
    covered: cover && phrase.playable,
    where: [named && phrase.title ? brief(phrase.title, 80) : null, clock(phrase.start + PAD_BEFORE)]
      .filter(Boolean)
      .join(" · "),
  };
}

function moreLines(phrases: Phrase[], highlight: string | undefined) {
  const title =
    phrases.length === 1
      ? "One more real line"
      : phrases.length === 2
        ? "Two more real lines"
        : "More real lines";
  return {
    view: "talk",
    title,
    phrases: phrases.map((p) =>
      talkPhrase(p, highlight ? [highlight] : [], { cover: true, named: true }),
    ),
  };
}

/** Why a phrase did not play, for the learner: the card shows it under the
 *  phrase, so it holds no status, code or server text. */
function soundProblem(err: unknown): string {
  if (err instanceof ClipTooLargeError) {
    return "This phrase cannot play here. Open it in LingoChunk.";
  }
  if (err instanceof ApiError) {
    if (err.status === 429) {
      const minutes = Math.ceil((err.retryAfter ?? 3600) / 60);
      return (
        "You have played a lot of phrases this hour. Try again in " +
        `${minutes} ${minutes === 1 ? "minute" : "minutes"}.`
      );
    }
    if (err.status === 401) return "LingoChunk is no longer connected. Connect it again.";
    if (err.status >= 400 && err.status < 500) {
      return "This phrase cannot play here. Open it in LingoChunk.";
    }
  }
  return "The sound did not arrive. Click on Play to try again.";
}

/** What went wrong, for the model. */
export type ToError = (err: unknown) => CallToolResult;

export function registerPhrasePlayer(
  server: McpServer,
  client: LingoChunkClient,
  origin: string,
  mediaOrigin: string | null,
  errorResult: ToError,
): void {
  const card = (uri: string) => ({
    contents: [
      {
        uri,
        mimeType: CARD_MIME,
        text: CARD_HTML,
        // Sound arrives as data through get_phrase_audio. The outside
        // addresses are YouTube's player, in a frame of its own, and the
        // one place where the episodes' own videos are stored.
        _meta: {
          ui: {
            prefersBorder: false,
            csp: {
              frameDomains: [YOUTUBE_PLAYER],
              ...(mediaOrigin ? { resourceDomains: [mediaOrigin] } : {}),
            },
          },
        },
      },
    ],
  });
  server.registerResource(
    "lingochunk-card",
    CARD_URI,
    { title: "LingoChunk card", mimeType: CARD_MIME },
    () => card(CARD_URI),
  );
  // ChatGPT keeps the tools it was first given until someone refreshes them,
  // so it asks for that day's card after a newer server is live. It gets
  // today's card, the one that fits today's answers.
  server.registerResource(
    "lingochunk-card-by-older-address",
    new ResourceTemplate(OLDER_CARDS, { list: undefined }),
    { title: "LingoChunk card", mimeType: CARD_MIME },
    (uri) => card(uri.href),
  );

  server.registerTool(
    "play_phrases",
    {
      title: "Play phrases",
      description:
        "Show phrases from the user's library with a Play button each, so " +
        "they listen to the REAL speaker (never a made-up voice). Use it " +
        "when the user wants to hear, listen to or practise a word or " +
        "phrase, and whenever you talk about a line of their episodes. Not " +
        "for a line start_talk has just shown: its card has the Play. " +
        "Give EITHER 'find' (a dictionary word such as 'obwohl', or part " +
        "of a phrase) with 'language', OR 'lines' (exact sentences by " +
        "submission_id and position, from get_transcript or " +
        "search_examples). The text on the card comes from the transcript, " +
        "not from you. In a voice chat, stay silent while they listen.",
      inputSchema: {
        find: z
          .string()
          .trim()
          .min(1)
          .max(200)
          .optional()
          .describe("A word in its dictionary form, or part of a phrase."),
        language: z
          .string()
          .transform((v) => v.toLowerCase())
          .optional()
          .describe("Language of 'find', ISO 639-1, e.g. 'de'."),
        lines: z
          .array(
            z.object({
              submission_id: z.string().min(1),
              position: z.number().int().min(1),
            }),
          )
          .min(1)
          .max(6)
          .optional()
          .describe("Exact sentences to play, in this order."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(6)
          .optional()
          .describe("How many phrases 'find' shows; 3 when left out."),
        listen_first: z
          .boolean()
          .optional()
          .describe(
            "In a talk: the words of each line stay covered until the user " +
              "has played it, so they listen before they read.",
          ),
        highlight: z
          .string()
          .trim()
          .max(150)
          .optional()
          .describe(
            "With 'listen_first': the word or phrase the talk is about, as it " +
              "stands in these lines, to mark it.",
          ),
      },
      _meta: CARD_META,
    },
    async ({ find, language, lines, limit, listen_first, highlight }) => {
      if (!find && !lines) {
        return errorResult(new Error("play_phrases needs 'find' or 'lines'."));
      }
      try {
        const hits = lines
          ? await readLines(client, lines)
          : await findPhrases(client, find!, language, limit ?? 3);
        if (hits.length === 0) {
          return {
            content: [
              {
                type: "text",
                text:
                  "Nothing in the user's library matches. Say so, and offer " +
                  "another word or form; do not invent a phrase.",
              },
            ],
            structuredContent: {
              view: "none",
              title: "Nothing found",
              line: find
                ? `No phrase with “${brief(find, 60)}” in your library yet.`
                : "These phrases are not in your library.",
            },
          };
        }
        const phrases = hits.map((hit) => toPhrase(hit, origin));
        await markFilms(client, phrases, mediaOrigin);
        if (listen_first) {
          return {
            content: [{ type: "text", text: phrasesText(phrases) }],
            structuredContent: moreLines(phrases, highlight),
          };
        }
        return {
          content: [{ type: "text", text: phrasesText(phrases) }],
          structuredContent: {
            view: "phrases",
            title: find && !lines ? `Real phrases with “${brief(find, 60)}”` : "Listen",
            line: "Real speakers from your library",
            phrases,
          },
        };
      } catch (err) {
        // A network failure names the address it tried, which on the hosted
        // server is an internal one.
        return errorResult(
          err instanceof ApiError
            ? err
            : new Error("LingoChunk is not reachable right now. Try again in a minute."),
        );
      }
    },
  );

  server.registerTool(
    "get_phrase_audio",
    {
      title: "Get a phrase's sound",
      description:
        "Used by the Play button on the phrase card. Never call it " +
        "yourself: it answers with raw sound data that you cannot hear. " +
        "Call play_phrases instead.",
      inputSchema: {
        submission_id: z.string().min(1),
        start: z.number().min(0),
        end: z.number().gt(0),
      },
      _meta: {
        ui: { visibility: ["app"] },
        "openai/widgetAccessible": true,
        "openai/visibility": "private",
      },
    },
    async ({ submission_id, start, end }) => {
      if (!(start < end) || end - start > MAX_CLIP_SECONDS + 0.001) {
        return {
          content: [{ type: "text", text: "This phrase is too long to play here." }],
          isError: true,
        };
      }
      try {
        const clip = await client.getAudioClip(
          submission_id,
          start,
          end,
          MAX_PHRASE_BYTES,
        );
        return {
          content: [{ type: "text", text: "Sound sent to the card." }],
          structuredContent: {
            media_type: clip.contentType,
            data: clip.data.toString("base64"),
          },
        };
      } catch (err) {
        return { content: [{ type: "text", text: soundProblem(err) }], isError: true };
      }
    },
  );

  server.registerTool(
    "get_phrase_video",
    {
      title: "Get a phrase's video",
      description:
        "Used by the Play button on the phrase card. Never call it " +
        "yourself: it answers with an address that only the card can show. " +
        "Call play_phrases instead.",
      inputSchema: { submission_id: z.string().min(1) },
      _meta: {
        ui: { visibility: ["app"] },
        "openai/widgetAccessible": true,
        "openai/visibility": "private",
      },
    },
    async ({ submission_id }) => {
      const film = await ownVideo(client, submission_id, mediaOrigin).catch(() => null);
      // The card then plays the phrase's sound, so this is no fault to show.
      return film
        ? {
            content: [{ type: "text", text: "Video sent to the card." }],
            structuredContent: film,
          }
        : { content: [{ type: "text", text: "No video for this phrase." }], isError: true };
    },
  );
}

// --- The overview ----------------------------------------------------------

interface LibraryItem {
  title: string;
  learning_language: string;
}

export interface Choice {
  title: string;
  line: string;
  /** Said in the chat, as the user, when they click on it. Never holds a
   *  title or a line: other people write those, and here they would speak
   *  with the user's voice. `line` is only shown. */
  prompt?: string;
  /** Opened instead, when the choice lives in the app. */
  url?: string;
}

function languageName(code: string): string {
  try {
    return new Intl.DisplayNames(["en"], { type: "language" }).of(code) ?? code;
  } catch {
    return code;
  }
}

/** The language most of the newest episodes are in. */
function mainLanguage(items: LibraryItem[]): string {
  const counts = new Map<string, number>();
  for (const { learning_language: l } of items) counts.set(l, (counts.get(l) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1])[0]![0];
}

export function startChoices(items: LibraryItem[] | null, origin: string): Choice[] {
  // Null: the library could not be read, so the menu names nothing from it.
  if (items && items.length === 0) {
    return [
      {
        title: "Choose your first episode",
        line: "Your library is empty. Pick one on LingoChunk, then come back here.",
        url: `${origin}/discover`,
      },
    ];
  }
  const main = items && mainLanguage(items);
  const language = main ? `${languageName(main)} ` : "";
  const title = items?.find((i) => i.learning_language === main)?.title;
  const latest = title ? brief(title) : null;
  return [
    {
      title: "Listen to real phrases",
      line: "Short lines from real speakers, with a Play button",
      prompt: `Play me three useful everyday ${language}phrases from my library.`,
    },
    {
      title: "Talk about an episode",
      line: latest ?? "Listen to a real line, then use it yourself",
      prompt: `Let's talk about my newest ${language}episode.`,
    },
    {
      title: "Quiz me on my words",
      line: `The ${language}words you are learning now`,
      prompt: `Quiz me on the ${language}words I am learning. One question at a time, and play me a real phrase for each word.`,
    },
    {
      title: "Make flashcards",
      line: "From the useful phrases in an episode",
      prompt: `Suggest five useful phrases from my newest ${language}episode for flashcards, and ask me before you add them.`,
    },
    {
      title: "See how I am doing",
      line: "Today, your streak and your words",
      prompt: "How is my language study going? Show me today, my streak and my words.",
    },
  ];
}

/** whats_possible: the menu, drawn from the user's own library where the
 *  connection may read it. Without that permission the menu still comes. */
export async function whatsPossible(
  client: LingoChunkClient,
  origin: string,
): Promise<CallToolResult> {
  const library = await client.listLibrary({ limit: 50 }).then(
    (answer) => (answer as { items: LibraryItem[] }).items,
    () => null,
  );
  const guide = { type: "text" as const, text: GUIDES.overview.body };
  const choices = startChoices(library, origin);
  return {
    content: [
      {
        type: "text",
        text:
          "In ChatGPT, Claude and other clients that draw cards the user now " +
          "sees a menu to click on: " +
          choices.map((c) => c.title).join("; ") +
          ". There, say one friendly sentence and ask what they would like; " +
          "do not repeat the menu. In a client without cards, give the menu " +
          "yourself, following the guide below.\n\n" +
          guide.text,
      },
    ],
    structuredContent: {
      view: "start",
      title: "What would you like to do?",
      line:
        library?.length === 0
          ? "Let's get you something to listen to."
          : "Click on one, or just ask in your own words.",
      choices,
    },
  };
}
