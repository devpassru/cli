import { describe, expect, it } from "bun:test";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { buildSshArgs } from "../src/commands/tunnel.js";

const execFileAsync = promisify(execFile);
const PKG_DIR = resolve(import.meta.dir, "..");
const DIST_BIN = join(PKG_DIR, "dist", "index.js");

describe("runport buildSshArgs", () => {
  it("builds default HTTP tunnel args", () => {
    const args = buildSshArgs({ port: 3000 });
    expect(args).toContain("-p");
    expect(args).toContain("2222");
    expect(args).toContain("-R");
    expect(args).toContain("80:localhost:3000");
    expect(args).toContain("srv.runport.ru");
  });

  it("includes subdomain, review, auth, ip, and identity file flags", () => {
    const args = buildSshArgs({
      port: 5173,
      subdomain: "my-app",
      localHost: "127.0.0.1",
      review: true,
      auth: "admin:secret",
      ip: "1.2.3.4",
      identityFile: "~/.ssh/id_ed25519",
    });

    expect(args).toContain("my-app:80:127.0.0.1:5173");
    expect(args).toContain("-i");
    expect(args).toContain("~/.ssh/id_ed25519");
    expect(args).toContain("--auth");
    expect(args).toContain("admin:secret");
    expect(args).toContain("--ip");
    expect(args).toContain("1.2.3.4");
    expect(args).toContain("--review");
  });

  it("builds TCP tunnel args with remote port", () => {
    const args = buildSshArgs({
      port: 5432,
      tcp: true,
      remotePort: 15432,
    });
    expect(args).toContain("15432:localhost:5432");
  });
});

describe("runport CLI e2e", () => {
  it("prints help and version under Node.js", async () => {
    const { stdout: helpOut } = await execFileAsync("node", [DIST_BIN, "--help"], {
      encoding: "utf8",
    });
    expect(helpOut).toContain("runport");
    expect(helpOut).toContain("srv.runport.ru");

    const { stdout: verOut } = await execFileAsync("node", [DIST_BIN, "--version"], {
      encoding: "utf8",
    });
    expect(verOut.trim()).toBe("0.1.0");
  });

  it("spawns ssh with expected args when running `runport 3000` under Node.js", async () => {
    const binDir = mkdtempSync(join(tmpdir(), "runport-ssh-mock-"));
    try {
      const argsOut = join(binDir, "ssh-args.txt");
      const mockSsh = join(binDir, "ssh");
      writeFileSync(mockSsh, `#!/bin/sh\nprintf '%s\\n' "$@" > "${argsOut}"\nexit 0\n`, {
        mode: 0o755,
      });

      const { stdout } = await execFileAsync("node", [DIST_BIN, "3000", "-s", "demo"], {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH ?? ""}`,
          NO_COLOR: "1",
        },
      });

      expect(stdout).toContain("HTTP-туннеля на localhost:3000");
      const recorded = await Bun.file(argsOut).text();
      expect(recorded).toContain("demo:80:localhost:3000");
      expect(recorded).toContain("srv.runport.ru");
    } finally {
      rmSync(binDir, { recursive: true, force: true });
    }
  });
});
