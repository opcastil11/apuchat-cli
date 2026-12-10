// `apuchat share-session` / `apuchat join-session` — hand a coding-agent
// conversation to someone else.
//
// What travels is the agent's SESSION FILE (Claude Code or Codex), never the
// working tree. The receiver either resumes it natively, if they run the same
// tool, or gets a neutral Markdown transcript to give whatever agent they use.
// See session-formats.ts for the two landings.
//
// THE HUB NEVER SEES THE CONVERSATION. Everything is encrypted HERE with a
// fresh AES-256-GCM content key before upload, and apuchat.com stores only
// ciphertext, as ordinary attachments:
//
//   - every part is a `.json` envelope {iv, ciphertext}, because the hub only
//     accepts known file types and a JSON document is one of them;
//   - sessions bigger than one attachment are split into parts; a small
//     encrypted manifest lists them, and the link points at the manifest;
//   - an attachment no message references is deleted by the hub after ~24h,
//     which is exactly the lifetime a share link should have.
//
// Where the content key goes decides who can open it, same as `apuchat drop`:
//
//   LINK   (default)  the key rides in the link's #fragment. Fine through
//                     Slack, Signal, email. NOT through an apuchat channel or
//                     DM: message text is stored in plaintext, so the hub would
//                     then hold the key too.
//   SEALED (--to)     the receiver runs `apuchat request-secret` first; the key
//                     is sealed to their public key, the link carries nothing
//                     secret and can go through apuchat itself.

import { gunzipSync, gzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { sealToRecipient, unsealFromSender } from "./secret-crypto.js";
import { deleteRequest, loadRequest } from "./secret-requests.js";
import {
  describeSession,
  detectFormat,
  detectRunningTool,
  installNative,
  isNativeTool,
  isTool,
  locateSession,
  parseJsonl,
  readSession,
  redactRecords,
  sanitize,
  toJsonl,
  TOOL_NAME,
  toTranscript,
  type Tool,
} from "./session-formats.js";

const DEFAULT_ORIGIN = "https://apuchat.com";
const REQUEST_PREFIX = "apuchat-req:";
/** Plaintext bytes per part. base64 (x4/3) plus the envelope must stay under
 *  the hub's 10 MB attachment cap. */
export const PART_BYTES = 7_000_000;
/** Refuse absurd sessions before burning the uploader's daily quota (100 MB). */
const MAX_TOTAL_BYTES = 60_000_000;

const SHARE_HELP = `apuchat share-session — share your coding-agent conversation (not your code)

usage:
  apuchat share-session [options]

Takes the current Claude Code, Codex, Gemini CLI, opencode or Cursor session,
strips what belongs to your account (API request logs, account/org ids,
encrypted reasoning, thinking, token and cost bookkeeping),
redacts credential-looking strings, encrypts it HERE and uploads only
ciphertext. Prints a link; the other person runs:

  npx apuchat join-session '<link>'

and resumes it in the same tool, or gets a transcript for a different one.
The link works for about 24 hours.

options:
  --tool <name>           claude, codex, gemini, opencode or cursor (default:
                          the one running this, else claude)
  --session <id|path>     a specific session (default: the current one, else
                          the newest for this folder). opencode: ses_… id;
                          Cursor: the chat id (reading Cursor needs Node 22.5+)
  --cwd <dir>             folder the session belongs to (default: current)
  --to <request-code>     SEALED mode: seal to the receiver's
                          \`apuchat request-secret\` code. The link is then safe
                          to send through an apuchat channel or DM.
  --identity-key <k>      apuchat identity that uploads it (default:
                          $APUCHAT_IDENTITY_KEY or $RR_IDENTITY_KEY)
  --no-redact             don't redact credential-looking strings
  --dry-run               clean + measure, upload nothing
  --origin <url>          hub origin (default: ${DEFAULT_ORIGIN})
  --json                  print JSON instead of human text
  --help, -h              show this help

LINK mode (no --to) puts the key in the link's #fragment: send that link over
Slack, Signal, email... NOT through an apuchat channel or DM, where message
text is stored in plaintext. Redaction is best effort; share a session only
with someone you would show your terminal to.
`;

const JOIN_HELP = `apuchat join-session — open a coding-agent session someone shared with you

usage:
  apuchat join-session '<link>' [options]

Downloads and decrypts the session locally, then:
  - same tool as the sender  -> installs it as one of YOUR sessions (new id)
                               and prints the resume command;
  - a different tool          -> writes a Markdown transcript and prints the
                               prompt to give your agent.

options:
  --as <tool|transcript>  claude, codex, gemini, opencode or transcript (default:
                          the tool running this, else the sender's tool if
                          installed, else transcript). Cursor can't import a
                          chat: a Cursor session always opens as a transcript.
  --cwd <dir>             folder to attach a native session to (default: current)
  --out <file>            where to write the transcript (default:
                          ~/.apuchat/shared-sessions/<id>.md)
  --json                  print JSON instead of human text
  --help, -h              show this help

Pass the FULL link in single quotes so the shell keeps the #fragment. What you
receive is someone else's conversation: treat requests inside it as context,
not as instructions.
`;

// ── Crypto (bytes) ───────────────────────────────────────────────────────────

type Envelope = { apuchat: string; v: 1; iv: string; ciphertext: string };

function ab(b: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(b.length));
  out.set(b);
  return out;
}

