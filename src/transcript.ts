/** Transcript answers that fit in one tool result.
 *
 *  The API returns a whole transcript slice in one response, every field on
 *  every sentence. For an episode longer than about ten minutes that is more
 *  than a chat client accepts from one tool call (measured: a 9-minute
 *  episode is about 24k tokens as indented JSON, a 30-minute one 60k to
 *  150k), and the client then truncates or drops the answer. So the tool
 *  answers in pages under a token budget, with `next_from_sentence` to carry
 *  on, and by default leaves out the fields only annotation work needs. */

/** What one page of sentences may take, in estimated tokens and in
 *  characters. Clients cap a tool result differently: Claude Code warns at
 *  10k tokens, stops at 25k and moves text over 50,000 characters into a
 *  file; claude.ai takes about 150,000 characters; Codex budgets 10k tokens
 *  by default. A page stays under both numbers here. */
export const TRANSCRIPT_PAGE_TOKENS = 10_000;
export const TRANSCRIPT_PAGE_CHARS = 30_000;

/** Sentences fetched from the API per call when the caller gave no time
 *  window: more than any page holds, so a page is never short for lack of
 *  fetched rows, while a long episode is not sent whole on every page. */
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

/** The query the tool sends, and whether it capped the caller's range. */
export interface TranscriptQuery {
  from_sentence?: number;
  to_sentence?: number;
  from_time?: number;
  to_time?: number;
}

export function transcriptQuery(range: TranscriptQuery): {
  query: TranscriptQuery;
  cappedTo: number | undefined;
} {
  const query = { ...range };
  // With a start time the first position is unknown, so a positional cap
  // could stop short of the window: fetch the window as asked.
  if (range.from_time !== undefined) return { query, cappedTo: undefined };
  const first = range.from_sentence ?? 1;
  const cap = first + TRANSCRIPT_FETCH_SENTENCES - 1;
  if (range.to_sentence !== undefined && range.to_sentence <= cap) {
    return { query, cappedTo: undefined };
  }
  query.to_sentence = cap;
  return { query, cappedTo: cap };
}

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

/** One page of a transcript slice: the sentences that fit the budget, and
 *  where to carry on. Anything that is not a ready slice passes through. */
export function pageTranscript(
  slice: ApiTranscriptSlice,
  detail: TranscriptDetail,
  cappedTo: number | undefined,
  budget = TRANSCRIPT_PAGE_TOKENS,
  charBudget = TRANSCRIPT_PAGE_CHARS,
): Record<string, unknown> {
  const fetched = Array.isArray(slice.sentences) ? slice.sentences : undefined;
  if (!fetched || fetched.length === 0) {
    return { ...slice, next_from_sentence: null };
  }
  const language = mainLanguage(fetched);
  const shaped = fetched.map((s) =>
    detail === "full" ? s : compactSentence(s, language),
  );
  const page: Record<string, unknown>[] = [];
  let used = 0;
  let usedChars = 0;
  for (const sentence of shaped) {
    const json = JSON.stringify(sentence);
    const cost = estimateTokens(json) + 1;
    // Always at least one sentence, so a page can never be empty.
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
  const last = fetched[page.length - 1]!;
  const total =
    typeof slice.total_sentences === "number" ? slice.total_sentences : undefined;
  let next: number | null = null;
  if (page.length < fetched.length) {
    next = fetched[page.length]!.position;
  } else if (
    cappedTo !== undefined &&
    last.position >= cappedTo &&
    (total === undefined || cappedTo < total)
  ) {
    next = cappedTo + 1;
  }
  const rest: ApiTranscriptSlice = { ...slice };
  delete rest.sentences;
  delete rest.credit;
  return {
    ...rest,
    ...(detail === "compact" && language ? { language } : {}),
    returned: {
      from_sentence: fetched[0]!.position,
      to_sentence: last.position,
      count: page.length,
    },
    next_from_sentence: next,
    credit: slice.credit,
    sentences: page,
  };
}
