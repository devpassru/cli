import {
  createHash,
  createPublicKey,
  createSign,
  generateKeyPairSync,
  randomBytes,
  X509Certificate,
} from "node:crypto";
import { chmod, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import tls from "node:tls";

export const LEAF_CERT_SAN_HOSTS = [
  "oauth2.googleapis.com",
  "www.googleapis.com",
  "cloudcode-pa.googleapis.com",
  "daily-cloudcode-pa.googleapis.com",
  "autopush-cloudcode-pa.googleapis.com",
  "antigravity-pa.googleapis.com",
] as const;

export interface LocalOAuthCertBundle {
  dir: string;
  caCertPath: string;
  caKeyPath: string;
  leafCertPath: string;
  leafKeyPath: string;
  caBundlePath: string;
  caCertPem: string;
  leafCertPem: string;
  leafKeyPem: string;
}

function encodeDerLength(len: number): Buffer {
  if (len < 0x80) {
    return Buffer.from([len]);
  }
  const bytes: number[] = [];
  let rem = len;
  while (rem > 0) {
    bytes.unshift(rem & 0xff);
    rem >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTlv(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), encodeDerLength(content.length), content]);
}

function derSequence(items: Buffer[]): Buffer {
  return derTlv(0x30, Buffer.concat(items));
}

function derSet(items: Buffer[]): Buffer {
  return derTlv(0x31, Buffer.concat(items));
}

function derOid(oid: string): Buffer {
  const parts = oid.split(".").map((n) => Number.parseInt(n, 10));
  const first = (parts[0] ?? 0) * 40 + (parts[1] ?? 0);
  const out: number[] = [first];
  for (let i = 2; i < parts.length; i += 1) {
    const val = parts[i] ?? 0;
    if (val < 0x80) {
      out.push(val);
    } else {
      const sub: number[] = [];
      let v = val;
      sub.unshift(v & 0x7f);
      v >>= 7;
      while (v > 0) {
        sub.unshift((v & 0x7f) | 0x80);
        v >>= 7;
      }
      out.push(...sub);
    }
  }
  return derTlv(0x06, Buffer.from(out));
}

function derNull(): Buffer {
  return Buffer.from([0x05, 0x00]);
}

function derBoolean(val: boolean): Buffer {
  return Buffer.from([0x01, 0x01, val ? 0xff : 0x00]);
}

function derIntegerFromBytes(raw: Buffer): Buffer {
  // Ensure positive two's complement integer
  const trimmed = raw[0] === 0 && raw.length > 1 ? raw.subarray(1) : raw;
  const firstByte = trimmed[0] ?? 0;
  const padded = firstByte >= 0x80 ? Buffer.concat([Buffer.from([0x00]), trimmed]) : trimmed;
  return derTlv(0x02, padded);
}

function derIntegerFromNumber(num: number): Buffer {
  if (num === 0) return Buffer.from([0x02, 0x01, 0x00]);
  const bytes: number[] = [];
  let n = num;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return derIntegerFromBytes(Buffer.from(bytes));
}

function derBitString(content: Buffer, unusedBits = 0): Buffer {
  return derTlv(0x03, Buffer.concat([Buffer.from([unusedBits]), content]));
}

function derOctetString(content: Buffer): Buffer {
  return derTlv(0x04, content);
}

function derUtf8String(text: string): Buffer {
  return derTlv(0x0c, Buffer.from(text, "utf8"));
}

function derUtcTime(date: Date): Buffer {
  const pad2 = (n: number) => String(n).padStart(2, "0");
  const yy = pad2(date.getUTCFullYear() % 100);
  const mm = pad2(date.getUTCMonth() + 1);
  const dd = pad2(date.getUTCDate());
  const hh = pad2(date.getUTCHours());
  const mi = pad2(date.getUTCMinutes());
  const ss = pad2(date.getUTCSeconds());
  return derTlv(0x17, Buffer.from(`${yy}${mm}${dd}${hh}${mi}${ss}Z`, "ascii"));
}

function derNameCommonName(cn: string): Buffer {
  // CN OID = 2.5.4.3
  const atv = derSequence([derOid("2.5.4.3"), derUtf8String(cn)]);
  return derSequence([derSet([atv])]);
}

