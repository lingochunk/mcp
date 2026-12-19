/** Transcript answers that fit in one tool result.
 *
 *  The API returns a whole transcript slice in one response, every field on
 *  every sentence. For an episode longer than about ten minutes that is more
 *  than a chat client accepts from one tool call (measured: a 9-minute
 *  episode is about 24k tokens as indented JSON, a 30-minute one 60k to
 *  150k), and the client then truncates or drops the answer. So the tool
 *  answers in pages under a token budget, with `next_from_sentence` to carry
 *  on, and by default leaves out the fields only annotation work needs. */

/** What one page may take, in estimated tokens and in characters, its own
 *  fields included. Clients cap a tool result differently: Claude Code warns
 *  at 10k tokens, stops at 25k and moves text over 50,000 characters into a
 *  file; claude.ai takes about 150,000 characters; Codex budgets 10k tokens
 *  by default. A page stays under both numbers here (the one exception: a
 *  single sentence longer than a page comes alone on its page). */
export const TRANSCRIPT_PAGE_TOKENS = 10_000;
export const TRANSCRIPT_PAGE_CHARS = 30_000;

/** Positions fetched first for a page: more than any page holds (a page
 *  holds at most a few hundred sentences), so a page is rarely short for
 *  lack of fetched rows, while a long episode is not sent whole on every
 *  page. */
export const TRANSCRIPT_FETCH_SENTENCES = 600;

/** A rough token count that errs high for non-Latin scripts: about four ASCII
 *  characters per token, and up to one token per character elsewhere (CJK
 *  is close to one per character; Cyrillic and Greek take fewer). */
export function estimateTokens(text: string): number {
  let ascii = 0;
  let other = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 128) ascii++;
    // A surrogate pair is one character: count it once, on its high half.
    else if (code < 0xdc00 || code > 0xdfff) other++;
  }
  return Math.ceil(ascii / 4 + other * 0.8);
}

export type TranscriptDetail = "compact" | "full";

interface ApiSentence {
  position: number;
  start?: number;
  end?: number;
  speaker?: string | null;
  lang?: string | null;
  text?: string;
  translation?: string | null;
  example_from_position?: number | null;
  example_to_position?: number | null;
  source_url?: string | null;
  [key: string]: unknown;
}

export interface ApiTranscriptSlice {
  submission_id?: string;
  transcript_state?: string;
  total_sentences?: number;
  sentences?: ApiSentence[];
  credit?: unknown;
  [key: string]: unknown;
}

/** The slice arguments the tool takes and passes on to the API. */
export interface TranscriptQuery {
  from_sentence?: number;
  to_sentence?: number;
  from_time?: number;
  to_time?: number;
}

/** One GET of the API's transcript slice. */
export type FetchSlice = (query: TranscriptQuery) => Promise<ApiTranscriptSlice>;

function round2(value: number | undefined): number | undefined {
  return typeof value === "number" ? Math.round(value * 100) / 100 : value;
}

/** The language most sentences are in, named once for the page. */
function mainLanguage(sentences: ApiSentence[]): string | undefined {
  const counts = new Map<string, number>();
  for (const s of sentences) {
    if (s.lang) counts.set(s.lang, (counts.get(s.lang) ?? 0) + 1);
  }
  let best: string | undefined;
  let bestCount = 0;
  for (const [lang, count] of counts) {
    if (count > bestCount) {
      best = lang;
      bestCount = count;
    }
  }
  return best;
}

/** A sentence with only what reading, quoting and card-making need: no
 *  sentence_id or display (annotation anchors), no null fields, the language
 *  only where it differs from the page's, times to the hundredth. */
function compactSentence(
  s: ApiSentence,
  language: string | undefined,
): Record<string, unknown> {
  const out: Record<string, unknown> = {
    position: s.position,
    start: round2(s.start),
    end: round2(s.end),
  };
  if (s.speaker) out.speaker = s.speaker;
  out.text = s.text;
  if (s.translation != null) out.translation = s.translation;
  if (s.lang && s.lang !== language) out.lang = s.lang;
  if (s.example_from_position != null) {
    out.example_from_position = s.example_from_position;
    out.example_to_position = s.example_to_position;
  }
  if (s.source_url) out.source_url = s.source_url;
  return out;
}

