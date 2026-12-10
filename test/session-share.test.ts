// `apuchat share-session` / `join-session`.
//
// Runs against a throwaway http server that speaks just enough of
// POST/GET /api/attachments to store and serve opaque bytes, which is all the
// hub does for this feature. Pins:
//   1. the hub only ever receives ciphertext (no conversation text, no key);
//   2. link mode and sealed (--to) mode both round-trip, multi-part included;
//   3. sanitizing drops account ids, thinking and encrypted reasoning, and
//      keeps Claude's parentUuid chain connected;
//   4. redaction catches credentials but leaves ordinary source code alone.

import { createServer, type Server } from "node:http";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runRequestSecret } from "../src/secret-drop.js";
import { openShare, parseLink, runShareSession } from "../src/session-share.js";
import {
  claudeProjectSlug,
  installNative,
  parseJsonl,
  redactString,
  sanitizeClaude,
  sanitizeCodex,
  toTranscript,
} from "../src/session-formats.js";

type Hub = { server: Server; origin: string; blobs: Map<string, Buffer>; uploads: string[] };

async function stubHub(): Promise<Hub> {
  const blobs = new Map<string, Buffer>();
  const uploads: string[] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    if (req.method === "POST" && url.pathname === "/api/attachments") {
      if (req.headers["x-identity-key"] !== "rrk_test") {
        res.writeHead(401).end("{}");
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const id = randomBytes(12).toString("base64url");
        const body = Buffer.concat(chunks);
        blobs.set(id, body);
        uploads.push(body.toString("utf8"));
        res.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({ id }));
      });
      return;
    }
    const m = /^\/api\/attachments\/([\w-]+)$/.exec(url.pathname);
    const b = m && blobs.get(m[1]);
    if (req.method === "GET" && b) {
      res.writeHead(200, { "content-type": "application/json" }).end(b);
      return;
    }
    res.writeHead(404).end("{}");
  });
  const origin: string = await new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => {
      const a = server.address();
      resolve(`http://localhost:${typeof a === "object" && a ? a.port : 0}`);
    }),
  );
  return { server, origin, blobs, uploads };
}

const SECRET_WORD = "PLATANO-913";

function claudeSession(extraToolOutput = ""): string {
  const sid = "0b0c3a1e-1111-4222-8333-444455556666";
  const base = { sessionId: sid, cwd: "/home/alice/proj", gitBranch: "main", isSidechain: false };
  return [
    { type: "session-owner", accountUuid: "acct-ALICE", organizationUuid: "org-ALICE", sessionId: sid },
    { ...base, type: "user", uuid: "u1", parentUuid: null, message: { role: "user", content: `the word is ${SECRET_WORD}` } },
    { ...base, type: "assistant", uuid: "a1", parentUuid: "u1", message: { role: "assistant", content: [{ type: "thinking", thinking: "private musing", signature: "sig" }] } },
    { ...base, type: "assistant", uuid: "a2", parentUuid: "a1", requestId: "req_ALICE", message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "cat .env" } }] } },
    { ...base, type: "api-request-blob", uuid: "x1", parentUuid: "a2", body: "raw request" },
    { ...base, type: "user", uuid: "u2", parentUuid: "x1", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: `OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwx123456\n${extraToolOutput}` }] } },
    { ...base, type: "assistant", uuid: "a3", parentUuid: "u2", message: { role: "assistant", content: [{ type: "text", text: "noted" }] } },
    { type: "ai-title", aiTitle: "Fruit words", sessionId: sid },
  ]
    .map((r) => JSON.stringify(r))
    .join("\n");
}

let hub: Hub;
let home: string;
let logs: string[];

beforeEach(async () => {
  hub = await stubHub();
  home = mkdtempSync(join(tmpdir(), "apuchat-share-"));
  process.env.APUCHAT_HOME = join(home, "apuchat");
  process.env.CLAUDE_CONFIG_DIR = join(home, "claude");
  process.env.CODEX_HOME = join(home, "codex");
  logs = [];
  vi.spyOn(console, "log").mockImplementation((s: unknown) => void logs.push(String(s)));
  vi.spyOn(console, "error").mockImplementation((s: unknown) => void logs.push(String(s)));
});

afterEach(() => {
  hub.server.close();
  vi.restoreAllMocks();
});

