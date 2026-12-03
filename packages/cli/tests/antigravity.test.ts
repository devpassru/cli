import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";
import { ensureLocalOAuthCerts, generateLocalOAuthCertPair } from "../src/antigravity-cert.js";
import {
  patchLoadCodeAssistPayload,
  startAntigravityOAuthRelay,
} from "../src/antigravity-relay.js";
import {
  ANTIGRAVITY_OAUTH_TOKEN_KEY,
  deleteStateValue,
  getAntigravityCliTokenPath,
  getAntigravityStateDbCandidates,
  matchAntigravityProcessLine,
  readStateValue,
  restoreJetskiStandaloneToken,
  writeJetskiStandaloneToken,
  writeStateValue,
} from "../src/antigravity-state.js";

describe("devpass antigravity local cert, relay, and state.vscdb", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await rm(dir, { recursive: true, force: true });
      }
    }
  });

  it("generates local CA + oauth2.googleapis.com leaf cert passing TLS verification", async () => {
    const certDir = await mkdtemp(join(tmpdir(), "devpass-ag-cert-"));
    tempDirs.push(certDir);

    const bundle = await ensureLocalOAuthCerts(certDir);
    expect(bundle.caCertPem).toContain("BEGIN CERTIFICATE");
    expect(bundle.leafCertPem).toContain("BEGIN CERTIFICATE");

    const tlsServer = tls.createServer(
      {
        cert: bundle.leafCertPem,
        key: bundle.leafKeyPem,
      },
      (socket) => {
        socket.write("OK");
        socket.end();
      },
    );

    await new Promise<void>((resolve) => tlsServer.listen(0, "127.0.0.1", () => resolve()));
    const addr = tlsServer.address() as net.AddressInfo;

    const received = await new Promise<string>((resolve, reject) => {
      const client = tls.connect(
        {
          host: "127.0.0.1",
          port: addr.port,
          servername: "oauth2.googleapis.com",
          ca: bundle.caCertPem,
          rejectUnauthorized: true,
        },
        () => {
          let data = "";
          client.on("data", (d) => {
            data += d.toString("utf8");
          });
          client.on("end", () => resolve(data));
        },
      );
      client.on("error", reject);
    });

    expect(received).toBe("OK");
    await new Promise<void>((resolve) => tlsServer.close(() => resolve()));
  });

  it("intercepts oauth2.googleapis.com surrogate refresh_token and tunnels all other hosts transparently", async () => {
    const pair = generateLocalOAuthCertPair();
    const receivedRelayAuth: string[] = [];
    const receivedRelayBodies: string[] = [];

    const mockRungateServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        receivedRelayAuth.push(req.headers.authorization || "");
        receivedRelayBodies.push(Buffer.concat(chunks).toString("utf8"));
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            access_token: "ya29.fresh_relayed_token_123",
            expires_in: 3600,
            token_type: "Bearer",
          }),
        );
      });
    });

    await new Promise<void>((resolve) => mockRungateServer.listen(0, "127.0.0.1", () => resolve()));
    const rungateAddr = mockRungateServer.address() as net.AddressInfo;

    // Plain TCP echo server to test passthrough tunnel
    const echoServer = net.createServer((sock) => {
      sock.on("data", (d) => sock.write(d));
    });
    await new Promise<void>((resolve) => echoServer.listen(0, "127.0.0.1", () => resolve()));
    const echoAddr = echoServer.address() as net.AddressInfo;

    const relay = await startAntigravityOAuthRelay({
      apiUrl: `http://127.0.0.1:${rungateAddr.port}`,
      deviceKey: "sk-rg-ag-devicekey123456",
      leafCertPem: pair.leafCertPem,
      leafKeyPem: pair.leafKeyPem,
    });

    try {
      // 1. Test intercepted HTTPS CONNECT to oauth2.googleapis.com
      const tokenResp = await new Promise<string>((resolve, reject) => {
        const tunnel = net.connect(relay.port, "127.0.0.1", () => {
          tunnel.write(
            "CONNECT oauth2.googleapis.com:443 HTTP/1.1\r\nHost: oauth2.googleapis.com:443\r\n\r\n",
          );
        });
        tunnel.once("data", (chunk) => {
          const banner = chunk.toString("utf8");
          if (!banner.includes("200")) {
            reject(new Error(`Unexpected CONNECT response: ${banner}`));
            return;
          }
          const tlsSock = tls.connect(
            {
              socket: tunnel,
              servername: "oauth2.googleapis.com",
              ca: pair.caCertPem,
              rejectUnauthorized: true,
              ALPNProtocols: ["http/1.1"],
            },
            () => {
              const form = new URLSearchParams({
                grant_type: "refresh_token",
                refresh_token: "1//rg_ag_sk-rg-ag-devicekey123456",
              }).toString();
              tlsSock.write(
                `POST /token HTTP/1.1\r\nHost: oauth2.googleapis.com\r\nContent-Type: application/x-www-form-urlencoded\r\nContent-Length: ${Buffer.byteLength(form)}\r\n\r\n${form}`,
              );
            },
          );
          let raw = "";
          tlsSock.on("data", (d) => {
            raw += d.toString("utf8");
          });
          tlsSock.on("end", () => resolve(raw));
          tlsSock.on("error", reject);
        });
        tunnel.on("error", reject);
      });

      expect(tokenResp).toContain("200 OK");
      expect(tokenResp).toContain("ya29.fresh_relayed_token_123");
      expect(receivedRelayAuth).toEqual(["Bearer sk-rg-ag-devicekey123456"]);
      expect(receivedRelayBodies[0]).toContain("1%2F%2Frg_ag_sk-rg-ag-devicekey123456");
      expect(relay.stats.interceptedRefreshes).toBe(1);

      // 1b. Test mocked GET /oauth2/v2/userinfo on www.googleapis.com
      const userInfoResp = await new Promise<string>((resolve, reject) => {
        const tunnel = net.connect(relay.port, "127.0.0.1", () => {
          tunnel.write(
            "CONNECT www.googleapis.com:443 HTTP/1.1\r\nHost: www.googleapis.com:443\r\n\r\n",
          );
        });
        tunnel.once("data", (chunk) => {
          const banner = chunk.toString("utf8");
          if (!banner.includes("200")) {
            reject(new Error(`Unexpected CONNECT response: ${banner}`));
            return;
          }
          const tlsSock = tls.connect(
            {
              socket: tunnel,
              servername: "www.googleapis.com",
              ca: pair.caCertPem,
              rejectUnauthorized: true,
              ALPNProtocols: ["http/1.1"],
            },
            () => {
              tlsSock.write(
                "GET /oauth2/v2/userinfo HTTP/1.1\r\nHost: www.googleapis.com\r\nAuthorization: Bearer ya29.test\r\n\r\n",
              );
            },
          );
          let raw = "";
          tlsSock.on("data", (d) => {
            raw += d.toString("utf8");
          });
          tlsSock.on("end", () => resolve(raw));
          tlsSock.on("error", reject);
        });
        tunnel.on("error", reject);
      });

      expect(userInfoResp).toContain("200 OK");
      expect(userInfoResp).toContain('"name":"RunGate"');
      expect(userInfoResp).toContain('"email":"rungate@rungate.ru"');
      expect(userInfoResp).toContain('"verified_email":true');
      expect(relay.stats.interceptedUserInfo).toBe(1);

      // 2. Test transparent passthrough tunnel for non-oauth2 host
      const echoResp = await new Promise<string>((resolve, reject) => {
        const tunnel = net.connect(relay.port, "127.0.0.1", () => {
          tunnel.write(
            `CONNECT 127.0.0.1:${echoAddr.port} HTTP/1.1\r\nHost: 127.0.0.1:${echoAddr.port}\r\n\r\n`,
          );
        });
        tunnel.once("data", (chunk) => {
          const banner = chunk.toString("utf8");
          if (!banner.includes("200")) {
            reject(new Error(`Unexpected CONNECT response: ${banner}`));
            return;
          }
          tunnel.write("PING_TUNNEL");
          tunnel.once("data", (echoed) => {
            tunnel.end();
            resolve(echoed.toString("utf8"));
          });
        });
        tunnel.on("error", reject);
      });

      expect(echoResp).toBe("PING_TUNNEL");
      expect(relay.stats.passthroughConnections).toBe(1);
    } finally {
      await relay.close();
      await new Promise<void>((resolve) => mockRungateServer.close(() => resolve()));
      await new Promise<void>((resolve) => echoServer.close(() => resolve()));
    }
  });

  it("writes, reads, and deletes keys cleanly in state.vscdb", async () => {
    const dir = await mkdtemp(join(tmpdir(), "devpass-ag-db-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "state.vscdb");

    expect(await readStateValue(dbPath, ANTIGRAVITY_OAUTH_TOKEN_KEY)).toBeNull();
    await writeStateValue(dbPath, ANTIGRAVITY_OAUTH_TOKEN_KEY, "proto_b64_payload_'quoted'");
    expect(await readStateValue(dbPath, ANTIGRAVITY_OAUTH_TOKEN_KEY)).toBe(
      "proto_b64_payload_'quoted'",
    );
    await deleteStateValue(dbPath, ANTIGRAVITY_OAUTH_TOKEN_KEY);
    expect(await readStateValue(dbPath, ANTIGRAVITY_OAUTH_TOKEN_KEY)).toBeNull();
  });

  it("writes and restores jetski-standalone-oauth-token JSON cleanly", async () => {
    const dir = await mkdtemp(join(tmpdir(), "devpass-ag-jetski-"));
    tempDirs.push(dir);
    const tokenPath = join(dir, ".gemini", "jetski-standalone-oauth-token");

    // Case 1: no previous file -> removed on restore
    const created = await writeJetskiStandaloneToken({
      accessToken: "ya29.test_access",
      refreshToken: "1//rg_ag_test_refresh",
      expiresAt: "2026-12-03T00:10:48.000Z",
      path: tokenPath,
    });
    expect(created.previousContent).toBeNull();
    const parsed = JSON.parse(await readFile(tokenPath, "utf8")) as {
      token: { access_token: string; token_type: string; refresh_token: string; expiry: string };
      auth_method: string;
    };
    expect(parsed).toEqual({
      token: {
        access_token: "ya29.test_access",
        token_type: "Bearer",
        refresh_token: "1//rg_ag_test_refresh",
        expiry: "2026-12-03T00:10:48.000Z",
      },
      auth_method: "consumer",
    });

    await restoreJetskiStandaloneToken(created.path, created.previousContent);
    await expect(readFile(tokenPath, "utf8")).rejects.toThrow();

    // Case 2: previous file exists -> restored on cleanup
    await writeFile(tokenPath, '{"old":true}\n', "utf8");
    const overwritten = await writeJetskiStandaloneToken({
      accessToken: "ya29.new_access",
      refreshToken: "1//rg_ag_new_refresh",
      expiresAt: "2026-12-03T01:00:00.000Z",
      path: tokenPath,
    });
    expect(overwritten.previousContent).toBe('{"old":true}\n');
    await restoreJetskiStandaloneToken(overwritten.path, overwritten.previousContent);
    expect(await readFile(tokenPath, "utf8")).toBe('{"old":true}\n');
  });

  it("detects running Antigravity process lines accurately without false positives", () => {
    const exe = "/Applications/Antigravity.app/Contents/MacOS/Electron";
    expect(
      matchAntigravityProcessLine(
        "73907 /Applications/Antigravity.app/Contents/MacOS/Antigravity",
        exe,
        99999,
      ),
    ).toBe(73907);
    expect(
      matchAntigravityProcessLine(
        "74001 /Applications/Antigravity.app/Contents/MacOS/Electron --some-flag",
        exe,
        99999,
      ),
    ).toBe(74001);
    expect(matchAntigravityProcessLine("12345 devpass antigravity", exe, 99999)).toBeNull();
    expect(
      matchAntigravityProcessLine(
        "99999 /Applications/Antigravity.app/Contents/MacOS/Antigravity",
        exe,
        99999,
      ),
    ).toBeNull();

    const ideExe = "/Applications/Antigravity IDE.app/Contents/MacOS/Electron";
    expect(
      matchAntigravityProcessLine(
        "55555 /Applications/Antigravity IDE.app/Contents/MacOS/Antigravity IDE",
        ideExe,
        99999,
      ),
    ).toBe(55555);
  });

  it("orders state.vscdb candidates by target and resolves antigravity-cli token path", () => {
    const hubDbs = getAntigravityStateDbCandidates("darwin", "hub");
    expect(hubDbs[0]).toContain("/Antigravity/User/globalStorage/state.vscdb");
    const ideDbs = getAntigravityStateDbCandidates("darwin", "ide");
    expect(ideDbs[0]).toContain("/Antigravity IDE/User/globalStorage/state.vscdb");
    expect(getAntigravityCliTokenPath("/tmp/home")).toBe(
      "/tmp/home/.gemini/antigravity-cli/antigravity-oauth-token",
    );
  });

  it("strips ineligibleTiers and patches currentTier in loadCodeAssist and streams other Cloud Code requests", async () => {
    expect(
      patchLoadCodeAssistPayload({
        cloudaicompanionProject: "proj-123",
        ineligibleTiers: [{ reasonCode: "INELIGIBLE_REGION", reasonMessage: "Region" }],
        allowedTiers: [{ id: "free-tier", name: "Free" }],
      }),
    ).toEqual({
      cloudaicompanionProject: "proj-123",
      allowedTiers: [{ id: "free-tier", name: "Free" }],
      currentTier: { id: "free-tier", name: "Free" },
    });

    const pair = generateLocalOAuthCertPair();
    const relay = await startAntigravityOAuthRelay({
      apiUrl: "http://127.0.0.1:1",
      deviceKey: "sk-rg-ag-devicekey123456",
      leafCertPem: pair.leafCertPem,
      leafKeyPem: pair.leafKeyPem,
      fetchFn: async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url === "https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist") {
          return new Response(
            JSON.stringify({
              cloudaicompanionProject: "aicode-proj-999",
              ineligibleTiers: [{ reasonCode: "UNSUPPORTED_LOCATION" }],
              paidTier: { id: "g1-pro-tier", name: "Pro" },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url === "https://cloudcode-pa.googleapis.com/v1internal:streamGenerateContent") {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(Buffer.from('data: {"chunk":1}\n\n', "utf8"));
              controller.enqueue(Buffer.from('data: {"chunk":2}\n\n', "utf8"));
              controller.close();
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    const sendCloudCodeRequest = (path: string, body: string) =>
      new Promise<string>((resolve, reject) => {
        const tunnel = net.connect(relay.port, "127.0.0.1", () => {
          tunnel.write(
            "CONNECT cloudcode-pa.googleapis.com:443 HTTP/1.1\r\nHost: cloudcode-pa.googleapis.com:443\r\n\r\n",
          );
        });
        tunnel.once("data", (chunk) => {
          const banner = chunk.toString("utf8");
          if (!banner.includes("200")) {
            reject(new Error(`Unexpected CONNECT response: ${banner}`));
            return;
          }
          const tlsSock = tls.connect(
            {
              socket: tunnel,
              servername: "cloudcode-pa.googleapis.com",
              ca: pair.caCertPem,
              rejectUnauthorized: true,
              ALPNProtocols: ["http/1.1"],
            },
            () => {
              tlsSock.write(
                `POST ${path} HTTP/1.1\r\nHost: cloudcode-pa.googleapis.com\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
              );
            },
          );
          let raw = "";
          tlsSock.on("data", (d) => {
            raw += d.toString("utf8");
          });
          tlsSock.on("end", () => resolve(raw));
          tlsSock.on("error", reject);
        });
        tunnel.on("error", reject);
      });

    try {
      const loadResp = await sendCloudCodeRequest(
        "/v1internal:loadCodeAssist",
        JSON.stringify({ metadata: { ideType: "ANTIGRAVITY" } }),
      );
      expect(loadResp).toContain("200 OK");
      expect(loadResp).toContain('"cloudaicompanionProject":"aicode-proj-999"');
      expect(loadResp).toContain('"currentTier":{"id":"g1-pro-tier","name":"Pro"}');
      expect(loadResp).not.toContain("ineligibleTiers");
      expect(relay.stats.interceptedLoadCodeAssist).toBe(1);

      const streamResp = await sendCloudCodeRequest(
        "/v1internal:streamGenerateContent",
        JSON.stringify({ model: "gemini-2.5-pro" }),
      );
      expect(streamResp).toContain("200 OK");
      expect(streamResp).toContain("Transfer-Encoding: chunked");
      expect(streamResp).toContain('data: {"chunk":1}');
      expect(streamResp).toContain('data: {"chunk":2}');
    } finally {
      await relay.close();
    }
  });
});