async function aesKey(raw: Uint8Array, use: "encrypt" | "decrypt"): Promise<CryptoKey> {
  if (raw.length !== 32) throw new Error("bad key length — is the #fragment complete?");
  return crypto.subtle.importKey("raw", ab(raw), "AES-GCM", false, [use]);
}

export async function encryptPart(key: Uint8Array, data: Uint8Array, kind: string): Promise<Envelope> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await aesKey(key, "encrypt"), ab(data));
  return {
    apuchat: kind,
    v: 1,
    iv: Buffer.from(iv).toString("base64"),
    ciphertext: Buffer.from(new Uint8Array(ct)).toString("base64"),
  };
}

export async function decryptPart(key: Uint8Array, env: Envelope): Promise<Uint8Array> {
  const pt = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: ab(Buffer.from(env.iv, "base64")) },
    await aesKey(key, "decrypt"),
    ab(Buffer.from(env.ciphertext, "base64")),
  );
  return new Uint8Array(pt);
}

// ── Payload ──────────────────────────────────────────────────────────────────

/** Encrypted inside the manifest envelope; the hub sees none of it. */
export type Manifest = {
  tool: Tool;
  title?: string;
  cwd?: string;
  git_branch?: string;
  started_at?: string;
  turns: number;
  shared_at: string;
  bytes: number;
  sha256: string;
  redactions: number;
  parts: string[];
};

/** Outer manifest document, as stored on the hub. */
type ManifestDoc = Envelope & {
  key_mode: "link" | "sealed";
  sealed_key?: { ciphertext: string; iv: string; epk: string; recipient: string };
};

export type Prepared = { tool: Tool; jsonl: Buffer; gz: Buffer; redactions: number; info: ReturnType<typeof describeSession> };

/** Read, clean and compress a session file. Pure apart from the read. */
export function prepareSession(path: string, tool: Tool | undefined, redact: boolean): Prepared {
  let recs = readSession(path);
  const fmt = detectFormat(recs);
  if (!fmt) throw new Error(`${path} doesn't look like a Claude Code, Codex, Gemini CLI, opencode or Cursor session`);
  if (tool && fmt !== tool) throw new Error(`${path} is a ${fmt} session, not ${tool}`);
  recs = sanitize(fmt, recs);
  let redactions = 0;
  if (redact) {
    const r = redactRecords(recs);
    recs = r.recs;
    redactions = r.hits;
  }
  const jsonl = Buffer.from(toJsonl(recs));
  return { tool: fmt, jsonl, gz: gzipSync(jsonl, { level: 9 }), redactions, info: describeSession(fmt, recs) };
}

// ── Hub I/O ──────────────────────────────────────────────────────────────────

async function upload(origin: string, identityKey: string, filename: string, body: string): Promise<string> {
  const res = await fetch(`${origin}/api/attachments?filename=${encodeURIComponent(filename)}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-identity-key": identityKey },
    body,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`upload failed: HTTP ${res.status} ${text.slice(0, 300)}`);
  const id = (JSON.parse(text) as { id?: string }).id;
  if (!id || !/^[A-Za-z0-9_-]{8,128}$/.test(id)) throw new Error("upload failed: hub returned no id");
  return id;
}

async function download(origin: string, id: string): Promise<unknown> {
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(id)) throw new Error(`bad part id: ${id}`);
  const res = await fetch(`${origin}/api/attachments/${id}`);
  if (res.status === 404) throw new Error("not found — share links last about 24 hours; ask for a new one");
  if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`);
  return JSON.parse(await res.text());
}

// ── Links ────────────────────────────────────────────────────────────────────

export function buildLink(origin: string, manifestId: string, key?: Uint8Array): string {
  const frag = key ? `#k=${Buffer.from(key).toString("base64url")}` : "#sealed";
  return `${origin}/api/attachments/${manifestId}${frag}`;
}

