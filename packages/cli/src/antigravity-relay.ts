import http from "node:http";
import net from "node:net";
import type { Duplex } from "node:stream";
import tls from "node:tls";

export interface AntigravityRelayUserInfo {
  id?: string;
  email?: string;
  name?: string;
}

export interface AntigravityRelayOptions {
  apiUrl: string;
  deviceKey: string;
  leafCertPem: string;
  leafKeyPem: string;
  accountId?: string;
  userInfo?: AntigravityRelayUserInfo;
  fetchFn?: typeof fetch;
}

export interface AntigravityRelayHandle {
  port: number;
  proxyUrl: string;
  stats: {
    interceptedRefreshes: number;
    interceptedUserInfo: number;
    passthroughConnections: number;
  };
  close: () => Promise<void>;
}

const TARGET_OAUTH_HOST = "oauth2.googleapis.com";
const TARGET_USERINFO_HOST = "www.googleapis.com";
const INTERCEPTED_HOSTS = new Set([TARGET_OAUTH_HOST, TARGET_USERINFO_HOST]);

function parseConnectTarget(rawTarget: string): { host: string; port: number } {
  const trimmed = rawTarget.trim();
  if (trimmed.startsWith("[")) {
    const endBracket = trimmed.indexOf("]");
    if (endBracket !== -1) {
      const host = trimmed.slice(1, endBracket);
      const portStr = trimmed.slice(endBracket + 2);
      const port = Number.parseInt(portStr, 10);
      return { host, port: Number.isFinite(port) && port > 0 ? port : 443 };
    }
  }
  const lastColon = trimmed.lastIndexOf(":");
  if (lastColon === -1) {
    return { host: trimmed, port: 443 };
  }
  const host = trimmed.slice(0, lastColon);
  const port = Number.parseInt(trimmed.slice(lastColon + 1), 10);
  return { host, port: Number.isFinite(port) && port > 0 ? port : 443 };
}

function parseHttpHeaders(headerBlock: string): {
  method: string;
  path: string;
  headers: Record<string, string>;
} {
  const lines = headerBlock.split("\r\n");
  const requestLine = lines[0] ?? "GET / HTTP/1.1";
  const [method = "GET", path = "/"] = requestLine.split(" ");
  const headers: Record<string, string> = {};
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line) continue;
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const val = line.slice(colon + 1).trim();
    headers[key] = val;
  }
  return { method: method.toUpperCase(), path, headers };
}

function decodeChunkedBody(buf: Buffer): { body: Buffer; consumed: number } | null {
  const chunks: Buffer[] = [];
  let offset = 0;
  while (offset < buf.length) {
    const lineEnd = buf.indexOf("\r\n", offset);
    if (lineEnd === -1) return null;
    const sizeHex = buf.subarray(offset, lineEnd).toString("ascii").split(";")[0]?.trim() || "";
    const chunkSize = Number.parseInt(sizeHex, 16);
    if (!Number.isFinite(chunkSize) || chunkSize < 0) {
      return { body: Buffer.concat(chunks), consumed: buf.length };
    }
    offset = lineEnd + 2;
    if (chunkSize === 0) {
      if (offset + 2 > buf.length) return null;
      return { body: Buffer.concat(chunks), consumed: offset + 2 };
    }
    if (offset + chunkSize + 2 > buf.length) return null;
    chunks.push(buf.subarray(offset, offset + chunkSize));
    offset += chunkSize + 2;
  }
  return null;
}

function extractRefreshTokenFromBody(contentType: string, rawBody: string): string {
  if (contentType.includes("application/json")) {
    try {
      const parsed = JSON.parse(rawBody) as Record<string, unknown>;
      return typeof parsed.refresh_token === "string" ? parsed.refresh_token.trim() : "";
    } catch {
      return "";
    }
  }
  const params = new URLSearchParams(rawBody);
  return (params.get("refresh_token") || "").trim();
}

