import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { LingoChunkClient } from "../src/client.js";
import { loadHttpConfig } from "../src/config.js";
import { registerTools } from "../src/tools.js";
import { curlFor, DEFAULT_FILE_HOSTS, hostAllowed, MAX_CARRY_BYTES } from "../src/uploads.js";

/** Storage is a real server, so what the carrier sends is what a server sees;
 *  the API and the chat's file host are stood in for. */
let storage: Server;
let storageUrl = "";
let storageStatus = 200;
const stored: { method?: string; headers: IncomingMessage["headers"]; body: string }[] = [];

beforeAll(async () => {
  storage = createServer((req, res) => {
    let body = "";
    req.on("data", (d: Buffer) => (body += d.toString()));
    req.on("end", () => {
      stored.push({ method: req.method, headers: req.headers, body });
      res.writeHead(storageStatus).end("<Error/>");
    });
  });
  await new Promise<void>((done) => storage.listen(0, "127.0.0.1", done));
  storageUrl = `http://127.0.0.1:${(storage.address() as AddressInfo).port}/file?sig=abc`;
});
afterAll(() => new Promise((done) => storage.close(done)));

const FILE_URL = "https://files.oaiusercontent.com/file-1?sig=secret";
const PAGE = "https://app.test/send.html#s3cret";
const OPEN = { upload_id: "u1", status: "waiting", expires_at: "2026-12-24T00:00:00Z", max_bytes: 10, accepted: [".mp3"] };

interface Seen {
  url: string;
  body: Record<string, unknown> | undefined;
  init: RequestInit;
}
let seen: Seen[];
let source: () => Response | Promise<Response>;
let finish: () => Response | Promise<Response>;
let created: (body: Record<string, unknown>) => Response;
let handlers: Map<string, { run: (a: object) => Promise<CallToolResult>; schema: z.ZodRawShape; meta?: object }>;
let stderr: string;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const audio = (text = "hello", headers: Record<string, string> = {}) =>
  new Response(text, { headers: { "content-length": String(text.length), "content-type": "audio/mpeg", ...headers } });

function register(mode: "local" | "remote", hosts?: readonly string[]): void {
  handlers = new Map();
  const server = {
    registerTool(name: string, config: { inputSchema: z.ZodRawShape; _meta?: object }, run: (a: object) => Promise<CallToolResult>) {
      handlers.set(name, { run, schema: config.inputSchema, meta: config._meta });
    },
    registerResource() {},
  } as unknown as McpServer;
  const config = { baseUrl: "https://api.test", token: "lcp_test", clipDir: "" };
  registerTools(server, new LingoChunkClient(config), config, mode, "https://app.test", null, hosts);
}

beforeEach(() => {
  seen = [];
  stored.length = 0;
  storageStatus = 200;
  stderr = "";
  source = () => audio();
  finish = () => json({ ...OPEN, status: "received", submission_id: "sub1" });
  created = (body) =>
    json({
      ...OPEN,
      page_url: PAGE,
      ...(body.file_name
        ? { status: "sending", put: { url: storageUrl, headers: { "Content-Type": "audio/mpeg" }, expires_in: 900 } }
        : {}),
    });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL, init: RequestInit = {}) => {
      const url = String(input);
      const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
      seen.push({ url, body, init });
      if (!url.startsWith("https://api.test")) return source();
      if (url.endsWith("/finish")) return finish();
      if (init.method === "POST") return created(body ?? {});
      return json({ ...OPEN, status: "waiting", problem: "Empty file" });
    }),
  );
  vi.spyOn(process.stderr, "write").mockImplementation((text) => {
    stderr += String(text);
    return true;
  });
  register("remote");
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function call(name: string, args: object): Promise<Record<string, unknown> & { text: string; isError?: boolean }> {
  const tool = handlers.get(name)!;
  const result = await tool.run(z.object(tool.schema).parse(args));
  const text = (result.content[0] as { text: string }).text;
  return { ...(result.isError ? {} : (JSON.parse(text) as object)), text, isError: result.isError };
}
const attached = (more: object = {}) => ({
  native_language: "en",
  file: { download_url: FILE_URL, file_id: "f1", mime_type: "audio/mpeg", file_name: "class.mp3", ...more },
});
const toApi = () => seen.filter((s) => s.url.startsWith("https://api.test"));