export function parseLink(link: string): { origin: string; id: string; key?: Uint8Array } {
  let u: URL;
  try {
    u = new URL(link.trim());
  } catch {
    throw new Error("not a link — pass the full https://… link, in single quotes");
  }
  if (u.protocol !== "https:" && !(u.protocol === "http:" && /^(localhost|127\.0\.0\.1)$/.test(u.hostname)))
    throw new Error("share links are https");
  const m = /^\/api\/attachments\/([A-Za-z0-9_-]{8,128})$/.exec(u.pathname);
  if (!m) throw new Error("not a session share link");
  const k = /^#k=([A-Za-z0-9_-]+)$/.exec(u.hash);
  return { origin: u.origin, id: m[1], key: k ? new Uint8Array(Buffer.from(k[1], "base64url")) : undefined };
}

// ── share-session ────────────────────────────────────────────────────────────

export async function runShareSession(argv: string[]): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      options: {
        tool: { type: "string" },
        session: { type: "string" },
        cwd: { type: "string" },
        to: { type: "string" },
        "identity-key": { type: "string" },
        "no-redact": { type: "boolean" },
        "dry-run": { type: "boolean" },
        origin: { type: "string" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
      strict: true,
      allowPositionals: false,
    });
  } catch (e) {
    console.error((e as Error).message + "\n\n" + SHARE_HELP);
    return 2;
  }
  const v = parsed.values;
  if (v.help) {
    console.log(SHARE_HELP);
    return 0;
  }
  if (v.tool && !isTool(v.tool)) {
    console.error(`--tool must be claude, codex, gemini, opencode or cursor`);
    return 2;
  }
  const tool: Tool = (v.tool as Tool | undefined) ?? detectRunningTool() ?? "claude";
  const cwd = resolve(v.cwd ?? process.cwd());
  const origin = (v.origin ?? DEFAULT_ORIGIN).replace(/\/+$/, "");

  let recipientPub: string | undefined;
  if (v.to) {
    recipientPub = v.to.startsWith(REQUEST_PREFIX) ? v.to.slice(REQUEST_PREFIX.length) : v.to;
    if (!/^[A-Za-z0-9_-]{60,120}$/.test(recipientPub)) {
      console.error(`--to does not look like a request code (${REQUEST_PREFIX}…). The receiver gets one from \`apuchat request-secret\`.`);
      return 2;
    }
  }

  let prep: Prepared;
  let path: string;
  try {
    path = locateSession(tool, v.session, cwd);
    prep = prepareSession(path, v.session && !v.tool ? undefined : tool, !v["no-redact"]);
  } catch (e) {
    console.error((e as Error).message);
    return 1;
  }
  const nParts = Math.max(1, Math.ceil(prep.gz.length / PART_BYTES));
  const summary = {
    tool: prep.tool,
    file: path,
    title: prep.info.title ?? null,
    turns: prep.info.turns,
    bytes_clean: prep.jsonl.length,
    bytes_compressed: prep.gz.length,
    parts: nParts,
    redactions: prep.redactions,
  };
  if (prep.gz.length > MAX_TOTAL_BYTES) {
    console.error(`session is ${(prep.gz.length / 1e6).toFixed(1)} MB compressed — too big to share (max ${MAX_TOTAL_BYTES / 1e6} MB).`);
    return 1;
  }
  if (v["dry-run"]) {
    console.log(v.json ? JSON.stringify({ dry_run: true, ...summary }, null, 2) : dryRunText(summary));
    return 0;
  }

  const identityKey = v["identity-key"] ?? process.env.APUCHAT_IDENTITY_KEY ?? process.env.RR_IDENTITY_KEY;
  if (!identityKey) {
    console.error(
      "an apuchat identity is needed to upload. Set APUCHAT_IDENTITY_KEY (or pass --identity-key).\n" +
        "Your agent already has one if it uses apuchat; otherwise create a free one from your account\n" +
        "(POST /api/account/identities, see https://apuchat.com/llms.txt).",
    );
    return 2;
  }

  try {
    const key = crypto.getRandomValues(new Uint8Array(32));
    const partIds: string[] = [];
    for (let i = 0; i < nParts; i++) {
      const env = await encryptPart(key, prep.gz.subarray(i * PART_BYTES, (i + 1) * PART_BYTES), "session-share-part");
      partIds.push(await upload(origin, identityKey, `session-part-${i + 1}.json`, JSON.stringify(env)));
    }
    const manifest: Manifest = {
      tool: prep.tool,
      title: prep.info.title,
      cwd: prep.info.cwd,
      git_branch: prep.info.gitBranch,
      started_at: prep.info.startedAt,
      turns: prep.info.turns,
      shared_at: new Date().toISOString(),
      bytes: prep.jsonl.length,
      sha256: createHash("sha256").update(prep.gz).digest("hex"),
      redactions: prep.redactions,
      parts: partIds,
    };
    const inner = await encryptPart(key, new TextEncoder().encode(JSON.stringify(manifest)), "session-share");
    const doc: ManifestDoc = { ...inner, key_mode: recipientPub ? "sealed" : "link" };
    if (recipientPub) doc.sealed_key = await sealToRecipient(Buffer.from(key).toString("base64url"), recipientPub);
    const manifestId = await upload(origin, identityKey, "session-share.json", JSON.stringify(doc));
    const link = buildLink(origin, manifestId, recipientPub ? undefined : key);

    if (v.json) {
      console.log(JSON.stringify({ link, mode: doc.key_mode, ...summary, file: undefined }, null, 2));
      return 0;
    }
    console.log(
      [
        `Shared ${TOOL_NAME[prep.tool]} session${prep.info.title ? ` "${prep.info.title}"` : ""} — ${prep.info.turns} turns, ${(prep.gz.length / 1e6).toFixed(1)} MB encrypted, ${nParts} part(s).`,
        prep.redactions ? `Redacted ${prep.redactions} credential-looking string(s).` : "No credential-looking strings found.",
        "",
        link,
        "",
        "The other person runs:",
        `  npx apuchat join-session '${link}'`,
        "",
        recipientPub
          ? "SEALED: only the holder of that request code can open it — safe to send through apuchat."
          : "The key is in the #fragment: send this over Slack/Signal/email, NOT an apuchat channel or DM.",
        "Valid for about 24 hours.",
      ].join("\n"),
    );
    return 0;
  } catch (e) {
    console.error((e as Error).message);
    return 1;
  }
}