/** The sentences that fit one page, from the start of `rows`. */
function fitPage(
  rows: ApiSentence[],
  detail: TranscriptDetail,
  budget: number,
  charBudget: number,
): { page: Record<string, unknown>[]; language: string | undefined } {
  const language = mainLanguage(rows);
  const page: Record<string, unknown>[] = [];
  let used = 0;
  let usedChars = 0;
  for (const row of rows) {
    const sentence = detail === "full" ? row : compactSentence(row, language);
    const json = JSON.stringify(sentence);
    const cost = estimateTokens(json) + 1;
    // Always at least one sentence, so a page is never empty: a sentence
    // longer than a whole page comes alone on its page.
    if (
      page.length > 0 &&
      (used + cost > budget || usedChars + json.length + 1 > charBudget)
    ) {
      break;
    }
    page.push(sentence);
    used += cost;
    usedChars += json.length + 1;
  }
  return { page, language };
}

/** The room the page's own fields take beside the sentences (the credit can
 *  be a few hundred characters), with some to spare for returned and
 *  next_from_sentence. */
function envelopeRoom(envelope: ApiTranscriptSlice): { tokens: number; chars: number } {
  const json = JSON.stringify(envelope);
  return { tokens: estimateTokens(json) + 60, chars: json.length + 200 };
}

/** One page of a transcript range: the sentences that fit, and where the next
 *  page starts.
 *
 *  It fetches the first TRANSCRIPT_FETCH_SENTENCES positions of the range.
 *  When those fill a page, the next page starts at the first sentence left
 *  out. When they do not (the end of the episode, or a time window with few
 *  sentences in them), it fetches the rest of the range as well, so the
 *  answer never stops early: positions can have gaps (a position can be
 *  higher than total_sentences) and speech can overlap in time, so neither
 *  the count nor the timestamps say where a range ends. The API filters by
 *  time before answering, so the second fetch of a time window is small.
 *  Anything that is not a ready transcript passes through. */
export async function readTranscriptPage(
  fetchSlice: FetchSlice,
  range: TranscriptQuery,
  detail: TranscriptDetail,
  budget = TRANSCRIPT_PAGE_TOKENS,
  charBudget = TRANSCRIPT_PAGE_CHARS,
): Promise<Record<string, unknown>> {
  const first = range.from_sentence ?? 1;
  const headEnd = first + TRANSCRIPT_FETCH_SENTENCES - 1;
  const wholeRange = range.to_sentence !== undefined && range.to_sentence <= headEnd;
  const head = await fetchSlice(wholeRange ? range : { ...range, to_sentence: headEnd });
  let rows = Array.isArray(head.sentences) ? head.sentences : undefined;
  if (!rows || (head.transcript_state !== undefined && head.transcript_state !== "ready")) {
    return { ...head, next_from_sentence: null };
  }
  const total = typeof head.total_sentences === "number" ? head.total_sentences : undefined;
  const timed = range.from_time !== undefined || range.to_time !== undefined;
  // From position 1 with no time window, a head holding every sentence of
  // the transcript proves there is nothing after it.
  const sawAll = !timed && first === 1 && total !== undefined && rows.length >= total;
  const envelope: ApiTranscriptSlice = { ...head };
  delete envelope.sentences;
  const room = envelopeRoom(envelope);
  const pageBudget = Math.max(budget - room.tokens, 1);
  const pageChars = Math.max(charBudget - room.chars, 1);
  let fitted = fitPage(rows, detail, pageBudget, pageChars);
  if (!wholeRange && !sawAll && fitted.page.length === rows.length) {
    const tail = await fetchSlice({ ...range, from_sentence: headEnd + 1 });
    if (Array.isArray(tail.sentences) && tail.sentences.length > 0) {
      rows = rows.concat(tail.sentences);
      fitted = fitPage(rows, detail, pageBudget, pageChars);
    }
  }
  if (rows.length === 0) {
    return { ...head, next_from_sentence: null };
  }
  const { page, language } = fitted;
  const next = page.length < rows.length ? rows[page.length]!.position : null;
  delete envelope.credit;
  return {
    ...envelope,
    ...(detail === "compact" && language ? { language } : {}),
    returned: {
      from_sentence: rows[0]!.position,
      to_sentence: rows[page.length - 1]!.position,
      count: page.length,
    },
    next_from_sentence: next,
    credit: head.credit,
    sentences: page,
  };
}
