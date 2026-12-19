import { describe, expect, it } from "vitest";
import {
  TRANSCRIPT_FETCH_SENTENCES,
  TRANSCRIPT_PAGE_CHARS,
  TRANSCRIPT_PAGE_TOKENS,
  estimateTokens,
  pageTranscript,
  transcriptQuery,
  type ApiTranscriptSlice,
} from "../src/transcript.js";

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
    example_from_position: null,
    example_to_position: null,
    source_url: null,
    ...extra,
  };
}

function slice(from: number, to: number, total: number): ApiTranscriptSlice {
  const sentences = [];
  for (let p = from; p <= to; p++) sentences.push(sentence(p));
  return {
    submission_id: "s1",
    transcript_state: "ready",
    total_sentences: total,
    sentences,
    credit: null,
  };
}

describe("transcriptQuery", () => {
  it("caps an open range at the fetch size from its first position", () => {
    expect(transcriptQuery({})).toEqual({
      query: { to_sentence: TRANSCRIPT_FETCH_SENTENCES },
      cappedTo: TRANSCRIPT_FETCH_SENTENCES,
    });
    expect(transcriptQuery({ from_sentence: 101 }).query.to_sentence).toBe(
      100 + TRANSCRIPT_FETCH_SENTENCES,
    );
  });

  it("keeps a range that is already within the fetch size", () => {
    expect(transcriptQuery({ from_sentence: 5, to_sentence: 40 })).toEqual({
      query: { from_sentence: 5, to_sentence: 40 },
      cappedTo: undefined,
    });
  });

  it("never caps a window that starts at a time", () => {
    expect(transcriptQuery({ from_time: 600, to_time: 900 })).toEqual({
      query: { from_time: 600, to_time: 900 },
      cappedTo: undefined,
    });
  });
});

describe("pageTranscript", () => {
  it("fits a long slice into a page under the budget and says where to carry on", () => {
    const { query, cappedTo } = transcriptQuery({});
    const fetched = slice(1, query.to_sentence!, 1080);
    const page = pageTranscript(fetched, "compact", cappedTo);
    const sentences = page.sentences as Record<string, unknown>[];
    expect(sentences.length).toBeGreaterThan(50);
    expect(sentences.length).toBeLessThan(fetched.sentences!.length);
    expect(estimateTokens(JSON.stringify(page))).toBeLessThan(TRANSCRIPT_PAGE_TOKENS + 500);
    expect(JSON.stringify(page).length).toBeLessThan(TRANSCRIPT_PAGE_CHARS + 1_000);
    expect(page.next_from_sentence).toBe(sentences.length + 1);
    expect(page.returned).toEqual({
      from_sentence: 1,
      to_sentence: sentences.length,
      count: sentences.length,
    });
  });

  it("leaves out annotation fields and nulls in compact, keeps them in full", () => {
    const fetched = slice(1, 2, 2);
    const compact = (pageTranscript(fetched, "compact", undefined).sentences as Record<
      string,
      unknown
    >[])[0]!;
    expect(Object.keys(compact)).toEqual([
      "position",
      "start",
      "end",
      "speaker",
      "text",
      "translation",
    ]);
    expect(compact.start).toBe(3.14);
    const full = pageTranscript(fetched, "full", undefined);
    expect(full.sentences).toEqual(fetched.sentences);
    expect(full).not.toHaveProperty("language");
  });

  it("names the page's language once and only a differing sentence's own", () => {
    const fetched = slice(1, 3, 3);
    fetched.sentences![1] = sentence(2, { lang: "en" });
    const page = pageTranscript(fetched, "compact", undefined);
    expect(page.language).toBe("de");
    const langs = (page.sentences as Record<string, unknown>[]).map((s) => s.lang);
    expect(langs).toEqual([undefined, "en", undefined]);
  });

  it("keeps a YouTube line's source_url and a caption example's span", () => {
    const fetched = slice(1, 1, 1);
    fetched.sentences![0] = sentence(1, {
      source_url: "https://www.youtube.com/watch?v=abc123DEF45&t=3s",
      example_from_position: 1,
      example_to_position: 2,
    });
    const s = (pageTranscript(fetched, "compact", undefined).sentences as Record<
      string,
      unknown
    >[])[0]!;
    expect(s.source_url).toBe("https://www.youtube.com/watch?v=abc123DEF45&t=3s");
    expect(s.example_from_position).toBe(1);
    expect(s.example_to_position).toBe(2);
  });

  it("ends the range when the whole fetch fits and nothing was capped", () => {
    const page = pageTranscript(slice(10, 20, 500), "compact", undefined);
    expect(page.next_from_sentence).toBeNull();
    expect((page.sentences as unknown[]).length).toBe(11);
  });

  it("carries on past a capped fetch that fitted whole", () => {
    const page = pageTranscript(slice(1, 30, 900), "compact", 30, 1_000_000, 1_000_000);
    expect(page.next_from_sentence).toBe(31);
  });

  it("ends at the transcript's last sentence even when capped", () => {
    const page = pageTranscript(slice(1, 30, 30), "compact", 30, 1_000_000, 1_000_000);
    expect(page.next_from_sentence).toBeNull();
  });

  it("ends when a capped fetch came back short of the cap", () => {
    const page = pageTranscript(slice(1, 12, 900), "compact", 30, 1_000_000, 1_000_000);
    expect(page.next_from_sentence).toBeNull();
  });

  it("always returns at least one sentence, however long", () => {
    const fetched = slice(1, 2, 2);
    fetched.sentences![0] = sentence(1, { text: "x".repeat(80_000) });
    const page = pageTranscript(fetched, "compact", undefined);
    expect((page.sentences as unknown[]).length).toBe(1);
    expect(page.next_from_sentence).toBe(2);
  });

  it("passes a transcript that is not ready through, with no next page", () => {
    const page = pageTranscript(
      { submission_id: "s1", transcript_state: "processing", total_sentences: 0, sentences: [] },
      "compact",
      600,
    );
    expect(page).toEqual({
      submission_id: "s1",
      transcript_state: "processing",
      total_sentences: 0,
      sentences: [],
      next_from_sentence: null,
    });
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