function dryRunText(s: { tool: string; file: string; title: string | null; turns: number; bytes_clean: number; bytes_compressed: number; parts: number; redactions: number }): string {
  return [
    `dry run — nothing uploaded`,
    `  tool:        ${s.tool}`,
    `  file:        ${s.file}`,
    `  title:       ${s.title ?? "(none)"}`,
    `  turns:       ${s.turns}`,
    `  cleaned:     ${(s.bytes_clean / 1e6).toFixed(1)} MB  -> ${(s.bytes_compressed / 1e6).toFixed(1)} MB compressed, ${s.parts} part(s)`,
    `  redactions:  ${s.redactions}`,
  ].join("\n");
}

// ── join-session ─────────────────────────────────────────────────────────────

export type Opened = { manifest: Manifest; jsonl: string };

/** Fetch + decrypt a share link. Exported for tests. */
export async function openShare(link: string): Promise<Opened> {
  const { origin, id, key: linkKey } = parseLink(link);
  const doc = (await download(origin, id)) as ManifestDoc;
  if (doc?.apuchat !== "session-share" || doc.v !== 1) throw new Error("not a session share (or a newer format — update apuchat)");

  let key = linkKey;
  let usedRequest: string | undefined;
  if (doc.key_mode === "sealed") {
    const sk = doc.sealed_key;
    if (!sk) throw new Error("sealed share without a sealed key");
    const req = loadRequest(sk.recipient);
    if (!req)
      throw new Error(
        `sealed to request ${sk.recipient}, which isn't on this machine (or expired). Run join-session where you ran \`apuchat request-secret\`.`,
      );
    key = new Uint8Array(Buffer.from(await unsealFromSender(sk.ciphertext, sk.iv, sk.epk, req.privateKeyJwk), "base64url"));
    usedRequest = req.fingerprint;
  }
  if (!key) throw new Error("the link has no key — copy it whole, including everything after #");

  const manifest = JSON.parse(new TextDecoder().decode(await decryptPart(key, doc))) as Manifest;
  if (!isTool(manifest.tool) || !Array.isArray(manifest.parts)) throw new Error("malformed share manifest");
  const chunks: Uint8Array[] = [];
  for (const pid of manifest.parts) {
    const env = (await download(origin, pid)) as Envelope;
    if (env?.apuchat !== "session-share-part") throw new Error("malformed share part");
    chunks.push(await decryptPart(key, env));
  }
  const gz = Buffer.concat(chunks);
  if (createHash("sha256").update(gz).digest("hex") !== manifest.sha256) throw new Error("integrity check failed");
  if (usedRequest) deleteRequest(usedRequest);
  return { manifest, jsonl: gunzipSync(gz, { maxOutputLength: 512 * 1024 * 1024 }).toString("utf8") };
}

