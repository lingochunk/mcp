import { describe, expect, it } from "vitest";
import {
  TRANSCRIPT_FETCH_SENTENCES,
  TRANSCRIPT_PAGE_CHARS,
  TRANSCRIPT_PAGE_TOKENS,
  estimateTokens,
  readTranscriptPage,
  type ApiTranscriptSlice,
  type TranscriptQuery,
} from "../src/transcript.js";

type Row = ReturnType<typeof sentence>;

function sentence(position: number, extra: Record<string, unknown> = {}) {
  return {
    position,
    text: `Das ist der Satz Nummer ${position}, und er ist nicht sehr lang.`,
    translation: `This is sentence number ${position}, and it is not very long.`,
    start: position * 3.14159,
    end: position * 3.14159 + 2.5,
    speaker: "SPEAKER_1",
    lang: "de",
    sentence_id: `00000000-0000-4000-8000-${String(position).padStart(12, "0")}`,
    display: `Das ist der Satz Nummer ${position}, und er ist nicht sehr lang.`,
    example_from_position: null as number | null,
    example_to_position: null as number | null,
    source_url: null as string | null,
    ...extra,
  };
}

function rowsAt(positions: number[]): Row[] {
  return positions.map((p) => sentence(p));
}

function range(from: number, to: number): number[] {
  const out = [];
  for (let p = from; p <= to; p++) out.push(p);
  return out;
}

/** The API's transcript slice over `rows`, with its filter rules: positions
 *  inclusive, a sentence kept when it overlaps the time window. Records each
 *  query it answers. */
function fakeApi(rows: Row[], extra: Partial<ApiTranscriptSlice> = {}) {
  const queries: TranscriptQuery[] = [];
  const fetchSlice = async (q: TranscriptQuery): Promise<ApiTranscriptSlice> => {
    queries.push(q);
    const sentences = rows.filter(
      (s) =>
        !(q.from_sentence !== undefined && s.position < q.from_sentence) &&
        !(q.to_sentence !== undefined && s.position > q.to_sentence) &&
        !(q.from_time !== undefined && s.end < q.from_time) &&
        !(q.to_time !== undefined && s.start > q.to_time),
    );
    return {
      submission_id: "s1",
      transcript_state: "ready",
      total_sentences: rows.length,
      sentences: structuredClone(sentences),
      credit: null,
      ...extra,
    };
  };
  return { fetchSlice, queries };
}

const NO_LIMIT = 10_000_000;

/** Every page of a range, following next_from_sentence as the tool's
 *  description tells an agent to. */
async function readAll(
  fetchSlice: (q: TranscriptQuery) => Promise<ApiTranscriptSlice>,
  args: TranscriptQuery,
  budget = TRANSCRIPT_PAGE_TOKENS,
  chars = TRANSCRIPT_PAGE_CHARS,
) {
  const positions: number[] = [];
  const pages: Record<string, unknown>[] = [];
  let from = args.from_sentence;
  for (let i = 0; i < 100; i++) {
    const page = await readTranscriptPage(
      fetchSlice,
      { ...args, ...(from !== undefined ? { from_sentence: from } : {}) },
      "compact",
      budget,
      chars,
    );
    pages.push(page);
    for (const s of page.sentences as { position: number }[]) positions.push(s.position);
    if (page.next_from_sentence === null) return { positions, pages };
    from = page.next_from_sentence as number;
  }
  throw new Error("did not finish in 100 pages");
}

