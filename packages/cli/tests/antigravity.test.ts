import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";
import { ensureLocalOAuthCerts, generateLocalOAuthCertPair } from "../src/antigravity-cert.js";
import { startAntigravityOAuthRelay } from "../src/antigravity-relay.js";
import {
  ANTIGRAVITY_OAUTH_TOKEN_KEY,
  deleteStateValue,
  readStateValue,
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
});