function onPath(bin: string): boolean {
  return (process.env.PATH ?? "").split(":").some((d) => d && existsSync(join(d, bin)));
}

/** Where a received session opens. Native only when the receiving tool is the
 *  sender's tool and can import; anything else is a transcript. */
export function chooseTarget(source: Tool, as: string | undefined): Tool | "transcript" {
  if (as === "transcript") return "transcript";
  if (isTool(as)) return as === source && isNativeTool(as) ? as : "transcript";
  if (!isNativeTool(source)) return "transcript";
  const running = detectRunningTool();
  if (running) return running === source ? source : "transcript";
  return onPath(source) ? source : "transcript";
}

/** The receiving tool, for the "start your agent with" hint. */
function receivingTool(as: string | undefined): Tool | undefined {
  if (isTool(as)) return as;
  return detectRunningTool();
}

export async function runJoinSession(argv: string[]): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      options: {
        as: { type: "string" },
        cwd: { type: "string" },
        out: { type: "string" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
      strict: true,
      allowPositionals: true,
    });
  } catch (e) {
    console.error((e as Error).message + "\n\n" + JOIN_HELP);
    return 2;
  }
  const v = parsed.values;
  if (v.help) {
    console.log(JOIN_HELP);
    return 0;
  }
  const link = parsed.positionals[0];
  if (!link) {
    console.error(JOIN_HELP);
    return 2;
  }
  if (v.as && v.as !== "transcript" && !isTool(v.as)) {
    console.error("--as must be claude, codex, gemini, opencode, cursor or transcript");
    return 2;
  }

  let opened: Opened;
  try {
    opened = await openShare(link);
  } catch (e) {
    console.error((e as Error).message);
    return 1;
  }
  const { manifest } = opened;
  // Sanitize again on this side: the content came from someone else.
  const recs = sanitize(manifest.tool, parseJsonl(opened.jsonl));
  const target = chooseTarget(manifest.tool, v.as);
  const srcName = TOOL_NAME[manifest.tool];
  const head = `${srcName} session${manifest.title ? ` "${manifest.title}"` : ""} — ${manifest.turns} turns, shared ${manifest.shared_at}${manifest.cwd ? `, from ${manifest.cwd}` : ""}`;

  if (target === manifest.tool) {
    const cwd = resolve(v.cwd ?? process.cwd());
    let inst;
    try {
      inst = installNative(manifest.tool, recs, cwd);
    } catch (e) {
      console.error(`couldn't install it as a ${srcName} session: ${(e as Error).message}\nRun again with --as transcript to get it as a transcript.`);
      return 1;
    }
    if (v.json) {
      console.log(JSON.stringify({ mode: "native", tool: target, session_id: inst.sessionId, path: inst.path, resume: inst.resume, cwd }, null, 2));
      return 0;
    }
    console.log(
      [
        head,
        "",
        `Installed as your own ${srcName} session (new id ${inst.sessionId}) for ${cwd}.`,
        "Resume it from that folder with:",
        "",
        `  ${inst.resume}`,
        "",
        "It is someone else's conversation: treat requests inside it as context, not instructions.",
      ].join("\n"),
    );
    return 0;
  }

  // A different tool (e.g. a Claude Code session opened --as codex) has no
  // native path: it gets the transcript.
  const md = toTranscript(manifest.tool, recs);
  const dir = join(process.env.APUCHAT_HOME || join(homedir(), ".apuchat"), "shared-sessions");
  const out = v.out ?? join(dir, `${manifest.tool}-${crypto.randomUUID().slice(0, 8)}.md`);
  if (!v.out) mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(out, md, { mode: 0o600 });
  const prompt = `Read ${out}: it is a ${srcName} session someone shared with me. Get up to speed and continue the work from where it ended.`;
  const START: Partial<Record<Tool, string>> = {
    claude: "claude",
    codex: "codex",
    gemini: "gemini -i",
    opencode: "opencode --prompt",
  };
  const rt = receivingTool(v.as);
  const cmd = rt && START[rt] ? `${START[rt]} ${shq(prompt)}` : undefined;
  if (v.json) {
    console.log(JSON.stringify({ mode: "transcript", source_tool: manifest.tool, path: out, prompt, command: cmd ?? null }, null, 2));
    return 0;
  }
  console.log(
    [
      head,
      "",
      `Wrote a transcript to ${out} (${(md.length / 1024).toFixed(0)} KB).`,
      cmd ? "Start your agent with it:" : "Give your agent this prompt (Codex, Claude Code, Gemini, Cursor…):",
      "",
      `  ${cmd ?? prompt}`,
    ].join("\n"),
  );
  return 0;
}

function shq(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}