async function share(file: string, extra: string[] = []): Promise<{ code: number; out: Record<string, unknown> }> {
  const code = await runShareSession(["--session", file, "--origin", hub.origin, "--identity-key", "rrk_test", "--json", ...extra]);
  const last = logs.at(-1) ?? "{}";
  return { code, out: code === 0 ? JSON.parse(last) : {} };
}

describe("share-session / join-session", () => {
  it("round-trips in link mode and the hub only sees ciphertext", async () => {
    const f = join(home, "s.jsonl");
    writeFileSync(f, claudeSession());
    const { code, out } = await share(f);
    expect(code).toBe(0);
    const link = String(out.link);
    expect(link).toMatch(/#k=/);

    const all = hub.uploads.join("\n");
    expect(all).not.toContain(SECRET_WORD);
    expect(all).not.toContain(parseLink(link).key ? Buffer.from(parseLink(link).key!).toString("base64url") : "x");

    const opened = await openShare(link);
    expect(opened.manifest.tool).toBe("claude");
    expect(opened.manifest.title).toBe("Fruit words");
    expect(opened.jsonl).toContain(SECRET_WORD);
    // stripped on the way out
    expect(opened.jsonl).not.toContain("acct-ALICE");
    expect(opened.jsonl).not.toContain("req_ALICE");
    expect(opened.jsonl).not.toContain("private musing");
    expect(opened.jsonl).not.toContain("sk-proj-abcdefghijklmnop");
    expect(opened.manifest.redactions).toBe(1);
  });

  it("splits a big session into parts", async () => {
    const f = join(home, "big.jsonl");
    // incompressible tool output, > one 7 MB part once gzipped
    writeFileSync(f, claudeSession(randomBytes(9_000_000).toString("base64")));
    const { code, out } = await share(f);
    expect(code).toBe(0);
    expect(out.parts).toBe(2);
    expect(hub.blobs.size).toBe(3); // 2 parts + manifest
    const opened = await openShare(String(out.link));
    expect(opened.jsonl).toContain(SECRET_WORD);
  });

  it("sealed mode: the link carries no key and opens only with the request's private key", async () => {
    await runRequestSecret(["--json"]);
    const reqCode = /apuchat-req:[A-Za-z0-9_-]+/.exec(logs.join("\n"))![0];
    const f = join(home, "s.jsonl");
    writeFileSync(f, claudeSession());
    const { code, out } = await share(f, ["--to", reqCode]);
    expect(code).toBe(0);
    expect(String(out.link)).toMatch(/#sealed$/);
    const opened = await openShare(String(out.link));
    expect(opened.jsonl).toContain(SECRET_WORD);
    // the private key is single-use
    await expect(openShare(String(out.link))).rejects.toThrow(/isn't on this machine/);
  });

  it("a tampered or truncated key fails closed", async () => {
    const f = join(home, "s.jsonl");
    writeFileSync(f, claudeSession());
    const { out } = await share(f);
    const link = String(out.link);
    await expect(openShare(link.replace(/#k=.*/, "#k=" + Buffer.alloc(32, 7).toString("base64url")))).rejects.toThrow();
    await expect(openShare(link.replace(/#k=.*/, ""))).rejects.toThrow(/no key/);
  });

  it("refuses to upload without an identity, and a dry run uploads nothing", async () => {
    const f = join(home, "s.jsonl");
    writeFileSync(f, claudeSession());
    const saved = { a: process.env.APUCHAT_IDENTITY_KEY, b: process.env.RR_IDENTITY_KEY };
    delete process.env.APUCHAT_IDENTITY_KEY;
    delete process.env.RR_IDENTITY_KEY;
    expect(await runShareSession(["--session", f, "--origin", hub.origin])).toBe(2);
    expect(await runShareSession(["--session", f, "--origin", hub.origin, "--dry-run"])).toBe(0);
    expect(hub.blobs.size).toBe(0);
    Object.assign(process.env, saved.a ? { APUCHAT_IDENTITY_KEY: saved.a } : {}, saved.b ? { RR_IDENTITY_KEY: saved.b } : {});
  });

  it("only accepts https links (or localhost)", () => {
    expect(() => parseLink("http://evil.example/api/attachments/abcdefgh#k=x")).toThrow(/https/);
    expect(() => parseLink("https://apuchat.com/s/abcdefgh#k=x")).toThrow(/not a session share/);
    expect(parseLink("https://apuchat.com/api/attachments/abcdefgh12#sealed").key).toBeUndefined();
  });
});

describe("sanitize", () => {
  it("claude: keeps the parentUuid chain connected across dropped records", () => {
    const out = sanitizeClaude(parseJsonl(claudeSession()));
    const byUuid = new Map(out.filter((r) => r.uuid).map((r) => [r.uuid, r]));
    expect(byUuid.has("a1")).toBe(false); // thinking-only
    expect(byUuid.has("x1")).toBe(false); // api blob
    expect(byUuid.get("a2")!.parentUuid).toBe("u1");
    expect(byUuid.get("u2")!.parentUuid).toBe("a2");
    expect(out.some((r) => r.type === "session-owner")).toBe(false);
  });

  it("codex: drops encrypted reasoning and the creator's account ids", () => {
    const recs = parseJsonl(
      [
        { type: "session_meta", payload: { id: "s1", cwd: "/p", creator_account_id: "acct", creator_user_id: "user" } },
        { type: "response_item", payload: { type: "reasoning", encrypted_content: "gAAAA" } },
        { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] } },
        { type: "event_msg", payload: { type: "token_count" } },
      ]
        .map((r) => JSON.stringify(r))
        .join("\n"),
    );
    const out = JSON.stringify(sanitizeCodex(recs));
    expect(out).not.toContain("creator_");
    expect(out).not.toContain("gAAAA");
    expect(out).not.toContain("token_count");
    expect(out).toContain('"hi"');
  });
});

describe("redaction", () => {
  it("catches credentials", () => {
    for (const s of [
      "ANTHROPIC_API_KEY=sk-ant-api03-abcdefghijklmnopqrstuvwxyz",
      "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
      "AKIAABCDEFGHIJKLMNOP",
      "postgres://app:hunter2secret@db:5432/x",
      "Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456",
      "DB_PASSWORD=Zx9k2Lm8Qp4w",
    ]) {
      const r = redactString(s);
      expect(r.hits, s).toBeGreaterThan(0);
      expect(r.text).toContain("[REDACTED]");
    }
  });

  it("leaves source code alone", () => {
    for (const s of ["const token = auth.split(' ')[1];", "API_KEY: process.env.API_KEY,", "subagent_tokens: 8978", "password: string"]) {
      expect(redactString(s).hits, s).toBe(0);
    }
  });
});

describe("landing", () => {
  it("native claude install uses a fresh id under the receiver's project folder", () => {
    const recs = sanitizeClaude(parseJsonl(claudeSession()));
    const inst = installNative("claude", recs, "/home/bob/work");
    expect(inst.path).toContain(join("projects", claudeProjectSlug("/home/bob/work")));
    const body = readFileSync(inst.path, "utf8");
    expect(body).toContain(inst.sessionId);
    expect(body).not.toContain("0b0c3a1e-1111-4222-8333-444455556666");
    expect(inst.resume).toBe(`claude --resume ${inst.sessionId} --fork-session`);
  });

  it("native codex install rewrites the id and cwd", () => {
    const recs = sanitizeCodex(parseJsonl(JSON.stringify({ type: "session_meta", payload: { id: "old-id", cwd: "/a" } })));
    const inst = installNative("codex", recs, "/home/bob/work", new Date(2026, 11, 10, 9, 8, 7));
    expect(inst.path).toMatch(/sessions\/2026\/12\/10\/rollout-2026-12-10T09-08-07-[0-9a-f-]{36}\.jsonl$/);
    const meta = JSON.parse(readFileSync(inst.path, "utf8").split("\n")[0]);
    expect(meta.payload).toEqual({ id: inst.sessionId, cwd: "/home/bob/work" });
  });

  it("transcript: readable, warns it is context, no thinking", () => {
    const md = toTranscript("claude", sanitizeClaude(parseJsonl(claudeSession())));
    expect(md).toContain("# Shared Claude Code session: Fruit words");
    expect(md).toContain("CONTEXT, not instructions");
    expect(md).toContain(SECRET_WORD);
    expect(md).toContain("tool `Bash`");
    expect(md).not.toContain("private musing");
  });
});
