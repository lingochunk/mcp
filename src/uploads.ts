import http from "node:http";
import https from "node:https";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream } from "node:stream/web";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type {
  CreateUploadBody,
  LingoChunkClient,
  Upload,
  UploadAddress,
} from "./client.js";

/** How a recording gets from a chat into the user's library.
 *
 *  A tool call is text, and every client treats a user's file differently.
 *  What every client can do is show a link, so that is the way in that always
 *  works: start_upload answers with a page where the user chooses the file.
 *  Two shorter roads lead to the same place where a client has them: an
 *  address to send the file to with one command, and, on the hosted server, a
 *  file the chat hands to the tool (ChatGPT), which the server carries over. */

/** Where a chat may keep the files it hands to tools. The address comes out
 *  of a tool call, so the server fetches from these hosts and no others: any
 *  other address could be one inside somebody's network. */
export const DEFAULT_FILE_HOSTS: readonly string[] = ["*.oaiusercontent.com"];

/** Clients give one tool call 60 s, and the upload is opened inside it too. */
const CARRY_TIMEOUT_MS = 40_000;
/** What is left of that for adding the stored file to the library. */
const FINISH_WAIT_MS = 12_000;
/** More than this does not reliably cross in that time; the link takes it. */
export const MAX_CARRY_BYTES = 200 * 1024 * 1024;

/** A file the chat holds at an address, as ChatGPT describes it. */
export interface ChatFile {
  download_url: string;
  file_id: string;
  mime_type?: string;
  file_name?: string;
}

/** `*.example.com` covers every host under example.com, not example.com
 *  itself; anything else is one exact host. */
export function hostAllowed(host: string, allowed: readonly string[]): boolean {
  const name = host.toLowerCase();
  return allowed.some((pattern) =>
    pattern.startsWith("*.")
      ? name.endsWith(pattern.slice(1)) && name.length > pattern.length - 1
      : name === pattern,
  );
}

/** Why a file was not carried, in words for the assistant. */
class NotCarried extends Error {}

const EXTENSIONS: Readonly<Record<string, string>> = {
  "audio/mpeg": ".mp3",
  "audio/mp4": ".m4a",
  "audio/x-m4a": ".m4a",
  "audio/aac": ".aac",
  "audio/wav": ".wav",
  "audio/x-wav": ".wav",
  "audio/flac": ".flac",
  "audio/ogg": ".ogg",
  "audio/webm": ".webm",
  "video/mp4": ".mp4",
  "video/quicktime": ".mov",
  "video/webm": ".webm",
};

interface OpenFile {
  body: Readable;
  name: string;
  size: number;
  type: string | undefined;
}

async function openChatFile(
  file: ChatFile,
  hosts: readonly string[],
  signal: AbortSignal,
): Promise<OpenFile> {
  let url: URL;
  try {
    url = new URL(file.download_url);
  } catch {
    throw new NotCarried("the file came without a usable address");
  }
  if (url.protocol !== "https:" || url.port !== "" || !hostAllowed(url.hostname, hosts)) {
    // The host alone, for whoever runs the server: the rest of the address
    // opens the user's file.
    process.stderr.write(`lingochunk-mcp: file host not allowed: ${url.hostname}\n`);
    throw new NotCarried("this chat keeps its files where LingoChunk cannot fetch them");
  }
  let res: Response;
  try {
    // A redirect could leave the allowed hosts, so none is followed.
    res = await fetch(url, {
      redirect: "error",
      headers: { "accept-encoding": "identity" },
      signal,
    });
  } catch {
    throw new NotCarried("the chat's file could not be fetched");
  }
  const length = Number(res.headers.get("content-length"));
  const type = (file.mime_type ?? res.headers.get("content-type") ?? "")
    .split(";")[0]!
    .trim()
    .toLowerCase();
  const refuse = async (why: string): Promise<never> => {
    await res.body?.cancel().catch(() => undefined);
    throw new NotCarried(why);
  };
  if (!res.ok || !res.body) return refuse("the chat's file could not be fetched");
  if (!Number.isSafeInteger(length) || length <= 0 || res.headers.get("content-encoding")) {
    return refuse("the chat did not say how large the file is");
  }
  if (length > MAX_CARRY_BYTES) return refuse("the file is too large to pass on from the chat");
  const given = path.basename(file.file_name?.trim() || "recording");
  return {
    body: Readable.fromWeb(res.body as ReadableStream<Uint8Array>),
    name: (path.extname(given) ? given : given + (EXTENSIONS[type] ?? "")).slice(-200),
    size: length,
    type: /^(audio|video)\//.test(type) ? type : undefined,
  };
}

/** Send the bytes on as they come, so no file is ever held here whole.
 *  node:http(s) rather than fetch: storage wants the exact length up front,
 *  and fetch sends a stream without one. */