describe("readTranscriptPage", () => {
  it("fits a long episode into a page under both budgets, its own fields included, and says where to carry on", async () => {
    const api = fakeApi(rowsAt(range(1, 1080)));
    const page = await readTranscriptPage(api.fetchSlice, {}, "compact");
    const sentences = page.sentences as Record<string, unknown>[];
    expect(sentences.length).toBeGreaterThan(50);
    expect(estimateTokens(JSON.stringify(page))).toBeLessThanOrEqual(TRANSCRIPT_PAGE_TOKENS);
    expect(JSON.stringify(page).length).toBeLessThanOrEqual(TRANSCRIPT_PAGE_CHARS);
    expect(page.next_from_sentence).toBe(sentences.length + 1);
    expect(page.returned).toEqual({
      from_sentence: 1,
      to_sentence: sentences.length,
      count: sentences.length,
    });
    expect(api.queries).toEqual([{ to_sentence: TRANSCRIPT_FETCH_SENTENCES }]);
  });

  it("reads a whole episode once, in order, ending with null", async () => {
    const api = fakeApi(rowsAt(range(1, 1080)));
    const { positions, pages } = await readAll(api.fetchSlice, {});
    expect(positions).toEqual(range(1, 1080));
    expect(pages.length).toBeGreaterThan(3);
  });

  it("does not stop early when positions skip numbers past total_sentences", async () => {
    // As stored: 60 sentences whose positions run to 136.
    const positions = [...range(1, 30), ...range(107, 136)];
    const api = fakeApi(rowsAt(positions));
    const out = await readAll(api.fetchSlice, {}, NO_LIMIT, NO_LIMIT);
    expect(out.positions).toEqual(positions);
    // And when the gap is wider than one fetch.
    const wide = [...range(1, 10), ...range(900, 910)];
    const wideApi = fakeApi(rowsAt(wide));
    expect((await readAll(wideApi.fetchSlice, {}, NO_LIMIT, NO_LIMIT)).positions).toEqual(wide);
  });

  it("keeps a sentence that overlaps the window even when an earlier position ends later", async () => {
    // Codex's case: 601 sentences, the last starts before the one before it.
    const rows = rowsAt(range(1, 601)).map((s) => ({ ...s, start: s.position - 1, end: s.position }));
    rows[599] = { ...rows[599]!, start: 600, end: 601 };
    rows[600] = { ...rows[600]!, start: 599.5, end: 600.5 };
    const api = fakeApi(rows);
    const { positions } = await readAll(api.fetchSlice, { to_time: 599.75 }, NO_LIMIT, NO_LIMIT);
    expect(positions).toEqual([...range(1, 599), 601]);
  });

  it("carries the time window on to the next page", async () => {
    // Overlapping speech: sentence 3 lies outside [5, 10] although later
    // positions in the window come before it.
    const rows = [
      sentence(1, { start: 0, end: 10, text: "a".repeat(16_000) }),
      sentence(2, { start: 1, end: 10, text: "b".repeat(16_000) }),
      sentence(3, { start: 2, end: 3 }),
    ];
    const api = fakeApi(rows);
    const { positions } = await readAll(api.fetchSlice, { from_time: 5, to_time: 10 });
    expect(positions).toEqual([1, 2]);
  });

  it("finds a late time window, and never fetches the whole episode on each page", async () => {
    const api = fakeApi(rowsAt(range(1, 3000)));
    const startAt = 2000 * 3.14159;
    const { positions } = await readAll(api.fetchSlice, {
      from_time: startAt,
      to_time: startAt + 300,
    });
    const expected = rowsAt(range(1, 3000))
      .filter((s) => s.end >= startAt && s.start <= startAt + 300)
      .map((s) => s.position);
    expect(expected.length).toBeGreaterThan(90);
    expect(positions).toEqual(expected);
    // Each fetch is either one capped head or a time-filtered rest.
    for (const q of api.queries) {
      expect(q.to_sentence !== undefined || q.from_time !== undefined).toBe(true);
    }
  });

  it("asks for a bounded range as given, once", async () => {
    const api = fakeApi(rowsAt(range(1, 100)));
    const page = await readTranscriptPage(api.fetchSlice, { from_sentence: 5, to_sentence: 40 }, "compact");
    expect(api.queries).toEqual([{ from_sentence: 5, to_sentence: 40 }]);
    expect((page.sentences as unknown[]).length).toBe(36);
    expect(page.next_from_sentence).toBeNull();
  });

  it("stops after one fetch when the head holds the whole transcript", async () => {
    const api = fakeApi(rowsAt(range(1, 20)));
    const page = await readTranscriptPage(api.fetchSlice, {}, "compact");
    expect(api.queries.length).toBe(1);
    expect(page.next_from_sentence).toBeNull();
  });

  it("checks for the rest after the head of a later page, and ends there", async () => {
    const api = fakeApi(rowsAt(range(1, 1080)));
    const page = await readTranscriptPage(api.fetchSlice, { from_sentence: 1000 }, "compact");
    expect(api.queries).toEqual([
      { from_sentence: 1000, to_sentence: 999 + TRANSCRIPT_FETCH_SENTENCES },
      { from_sentence: 1000 + TRANSCRIPT_FETCH_SENTENCES },
    ]);
    expect(page.next_from_sentence).toBeNull();
    expect(page.returned).toEqual({ from_sentence: 1000, to_sentence: 1080, count: 81 });
  });

  it("leaves out annotation fields and nulls in compact, keeps them in full", async () => {
    const rows = rowsAt([1, 2]);
    const compact = ((await readTranscriptPage(fakeApi(rows).fetchSlice, {}, "compact"))
      .sentences as Record<string, unknown>[])[0]!;
    expect(Object.keys(compact)).toEqual([
      "position",
      "start",
      "end",
      "speaker",
      "text",
      "translation",
    ]);
    expect(compact.start).toBe(3.14);
    const full = await readTranscriptPage(fakeApi(rows).fetchSlice, {}, "full");
    expect(full.sentences).toEqual(rows);
    expect(full).not.toHaveProperty("language");
  });

  it("names the page's language once and only a differing sentence's own", async () => {
    const rows = rowsAt([1, 2, 3]);
    rows[1] = sentence(2, { lang: "en" });
    const page = await readTranscriptPage(fakeApi(rows).fetchSlice, {}, "compact");
    expect(page.language).toBe("de");
    const langs = (page.sentences as Record<string, unknown>[]).map((s) => s.lang);
    expect(langs).toEqual([undefined, "en", undefined]);
  });

  it("keeps a YouTube line's source_url and a caption example's span", async () => {
    const rows = [
      sentence(1, {
        source_url: "https://www.youtube.com/watch?v=abc123DEF45&t=3s",
        example_from_position: 1,
        example_to_position: 2,
      }),
    ];
    const s = ((await readTranscriptPage(fakeApi(rows).fetchSlice, {}, "compact"))
      .sentences as Record<string, unknown>[])[0]!;
    expect(s.source_url).toBe("https://www.youtube.com/watch?v=abc123DEF45&t=3s");
    expect(s.example_from_position).toBe(1);
    expect(s.example_to_position).toBe(2);
  });

  it("puts a sentence longer than a page alone on its page, and carries on", async () => {
    const rows = rowsAt([1, 2]);
    rows[0] = sentence(1, { text: "x".repeat(80_000) });
    const page = await readTranscriptPage(fakeApi(rows).fetchSlice, {}, "compact");
    expect((page.sentences as unknown[]).length).toBe(1);
    expect(page.next_from_sentence).toBe(2);
  });

  it("passes a transcript that is not ready through, with no next page", async () => {
    const api = fakeApi([], { transcript_state: "processing", total_sentences: 0 });
    const page = await readTranscriptPage(api.fetchSlice, {}, "compact");
    expect(page).toEqual({
      submission_id: "s1",
      transcript_state: "processing",
      total_sentences: 0,
      sentences: [],
      credit: null,
      next_from_sentence: null,
    });
    expect(api.queries.length).toBe(1);
  });

  it("answers an empty window with no sentences and no next page", async () => {
    const api = fakeApi(rowsAt(range(1, 50)));
    const page = await readTranscriptPage(api.fetchSlice, { from_time: 10_000 }, "compact");
    expect(page.sentences).toEqual([]);
    expect(page.next_from_sentence).toBeNull();
  });
});

describe("estimateTokens", () => {
  it("counts about four ASCII characters per token", () => {
    expect(estimateTokens("abcd".repeat(100))).toBe(100);
  });

  it("errs high for non-Latin scripts and counts a surrogate pair once", () => {
    expect(estimateTokens("你好")).toBe(2);
    expect(estimateTokens("😀")).toBe(1);
  });
});