describe("start_upload by link", () => {
  it("answers with the link for the user, in any client", async () => {
    const got = await call("start_upload", { native_language: " EN ", learning_language: "de", title: "Class" });
    expect(toApi()[0]!.body).toEqual({ native_language: "en", learning_language: "de", title: "Class" });
    expect(got.page_url).toBe(PAGE);
    expect(got.next).toContain("Give the user page_url");
    expect(got).not.toHaveProperty("submission_id");
  });

  it("gives a client that can run commands the command", async () => {
    const got = await call("start_upload", { native_language: "en", file_name: "it's mine.mp3", size_bytes: 5 });
    expect(got.curl).toBe(
      `curl --globoff --fail-with-body -T 'it'\\''s mine.mp3' -H 'Content-Type: audio/mpeg' '${storageUrl}'`,
    );
    expect(got.next).toContain("finish_upload");
    // The link stays the way out.
    expect(got.page_url).toBe(PAGE);
    expect(got).not.toHaveProperty("put");
  });

  it("explains a plan without this as a plan matter, not a token's", async () => {
    created = () => json({ detail: "Not on your plan.", code: "byo_enrichment_not_available" }, 403);
    const got = await call("start_upload", { native_language: "en" });
    expect(got.isError).toBe(true);
    expect(got.text).toContain("in the LingoChunk app");
    expect(got.text).not.toContain("Mint a new token");
  });
});

describe("a file the chat hands over", () => {
  it("is carried to storage and becomes an episode in one call", async () => {
    const got = await call("start_upload", { ...attached(), learning_language: "de" });
    expect(got).toMatchObject({ status: "received", submission_id: "sub1" });
    expect(toApi()[0]!.body).toEqual({
      native_language: "en",
      learning_language: "de",
      file_name: "class.mp3",
      size_bytes: 5,
      content_type: "audio/mpeg",
    });
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ method: "PUT", body: "hello" });
    // The exact length, never chunked: storage signed it.
    expect(stored[0]!.headers["content-length"]).toBe("5");
    expect(stored[0]!.headers["transfer-encoding"]).toBeUndefined();
    expect(stored[0]!.headers.authorization).toBeUndefined();
    // The user's token goes to LingoChunk alone, and no redirect is followed.
    const toChat = seen.find((s) => s.url === FILE_URL)!;
    expect(new Headers(toChat.init.headers).get("authorization")).toBeNull();
    expect(toChat.init.redirect).toBe("error");
  });

  it("gets a name from its type when it has none", async () => {
    await call("start_upload", attached({ file_name: undefined, mime_type: "audio/mp4; codecs=x" }));
    expect(toApi()[0]!.body).toMatchObject({ file_name: "recording.m4a", content_type: "audio/mp4" });
  });

  it.each([
    "https://169.254.169.254/latest/meta-data",
    "https://localhost/x",
    "http://files.oaiusercontent.com/x",
    "https://files.oaiusercontent.com:8443/x",
    "https://files.oaiusercontent.com.evil.example/x",
    "https://evil.example/files.oaiusercontent.com",
    "https://files.oaiusercontent.com@evil.example/x",
    "https://oaiusercontent.com/x",
    "file:///etc/passwd",
    "not an address",
  ])("is never fetched from %s; the user gets the link", async (download_url) => {
    const got = await call("start_upload", attached({ download_url }));
    expect(seen.map((s) => s.url)).toEqual(["https://api.test/api/v1/uploads"]);
    expect(got.page_url).toBe(PAGE);
    expect(got.next).toContain("was not taken");
  });

  it("names a refused host in the log, and nothing else of the address", async () => {
    await call("start_upload", attached({ download_url: "https://cdn.other.example/a?sig=secret" }));
    expect(stderr).toContain("cdn.other.example");
    expect(stderr).not.toContain("secret");
  });

  it.each([
    ["gone", () => new Response("no", { status: 403 })],
    ["of unknown size", () => new Response("hello")],
    ["compressed", () => audio("hello", { "content-encoding": "gzip" })],
    ["too large", () => audio("hello", { "content-length": String(MAX_CARRY_BYTES + 1) })],
    ["unreachable", () => Promise.reject(new TypeError("fetch failed"))],
  ])("that is %s leaves the user the link", async (_, answer) => {
    source = answer;
    const got = await call("start_upload", attached());
    expect(got.page_url).toBe(PAGE);
    expect(toApi()).toHaveLength(1);
    expect(stored).toHaveLength(0);
  });

  it("that storage refuses leaves the user the link, and makes no episode", async () => {
    storageStatus = 403;
    const got = await call("start_upload", attached());
    expect(got).toMatchObject({ status: "sending", page_url: PAGE });
    expect(got.next).toContain("did not get through");
    expect(got).not.toHaveProperty("put");
    expect(seen.some((s) => s.url.endsWith("/finish"))).toBe(false);
  });

  it("whose finish fails is not lost: the assistant finishes it", async () => {
    finish = () => Promise.reject(new TypeError("fetch failed"));
    const got = await call("start_upload", attached());
    expect(got.isError).toBeUndefined();
    expect(got).toMatchObject({ upload_id: "u1", page_url: PAGE });
    expect(got.next).toContain("finish_upload");
    expect(got).not.toHaveProperty("put");
  });

  it("whose finish is slow is answered for while the client still listens", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      finish = () => new Promise(() => undefined);
      const answered = call("start_upload", attached());
      await vi.waitFor(() => expect(seen.some((s) => s.url.endsWith("/finish"))).toBe(true));
      await vi.advanceTimersByTimeAsync(12_000);
      expect((await answered).next).toContain("finish_upload");
    } finally {
      vi.useRealTimers();
    }
  });

  it("the server will not have is an error with its reason", async () => {
    created = () => json({ detail: "The file is too large.", code: "file_too_large" }, 413);
    const got = await call("start_upload", attached());
    expect(got.isError).toBe(true);
    expect(got.text).toContain("The file is too large.");
    expect(stored).toHaveLength(0);
  });

  it("is offered on the hosted server alone", () => {
    expect(handlers.get("start_upload")!.meta).toEqual({ "openai/fileParams": ["file"] });
    register("local");
    expect(handlers.get("start_upload")!.schema).not.toHaveProperty("file");
    expect(handlers.get("start_upload")!.meta).toBeUndefined();
  });
});