function derExtension(oid: string, critical: boolean, innerValue: Buffer): Buffer {
  const parts: Buffer[] = [derOid(oid)];
  if (critical) {
    parts.push(derBoolean(true));
  }
  parts.push(derOctetString(innerValue));
  return derSequence(parts);
}

function toPem(label: string, der: Buffer): string {
  const b64 = der.toString("base64");
  const lines = b64.match(/.{1,64}/g) ?? [b64];
  return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----\n`;
}

function signX509Certificate(params: {
  issuerCn: string;
  subjectCn: string;
  subjectPublicKeyPem: string;
  issuerPrivateKeyPem: string;
  notBefore: Date;
  notAfter: Date;
  extensions: Buffer[];
}): string {
  const spkiDer = createPublicKey(params.subjectPublicKeyPem).export({
    type: "spki",
    format: "der",
  }) as Buffer;

  // sha256WithRSAEncryption = 1.2.840.113549.1.1.11
  const sigAlg = derSequence([derOid("1.2.840.113549.1.1.11"), derNull()]);
  const serial = randomBytes(16);
  serial[0] = (serial[0] ?? 1) & 0x7f;
  if (serial[0] === 0) serial[0] = 1;

  const tbsCertificate = derSequence([
    derTlv(0xa0, derIntegerFromNumber(2)), // v3
    derIntegerFromBytes(serial),
    sigAlg,
    derNameCommonName(params.issuerCn),
    derSequence([derUtcTime(params.notBefore), derUtcTime(params.notAfter)]),
    derNameCommonName(params.subjectCn),
    spkiDer,
    derTlv(0xa3, derSequence(params.extensions)),
  ]);

  const signer = createSign("SHA256");
  signer.update(tbsCertificate);
  const signature = signer.sign(params.issuerPrivateKeyPem);

  const certDer = derSequence([tbsCertificate, sigAlg, derBitString(signature, 0)]);
  return toPem("CERTIFICATE", certDer);
}

/**
 * Generates a self-signed local Root CA and a leaf certificate for `oauth2.googleapis.com`
 * using pure Node.js crypto (no external `openssl` binary required).
 */
export function generateLocalOAuthCertPair(): {
  caCertPem: string;
  caKeyPem: string;
  leafCertPem: string;
  leafKeyPem: string;
} {
  const now = new Date();
  const notBefore = new Date(now.getTime() - 5 * 60 * 1000);
  const caNotAfter = new Date(now.getTime() + 3650 * 24 * 60 * 60 * 1000);
  const leafNotAfter = new Date(now.getTime() + 365 * 24 * 60 * 60 * 1000);

  const caKeys = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });

  const caSpkiDer = createPublicKey(caKeys.publicKey).export({
    type: "spki",
    format: "der",
  }) as Buffer;
  const caSki = createHash("sha1").update(caSpkiDer).digest();
  const caIssuerCn = "RunGate Local OAuth Relay CA";

  const caCertPem = signX509Certificate({
    issuerCn: caIssuerCn,
    subjectCn: caIssuerCn,
    subjectPublicKeyPem: caKeys.publicKey,
    issuerPrivateKeyPem: caKeys.privateKey,
    notBefore,
    notAfter: caNotAfter,
    extensions: [
      // basicConstraints (2.5.29.19): CA=true
      derExtension("2.5.29.19", true, derSequence([derBoolean(true)])),
      // keyUsage (2.5.29.15): keyCertSign + cRLSign
      derExtension("2.5.29.15", true, derBitString(Buffer.from([0x06]), 1)),
      // subjectKeyIdentifier (2.5.29.14)
      derExtension("2.5.29.14", false, derOctetString(caSki)),
    ],
  });

  const leafKeys = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });

  const leafSpkiDer = createPublicKey(leafKeys.publicKey).export({
    type: "spki",
    format: "der",
  }) as Buffer;
  const leafSki = createHash("sha1").update(leafSpkiDer).digest();

  const leafCertPem = signX509Certificate({
    issuerCn: caIssuerCn,
    subjectCn: "oauth2.googleapis.com",
    subjectPublicKeyPem: leafKeys.publicKey,
    issuerPrivateKeyPem: caKeys.privateKey,
    notBefore,
    notAfter: leafNotAfter,
    extensions: [
      // basicConstraints: CA=false
      derExtension("2.5.29.19", true, derSequence([])),
      // keyUsage: digitalSignature + keyEncipherment
      derExtension("2.5.29.15", true, derBitString(Buffer.from([0xa0]), 5)),
      // extKeyUsage (2.5.29.37): id-kp-serverAuth (1.3.6.1.5.5.7.3.1)
      derExtension("2.5.29.37", false, derSequence([derOid("1.3.6.1.5.5.7.3.1")])),
      // subjectAltName (2.5.29.17): dNSName [2] for all intercepted Google/Antigravity hosts
      derExtension(
        "2.5.29.17",
        false,
        derSequence(LEAF_CERT_SAN_HOSTS.map((host) => derTlv(0x82, Buffer.from(host, "ascii")))),
      ),
      derExtension("2.5.29.14", false, derOctetString(leafSki)),
    ],
  });

  return {
    caCertPem,
    caKeyPem: caKeys.privateKey,
    leafCertPem,
    leafKeyPem: leafKeys.privateKey,
  };
}

export function getDefaultCertDir(): string {
  const xdgConfig = process.env.XDG_CONFIG_HOME;
  const baseDir = xdgConfig ? resolve(xdgConfig) : join(homedir(), ".config");
  return join(baseDir, "devpass", "ag-ca");
}

async function fileExistsRecent(filePath: string, maxAgeMs: number): Promise<boolean> {
  try {
    const info = await stat(filePath);
    return info.isFile() && Date.now() - info.mtimeMs < maxAgeMs;
  } catch {
    return false;
  }
}

export async function ensureLocalOAuthCerts(
  certDir = getDefaultCertDir(),
): Promise<LocalOAuthCertBundle> {
  await mkdir(certDir, { recursive: true, mode: 0o700 });

  const caCertPath = join(certDir, "ca.crt");
  const caKeyPath = join(certDir, "ca.key");
  const leafCertPath = join(certDir, "oauth2-leaf.crt");
  const leafKeyPath = join(certDir, "oauth2-leaf.key");
  const caBundlePath = join(certDir, "ca-bundle.pem");

  const maxAgeMs = 180 * 24 * 60 * 60 * 1000;
  const hasExisting =
    (await fileExistsRecent(caCertPath, maxAgeMs)) &&
    (await fileExistsRecent(leafCertPath, maxAgeMs)) &&
    (await fileExistsRecent(leafKeyPath, maxAgeMs));

  let caCertPem = "";
  let leafCertPem = "";
  let leafKeyPem = "";
  let reuseExisting = false;

  if (hasExisting) {
    [caCertPem, leafCertPem, leafKeyPem] = await Promise.all([
      readFile(caCertPath, "utf8"),
      readFile(leafCertPath, "utf8"),
      readFile(leafKeyPath, "utf8"),
    ]);
    try {
      const san = new X509Certificate(leafCertPem).subjectAltName ?? "";
      reuseExisting = LEAF_CERT_SAN_HOSTS.every((host) => san.includes(`DNS:${host}`));
    } catch {
      reuseExisting = false;
    }
  }

  if (!reuseExisting) {
    const pair = generateLocalOAuthCertPair();
    caCertPem = pair.caCertPem;
    leafCertPem = pair.leafCertPem;
    leafKeyPem = pair.leafKeyPem;

    await Promise.all([
      writeFile(caCertPath, pair.caCertPem, { encoding: "utf8", mode: 0o600 }),
      writeFile(caKeyPath, pair.caKeyPem, { encoding: "utf8", mode: 0o600 }),
      writeFile(leafCertPath, pair.leafCertPem, { encoding: "utf8", mode: 0o600 }),
      writeFile(leafKeyPath, pair.leafKeyPem, { encoding: "utf8", mode: 0o600 }),
    ]);
    await Promise.all([
      chmod(caKeyPath, 0o600).catch(() => undefined),
      chmod(leafKeyPath, 0o600).catch(() => undefined),
    ]);
  }

  const bundleContent = `${tls.rootCertificates.join("\n")}\n${caCertPem}`;
  await writeFile(caBundlePath, bundleContent, { encoding: "utf8", mode: 0o644 });

  return {
    dir: certDir,
    caCertPath,
    caKeyPath,
    leafCertPath,
    leafKeyPath,
    caBundlePath,
    caCertPem,
    leafCertPem,
    leafKeyPem,
  };
}