function writeHttpResponse(
  socket: tls.TLSSocket,
  statusCode: number,
  statusText: string,
  headers: Record<string, string>,
  body: Buffer,
): void {
  const headerLines = [`HTTP/1.1 ${statusCode} ${statusText}`];
  for (const [k, v] of Object.entries(headers)) {
    headerLines.push(`${k}: ${v}`);
  }
  headerLines.push(`Content-Length: ${body.length}`);
  headerLines.push("Connection: close");
  socket.write(`${headerLines.join("\r\n")}\r\n\r\n`);
  if (body.length > 0) {
    socket.write(body);
  }
  socket.end();
}

/**
 * Starts a local HTTP CONNECT proxy on 127.0.0.1 that:
 * - Intercepts ONLY `oauth2.googleapis.com` POST /token requests carrying RunGate's
 *   surrogate refresh token (`1//rg_ag_...`) and relays them to RunGate server.
 * - Tunnels all other HTTPS hosts (`cloudcode-pa.googleapis.com`, etc.) transparently
 *   with zero TLS decryption.
 */
export async function startAntigravityOAuthRelay(
  opts: AntigravityRelayOptions,
): Promise<AntigravityRelayHandle> {
  const apiUrl = opts.apiUrl.replace(/\/+$/, "");
  const fetchFn = opts.fetchFn ?? fetch;
  const stats = {
    interceptedRefreshes: 0,
    interceptedUserInfo: 0,
    passthroughConnections: 0,
  };
  const mockUserInfo = {
    id: opts.userInfo?.id?.trim() || "rungate-antigravity",
    email: opts.userInfo?.email?.trim() || "rungate@rungate.ru",
    verified_email: true,
    name: opts.userInfo?.name?.trim() || "RunGate",
    given_name: opts.userInfo?.name?.trim() || "RunGate",
  };
  const activeSockets = new Set<Duplex>();
  const trackSocket = (sock: Duplex) => {
    activeSockets.add(sock);
    sock.once("close", () => {
      activeSockets.delete(sock);
    });
  };

  const server = http.createServer((_req, res) => {
    res.writeHead(405, { "Content-Type": "text/plain" });
    res.end("Only CONNECT tunneling is supported by RunGate Antigravity OAuth Relay");
  });

  server.on("connection", trackSocket);

  server.on("connect", (req, clientSocket, head) => {
    trackSocket(clientSocket);
    const { host, port } = parseConnectTarget(req.url || "");
    const targetHost = host.toLowerCase();
    if (!INTERCEPTED_HOSTS.has(targetHost)) {
      stats.passthroughConnections += 1;
      const upstream = net.connect(port, host, () => {
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head && head.length > 0) {
          upstream.write(head);
        }
        clientSocket.pipe(upstream);
        upstream.pipe(clientSocket);
      });
      trackSocket(upstream);
      upstream.on("error", () => {
        clientSocket.destroy();
      });
      clientSocket.on("error", () => {
        upstream.destroy();
      });
      return;
    }

    clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");

    const tlsSocket = new tls.TLSSocket(clientSocket, {
      isServer: true,
      cert: opts.leafCertPem,
      key: opts.leafKeyPem,
      ALPNProtocols: ["http/1.1"],
    });

    if (head && head.length > 0) {
      tlsSocket.unshift(head);
    }

    let buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    let handled = false;

    const tryProcessRequest = async () => {
      if (handled) return;
      const sep = buffer.indexOf("\r\n\r\n");
      if (sep === -1) return;

      const headerBlock = buffer.subarray(0, sep).toString("utf8");
      const { method, path, headers } = parseHttpHeaders(headerBlock);
      const bodyStart = sep + 4;
      const rest = buffer.subarray(bodyStart);

      const transferEncoding = (headers["transfer-encoding"] || "").toLowerCase();
      const contentLengthHeader = headers["content-length"];

      let reqBodyBuf: Buffer = Buffer.alloc(0);
      if (transferEncoding.includes("chunked")) {
        const decoded = decodeChunkedBody(rest);
        if (!decoded) return;
        reqBodyBuf = decoded.body;
      } else if (contentLengthHeader !== undefined) {
        const expectedLen = Number.parseInt(contentLengthHeader, 10);
        if (Number.isFinite(expectedLen) && expectedLen > 0) {
          if (rest.length < expectedLen) return;
          reqBodyBuf = rest.subarray(0, expectedLen);
        }
      }

      handled = true;
      const reqPath = path.startsWith("/") ? path : `/${path}`;
      const pathname = reqPath.split("?")[0] ?? reqPath;
      const contentType = (headers["content-type"] || "").toLowerCase();
      const rawBodyText = reqBodyBuf.toString("utf8");
      const refreshToken = extractRefreshTokenFromBody(contentType, rawBodyText);

      try {
        if (
          targetHost === TARGET_USERINFO_HOST &&
          method === "GET" &&
          (pathname === "/oauth2/v2/userinfo" || pathname === "/oauth2/v1/userinfo")
        ) {
          stats.interceptedUserInfo += 1;
          writeHttpResponse(
            tlsSocket,
            200,
            "OK",
            {
              "Content-Type": "application/json; charset=utf-8",
              "Cache-Control": "no-store",
            },
            Buffer.from(JSON.stringify(mockUserInfo), "utf8"),
          );
          return;
        }

        if (
          targetHost === TARGET_OAUTH_HOST &&
          method === "POST" &&
          reqPath.startsWith("/token") &&
          refreshToken.startsWith("1//rg_ag_")
        ) {
          stats.interceptedRefreshes += 1;
          const upstreamRes = await fetchFn(`${apiUrl}/api/antigravity/oauth/token`, {
            method: "POST",
            headers: {
              "Content-Type": contentType || "application/x-www-form-urlencoded",
              Authorization: `Bearer ${opts.deviceKey}`,
              ...(opts.accountId ? { "x-rungate-antigravity-account": opts.accountId } : {}),
            },
            body: reqBodyBuf.length > 0 ? new Uint8Array(reqBodyBuf) : undefined,
          });
          const respBuf = Buffer.from(await upstreamRes.arrayBuffer());
          writeHttpResponse(
            tlsSocket,
            upstreamRes.status,
            upstreamRes.statusText || "OK",
            {
              "Content-Type": upstreamRes.headers.get("content-type") || "application/json",
              "Cache-Control": "no-store",
            },
            respBuf,
          );
          return;
        }

        // Transparent forward for non-surrogate requests to intercepted hosts
        const forwardHeaders: Record<string, string> = {};
        for (const [k, v] of Object.entries(headers)) {
          if (k === "host" || k === "content-length" || k === "connection") continue;
          forwardHeaders[k] = v;
        }
        const upstreamRes = await fetchFn(`https://${targetHost}${reqPath}`, {
          method,
          headers: forwardHeaders,
          body:
            method !== "GET" && method !== "HEAD" && reqBodyBuf.length > 0
              ? new Uint8Array(reqBodyBuf)
              : undefined,
        });
        const respBuf = Buffer.from(await upstreamRes.arrayBuffer());
        writeHttpResponse(
          tlsSocket,
          upstreamRes.status,
          upstreamRes.statusText || "OK",
          {
            "Content-Type": upstreamRes.headers.get("content-type") || "application/json",
          },
          respBuf,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : "OAuth relay upstream failure";
        writeHttpResponse(
          tlsSocket,
          502,
          "Bad Gateway",
          { "Content-Type": "application/json" },
          Buffer.from(JSON.stringify({ error: "temporarily_unavailable", error_description: msg })),
        );
      }
    };

    tlsSocket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      void tryProcessRequest();
    });
    tlsSocket.on("error", () => {
      clientSocket.destroy();
    });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", rejectListen);
      resolveListen();
    });
  });

  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  return {
    port,
    proxyUrl: `http://127.0.0.1:${port}`,
    stats,
    close: () =>
      new Promise<void>((resolveClose) => {
        const timer = setTimeout(() => resolveClose(), 1000);
        for (const sock of activeSockets) {
          sock.destroy();
        }
        activeSockets.clear();
        server.closeAllConnections?.();
        server.close(() => {
          clearTimeout(timer);
          resolveClose();
        });
      }),
  };
}