describe("following an upload", () => {
  it("passes on why a file could not be used", async () => {
    const got = await call("get_upload", { upload_id: "u1" });
    expect(got.problem).toBe("Empty file");
    expect(got.next).toContain("another file at the same link");
  });

  it("finishes one the assistant sent", async () => {
    const got = await call("finish_upload", { upload_id: "u/1" });
    expect(seen[0]!.url).toBe("https://api.test/api/v1/uploads/u%2F1/finish");
    expect(got.next).toContain("get_submission_status");
  });
});

describe("the hosts files may come from", () => {
  it("matches a whole name or everything under one", () => {
    expect(hostAllowed("files.oaiusercontent.com", DEFAULT_FILE_HOSTS)).toBe(true);
    expect(hostAllowed("FILES.OAIUSERCONTENT.COM", DEFAULT_FILE_HOSTS)).toBe(true);
    expect(hostAllowed("evil-oaiusercontent.com", DEFAULT_FILE_HOSTS)).toBe(false);
    expect(hostAllowed("a.files.example.com", ["files.example.com"])).toBe(false);
  });

  it("are read from the environment, and a careless one is refused", () => {
    expect(loadHttpConfig({}).fileHosts).toEqual(DEFAULT_FILE_HOSTS);
    expect(loadHttpConfig({ LINGOCHUNK_FILE_HOSTS: "A.example.com, *.b.example.org" }).fileHosts).toEqual([
      "a.example.com",
      "*.b.example.org",
    ]);
    for (const bad of ["*", "*.com", "https://a.example.com", "10.0.0.1", "a.example.com/x"]) {
      expect(() => loadHttpConfig({ LINGOCHUNK_FILE_HOSTS: bad }), bad).toThrow(/LINGOCHUNK_FILE_HOSTS/);
    }
  });
});

it("curlFor sends every header the address asks for", () => {
  expect(curlFor({ url: "https://s.test/a?b=1&c=2", headers: { A: "1", B: "2" }, expires_in: 1 }, "x.mp3")).toBe(
    "curl --globoff --fail-with-body -T 'x.mp3' -H 'A: 1' -H 'B: 2' 'https://s.test/a?b=1&c=2'",
  );
});
