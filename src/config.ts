import os from "node:os";
import path from "node:path";
import { DEFAULT_FILE_HOSTS } from "./uploads.js";

/** Runtime configuration, read once from the environment at startup. */
export interface Config {
  /** Base origin of the LingoChunk API, e.g. https://lingochunk.com (no trailing slash). */
  baseUrl: string;
  /** Personal access token (prefix "lcp_") sent as a Bearer credential. */
  token: string;
  /** Directory audio clips are written to (get_audio_clip returns the file path). */
  clipDir: string;
}

const DEFAULT_BASE_URL = "https://lingochunk.com";

/** Configuration for the hosted (Streamable HTTP) mode: no token here - each
 *  request carries its own caller's Bearer credential. */
export interface HttpConfig {
  /** Base origin of the LingoChunk API the server proxies to. */
  baseUrl: string;
  /** TCP port to listen on. */
  port: number;
  /** PUBLIC origin of the deployment, for URLs handed to clients (OAuth
   *  discovery). Distinct from baseUrl, which is the in-network upstream. */
  publicOrigin: string;
  /** Where the API's short-lived video addresses point; null shows no video.
   *  The phrase card's policy has to name it before a chat will load it. */
  mediaOrigin: string | null;
  /** The hosts a chat's own files are fetched from (`*.host` covers those
   *  under it). A tool call names the address, so nothing else is fetched. */
  fileHosts: readonly string[];
}

const DEFAULT_HTTP_PORT = 8100;

/**
 * Build the hosted-mode config from environment variables.
 *
 * - LINGOCHUNK_BASE_URL     (optional) API origin; when co-located with the
 *   API prefer the loopback origin (e.g. http://127.0.0.1:8000) to skip the
 *   reverse proxy.
 * - LINGOCHUNK_MCP_PORT     (optional) listen port, default 8100. PORT is
 *   honoured as a fallback for PaaS conventions.
 * - LINGOCHUNK_PUBLIC_ORIGIN (optional) the origin clients see (default the
 *   production site); used to build OAuth discovery URLs in 401 responses.
 * - LINGOCHUNK_MEDIA_ORIGIN (optional) the https origin of the media storage;
 *   without it phrases play their sound only.
 * - LINGOCHUNK_FILE_HOSTS  (optional) comma-separated hosts a chat's attached
 *   files may be fetched from (default ChatGPT's, *.oaiusercontent.com).
 */
export function loadHttpConfig(env: NodeJS.ProcessEnv = process.env): HttpConfig {
  const baseUrl = validateBaseUrl(env.LINGOCHUNK_BASE_URL ?? DEFAULT_BASE_URL);
  const publicOrigin = validateBaseUrl(
    env.LINGOCHUNK_PUBLIC_ORIGIN ?? DEFAULT_BASE_URL,
  );
  const rawPort = (env.LINGOCHUNK_MCP_PORT ?? env.PORT ?? "").trim();
  const port = rawPort ? Number(rawPort) : DEFAULT_HTTP_PORT;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(
      `LINGOCHUNK_MCP_PORT must be an integer in 1-65535, got: ${rawPort}`,
    );
  }
  const mediaOrigin = mediaOriginFrom(env.LINGOCHUNK_MEDIA_ORIGIN);
  const fileHosts = fileHostsFrom(env.LINGOCHUNK_FILE_HOSTS);
  return { baseUrl, port, publicOrigin, mediaOrigin, fileHosts };
}

function fileHostsFrom(raw: string | undefined): readonly string[] {
  const hosts = (raw ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  // At least two names after the star: "*.com" would be anybody's.
  const bad = hosts.find((h) => !/^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/.test(h) || /^\*\.[^.]+$/.test(h));
  if (bad) {
    throw new Error(
      `LINGOCHUNK_FILE_HOSTS must be host names such as files.example.com or *.example.com, got: ${bad}`,
    );
  }
  return hosts.length ? hosts : DEFAULT_FILE_HOSTS;
}

/** One exact https origin: a wildcard or a path would let the card load more
 *  than the episodes' own videos. */
function mediaOriginFrom(raw: string | undefined): string | null {
  const value = raw?.trim();
  if (!value) return null;
  if (!/^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(value)) {
    // The value names a storage account, so it stays out of the log.
    throw new Error("LINGOCHUNK_MEDIA_ORIGIN must be one https origin, such as https://media.example");
  }
  return new URL(value).origin;
}

/** Normalise and validate an API origin, throwing a clear onboarding error. */
function validateBaseUrl(raw: string): string {
  const baseUrl = raw.replace(/\/+$/, "");
  // Fail fast on a malformed origin rather than throwing an opaque error on the
  // first request. A bare host like "localhost:8000" parses with a bogus scheme,
  // so also require http(s).
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new Error(`LINGOCHUNK_BASE_URL is not a valid URL: ${baseUrl}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `LINGOCHUNK_BASE_URL must be an http(s) URL (e.g. https://lingochunk.com), got: ${baseUrl}`,
    );
  }
  return baseUrl;
}

/**
 * Build the config from environment variables.
 *
 * - LINGOCHUNK_TOKEN    (required) the personal access token, created in the
 *   LingoChunk account settings. Must start with "lcp_".
 * - LINGOCHUNK_BASE_URL (optional) override the API origin (default production).
 * - LINGOCHUNK_CLIP_DIR (optional) where audio clips are saved (default a
 *   private per-user cache dir, ~/.cache/lingochunk-mcp).
 *
 * Throws a clear error when the token is missing, so onboarding fails loudly
 * rather than sending unauthenticated requests.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const token = (env.LINGOCHUNK_TOKEN ?? "").trim();
  if (!token) {
    throw new Error(
      "LINGOCHUNK_TOKEN is required. Create a personal access token in your " +
        "LingoChunk account settings and pass it as LINGOCHUNK_TOKEN (it starts " +
        "with 'lcp_').",
    );
  }

  const baseUrl = validateBaseUrl(env.LINGOCHUNK_BASE_URL ?? DEFAULT_BASE_URL);

  // Default to a private per-user cache dir rather than the world-readable
  // shared temp dir: clips are the user's own study audio, so they should not
  // land somewhere every account on the machine can read.
  const clipDir =
    env.LINGOCHUNK_CLIP_DIR?.trim() ||
    path.join(os.homedir(), ".cache", "lingochunk-mcp");

  return { baseUrl, token, clipDir };
}
