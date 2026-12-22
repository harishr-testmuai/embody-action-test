// A small client for the TestMu Embody MCP server, signed in with Basic auth (the CI path).
// Only the tools the action needs. It never calls the tools that spend money
// (buy_credits, subscribe_plan, cancel_plan, set_billing_details).
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

export const DEFAULT_URL = "https://embody-mcp.lambdatest.com/mcp";
export const VERSION = "0.1.0";
/** The only host recordings are downloaded from, with the account's credentials. */
export const DOWNLOAD_HOST = "embody-api.lambdatest.com";
/** Most tool calls are quick. Calls that wait on the server (lease waits, exec) get their own, longer limit. */
const DEFAULT_CALL_TIMEOUT_MS = 120_000;
const DOWNLOAD_TIMEOUT_MS = 5 * 60_000;

export class EmbodyError extends Error {
  constructor(tool, message) {
    super(`Embody ${tool} failed: ${message}`);
    this.name = "EmbodyError";
    this.tool = tool;
    // Embody puts codes such as INSUFFICIENT_CREDITS or NOT_AVAILABLE in its error text.
    // Requiring an underscore keeps plain words such as HTTP out.
    this.code = /\b([A-Z]+(?:_[A-Z]+)+)\b/.exec(message)?.[1];
  }
}

/** Basic auth value for a TestMu AI username and access key. */
export const basicAuth = (username, accessKey) =>
  "Basic " + Buffer.from(`${username}:${accessKey}`).toString("base64");

export class EmbodyClient {
  constructor({ username, accessKey, url = DEFAULT_URL, version = VERSION }) {
    this.url = url;
    this.authorization = basicAuth(username, accessKey);
    this.version = version;
    this.client = null;
  }

  async connect() {
    const transport = new StreamableHTTPClientTransport(new URL(this.url), {
      requestInit: { headers: { Authorization: this.authorization } },
    });
    this.client = new Client({ name: "embody-github-action", version: this.version });
    await this.client.connect(transport);
  }

  /**
   * Calls a tool and returns its structured result. Throws EmbodyError when the tool reports an error.
   * `timeoutMs` replaces the MCP SDK's 60-second default, which would otherwise cut long calls short.
   */
  async call(name, args = {}, { timeoutMs = DEFAULT_CALL_TIMEOUT_MS } = {}) {
    if (!this.client) await this.connect();
    const result = await this.client.callTool({ name, arguments: args }, undefined, { timeout: timeoutMs });
    const text = (result.content ?? [])
      .filter((c) => c.type === "text")
      .map((c) => c.text)
      .join("\n");
    if (result.isError) throw new EmbodyError(name, text || "unknown error");
    return result.structuredContent ?? { text };
  }

  leaseCreate(args) {
    return this.call("lease_create", args);
  }

  leaseGet(args = {}) {
    return this.call("lease_get", args);
  }

  leaseRelease(leaseId) {
    return this.call("lease_release", { lease_id: leaseId });
  }

  exec(leaseId, command, { timeoutSeconds = 60, sensitive = false, env } = {}) {
    return this.call(
      "exec",
      {
        lease_id: leaseId,
        command,
        timeout_seconds: timeoutSeconds,
        ...(sensitive ? { sensitive: true } : {}),
        ...(env && Object.keys(env).length ? { env } : {}),
      },
      { timeoutMs: (timeoutSeconds + 30) * 1000 },
    );
  }

  pushFile(leaseId, remotePath, content) {
    return this.call("file_transfer", {
      lease_id: leaseId,
      action: "push",
      remote_path: remotePath,
      content,
    });
  }

  /** Reads a file from the machine (up to 256 KB). Returns a Buffer. */
  async pullFile(leaseId, remotePath) {
    const r = await this.call("file_transfer", { lease_id: leaseId, action: "pull", remote_path: remotePath });
    if (typeof r.content_base64 === "string") return Buffer.from(r.content_base64, "base64");
    if (typeof r.content === "string") return Buffer.from(r.content, "utf8");
    throw new Error(`no content returned for ${remotePath}`);
  }

  /** Starts or stops the screen recording. stop returns { name, url, seconds, size_bytes }. */
  record(leaseId, action) {
    return this.call("record", { lease_id: leaseId, action });
  }

  /** Downloads a recording. Its URL needs the same credentials (it answers 401 without them). */
  async download(url, fetchImpl = fetch) {
    // The credentials go only to Embody's recording host over HTTPS, whatever URL comes back,
    // and redirects are refused so they can't be sent anywhere else.
    const { protocol, hostname } = new URL(url);
    if (protocol !== "https:" || hostname !== DOWNLOAD_HOST) {
      throw new Error(`refusing to send credentials to ${hostname}`);
    }
    const res = await fetchImpl(url, {
      headers: { Authorization: this.authorization },
      redirect: "error",
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  }

  async close() {
    await this.client?.close().catch(() => {});
    this.client = null;
  }
}