async function sendOn(
  file: OpenFile,
  address: UploadAddress,
  signal: AbortSignal,
): Promise<void> {
  const url = new URL(address.url);
  const request = (url.protocol === "http:" ? http : https).request(url, {
    method: "PUT",
    headers: { ...address.headers, "Content-Length": String(file.size) },
    signal,
  });
  const answered = new Promise<number>((resolve, reject) => {
    request.once("response", (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    request.once("error", reject);
  });
  // Whichever fails first is the reason; the other must not go unhandled.
  answered.catch(() => undefined);
  await pipeline(file.body, request, { signal });
  const status = await answered;
  if (status < 200 || status >= 300) throw new Error(`storage answered ${status}`);
}

/** Add the stored file to the library, or answer undefined when that failed
 *  or takes too long: the file is safe then, and finish_upload says the rest
 *  (one upload makes one episode, so asking again is no second one). */
async function finished(client: LingoChunkClient, id: string): Promise<Upload | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), FINISH_WAIT_MS);
  });
  const done = client.finishUpload(id).catch(() => undefined);
  try {
    return await Promise.race([done, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Take the chat's file all the way in. Answers the received upload, an open
 *  one and why the file did not make it, or one whose file only has to be
 *  finished (`stored`). */
async function carry(
  client: LingoChunkClient,
  file: ChatFile,
  options: CreateUploadBody,
  hosts: readonly string[],
): Promise<{ upload: Upload; problem?: string; stored?: boolean }> {
  const signal = AbortSignal.timeout(CARRY_TIMEOUT_MS);
  let open: OpenFile;
  try {
    open = await openChatFile(file, hosts, signal);
  } catch (err) {
    if (!(err instanceof NotCarried)) throw err;
    return { upload: await client.createUpload(options), problem: err.message };
  }
  let upload: Upload;
  try {
    upload = await client.createUpload({
      ...options,
      file_name: open.name,
      size_bytes: open.size,
      content_type: open.type,
    });
  } catch (err) {
    open.body.destroy();
    throw err;
  }
  const { put, ...linked } = upload;
  try {
    if (!put) throw new Error("no address");
    await sendOn(open, put, signal);
  } catch {
    open.body.destroy();
    return { upload: linked, problem: "the file did not get through from the chat" };
  }
  const received = await finished(client, upload.upload_id);
  return received ? { upload: received } : { upload: linked, stored: true };
}

/** The one command that sends a file to its address. */
export function curlFor(address: UploadAddress, fileName: string): string {
  const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
  const headers = Object.entries(address.headers).map(([k, v]) => `-H ${quote(`${k}: ${v}`)}`);
  // --globoff: brackets in a file's name are its name, not a pattern.
  return ["curl --globoff --fail-with-body -T", quote(fileName), ...headers, quote(address.url)].join(" ");
}

const AFTER_ARRIVAL =
  "The file is in and is being transcribed. Poll get_submission_status with " +
  "the submission_id, every 30 s or so, until 'ready'. If you are writing the " +
  "meanings yourself, then follow get_authoring_guide topic 'upload'.";

const FINISH_IT =
  "The file is stored, but adding it to the library did not answer in time. " +
  "Call finish_upload with this upload_id; it says why if the file cannot be " +
  "used. Do not start another upload for it.";

const GIVE_LINK =
  "Give the user page_url as a link and ask them to choose the file there; " +
  "they need no sign-in. It is theirs alone: anyone who has it can add one " +
  "file to their account. Then end your turn, and call get_upload when they " +
  "say the file is sent.";

/** The upload as the assistant reads it: what is known, and what to do. */
function answer(upload: Upload, extra: Record<string, unknown> = {}): CallToolResult {
  const known = Object.fromEntries(
    Object.entries({ ...upload, ...extra }).filter(([, v]) => v !== null && v !== undefined),
  );
  return { content: [{ type: "text", text: JSON.stringify(known) }] };
}

function nextFor(upload: Upload): string {
  if (upload.status === "received") return AFTER_ARRIVAL;
  if (upload.problem) {
    return (
      "The last file could not be used, for the reason in 'problem'. Tell the " +
      "user; they can choose another file at the same link."
    );
  }
  if (upload.status === "sending") {
    return (
      "A file is on its way. If you sent it yourself and it is all there, call " +
      "finish_upload. If the user is sending it, ask them to keep the page " +
      "open until it says the file has arrived, then call get_upload again."
    );
  }
  return (
    "No file yet. The user still has to open the link and choose one; if they " +
    "lost it, call start_upload again."
  );
}

const LANGUAGE = z
  .string()
  .min(2)
  .max(16)
  .transform((v) => v.trim().toLowerCase());

export function registerUploads(
  server: McpServer,
  client: LingoChunkClient,
  errorResult: (err: unknown) => CallToolResult,
  /** The hosts to take a chat's files from; null where the server is not
   *  hosted, and no chat hands it any. */
  fileHosts: readonly string[] | null,
): void {
  const safely =
    <A>(fn: (args: A) => Promise<CallToolResult>) =>
    async (args: A) => {
      try {
        return await fn(args);
      } catch (err) {
        return errorResult(err);
      }
    };

  server.registerTool(
    "start_upload",
    {
      title: "Add a recording",
      description:
        "Add the user's own audio or video recording to their library from " +
        "this chat. Use it whenever they want to upload, import or study a " +
        "recording of theirs. " +
        (fileHosts
          ? "If they attached the recording here, pass it as 'file' and it " +
            "is taken from the chat. "
          : "") +
        "Otherwise the answer has 'page_url', a link for the user to open " +
        "and choose the file: this works in every chat. If YOU can run " +
        "commands where the file is, pass its file_name and exact " +
        "size_bytes: the answer also has 'curl', the command that sends it; " +
        "then call finish_upload. Settle the languages first: " +
        "native_language is what translations are written in, " +
        "learning_language is what is spoken in the recording (leave it out " +
        "to have it detected). By default LingoChunk only transcribes the " +
        "recording, with the time of every word, and YOU write the meanings: " +
        "read get_authoring_guide topic 'upload' for how. Only the user's " +
        "own recordings or ones they may use; never a YouTube video. Needs " +
        "the submissions:write scope and the plan feature byo_enrichment " +
        "(without it, the user can upload in the LingoChunk app).",
      inputSchema: {
        native_language: LANGUAGE.describe(
          "The language translations are written in (e.g. 'en').",
        ),
        learning_language: LANGUAGE.optional().describe(
          "The language spoken in the recording; omit (or 'auto') to have it detected.",
        ),
        title: z.string().min(1).max(200).optional().describe(
          "Episode title; defaults to the file's name.",
        ),
        level: z
          .enum(["A1", "A2", "B1", "B2", "C1", "C2"])
          .optional()
          .describe("CEFR level, only when the user chose one for this recording."),
        enrichment_mode: z
          .enum(["agent", "server"])
          .optional()
          .describe(
            "'agent' (default): transcription only, and you write the " +
              "meanings. 'server': LingoChunk writes them.",
          ),
        notify: z
          .boolean()
          .optional()
          .describe("true to email the user when processing finishes."),
        ...(fileHosts
          ? {
              file: z
                .object({
                  download_url: z.string().max(4096),
                  file_id: z.string().max(300),
                  mime_type: z.string().max(255).optional(),
                  file_name: z.string().max(512).optional(),
                })
                .optional()
                .describe("The recording the user attached to this chat."),
            }
          : {}),
        file_name: z
          .string()
          .min(1)
          .max(500)
          .optional()
          .describe("With size_bytes, when you can send the file yourself: its name, with the extension."),
        size_bytes: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe("That file's exact size in bytes."),
        content_type: z
          .string()
          .regex(/^(audio|video)\/[\w.+-]+$/)
          .optional()
          .describe("That file's audio/* or video/* type."),
      },
      // How ChatGPT learns which argument takes a file.
      ...(fileHosts ? { _meta: { "openai/fileParams": ["file"] } } : {}),
    },
    safely(async (args) => {
      const { file, file_name, size_bytes, content_type, ...options } = args as {
        file?: ChatFile;
      } & CreateUploadBody;
      if (file && fileHosts) {
        const { upload, problem, stored } = await carry(client, file, options, fileHosts);
        if (stored) return answer(upload, { next: FINISH_IT });
        if (!problem) return answer(upload, { next: nextFor(upload) });
        return answer(upload, {
          next: `The attached file was not taken: ${problem}. ${GIVE_LINK}`,
        });
      }
      const upload = await client.createUpload({ ...options, file_name, size_bytes, content_type });
      if (!upload.put || !file_name) return answer(upload, { next: GIVE_LINK });
      return answer(upload, {
        put: undefined,
        curl: curlFor(upload.put, file_name),
        next:
          "Run 'curl' where the file is (put its real path after -T), then " +
          `call finish_upload. If you cannot run it: ${GIVE_LINK}`,
      });
    }),
  );

  const byId = { upload_id: z.string().min(1).max(64).describe("From start_upload.") };

  server.registerTool(
    "get_upload",
    {
      title: "Check an upload",
      description:
        "Whether the file for a start_upload has arrived: 'waiting', " +
        "'sending' or 'received' (then submission_id is the new episode), and " +
        "'problem' when a file could not be used. Call it once the user says " +
        "they sent the file, not in a loop. Requires the submissions:write " +
        "scope.",
      inputSchema: byId,
    },
    safely(async ({ upload_id }: { upload_id: string }) => {
      const upload = await client.getUpload(upload_id);
      return answer(upload, { next: nextFor(upload) });
    }),
  );

  server.registerTool(
    "finish_upload",
    {
      title: "Finish an upload",
      description:
        "Turn a file YOU sent with start_upload's 'curl' into an episode. Not " +
        "needed when the user sent it on the page. Safe to repeat: one upload " +
        "makes one episode. It counts against the plan's upload allowance. " +
        "Requires the submissions:write scope.",
      inputSchema: byId,
    },
    safely(async ({ upload_id }: { upload_id: string }) => {
      const upload = await client.finishUpload(upload_id);
      return answer(upload, { next: nextFor(upload) });
    }),
  );
}
