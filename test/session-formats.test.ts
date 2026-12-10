// Gemini CLI, opencode and Cursor adapters: what is kept, what is dropped,
// and how each lands on the receiving side.

import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  detectFormat,
  detectRunningTool,
  installNative,
  opencodeId,
  parseJsonl,
  readSession,
  sanitize,
  toTranscript,
} from "../src/session-formats.js";
import { chooseTarget } from "../src/session-share.js";

let home: string;
const saved = { ...process.env };

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "apuchat-formats-"));
  process.env.APUCHAT_HOME = join(home, "apuchat");
});

afterEach(() => {
  process.env = { ...saved };
});

// ── Gemini CLI ───────────────────────────────────────────────────────────────

const GEMINI_SID = "08d8dadc-688b-47cb-9c71-996125f9568b";

function geminiLog(): string {
  return [
    { sessionId: GEMINI_SID, projectHash: "f".repeat(64), startTime: "2026-12-01T10:00:00Z", lastUpdated: "2026-12-01T10:05:00Z", kind: "main" },
    { id: "m1", timestamp: "t", type: "user", content: [{ text: "the word is KIWI-7" }] },
    { id: "m2", timestamp: "t", type: "gemini", content: "first draft", thoughts: [{ subject: "private", description: "musing" }], tokens: { input: 10 }, model: "gemini-x" },
    { id: "m2", timestamp: "t", type: "gemini", content: "final answer", thoughts: [{ subject: "private", description: "musing" }], tokens: { input: 12 }, model: "gemini-x",
      toolCalls: [{ id: "c1", name: "read_file", args: { path: "a.txt" }, status: "success" }] },
    { $patch: { id: "m2", toolCalls: [{ id: "c1", result: [{ functionResponse: { response: { output: "file body" } } }] }] } },
    { id: "m3", timestamp: "t", type: "user", content: [{ text: "abandoned branch" }] },
    { $rewindTo: "m3" },
    { id: "m4", timestamp: "t", type: "error", content: "quota exceeded for project 1234" },
    { id: "m5", timestamp: "t", type: "user", content: [{ text: "go on" }] },
    { $set: { lastUpdated: "2026-12-01T10:06:00Z" } },
  ]
    .map((r) => JSON.stringify(r))
    .join("\n");
}

describe("gemini", () => {
  it("replays the log: replacements, patches and rewinds; drops thoughts, tokens, errors and the project hash", () => {
    const recs = sanitize("gemini", parseJsonl(geminiLog()));
    const text = JSON.stringify(recs);
    expect(recs[0]).toEqual({ sessionId: GEMINI_SID, startTime: "2026-12-01T10:00:00Z", lastUpdated: "2026-12-01T10:05:00Z", kind: "main" });
    expect(recs.slice(1).map((r) => r.id)).toEqual(["m1", "m2", "m5"]);
    expect(text).toContain("final answer");
    expect(text).toContain("file body");
    for (const gone of ["first draft", "musing", "abandoned branch", "quota exceeded", "projectHash", '"tokens"']) expect(text).not.toContain(gone);
  });

  it("is detected, and installs a file gemini's --session-file accepts", () => {
    expect(detectFormat(parseJsonl(geminiLog()))).toBe("gemini");
    const recs = sanitize("gemini", parseJsonl(geminiLog()));
    const inst = installNative("gemini", recs, "/home/bob/work");
    expect(inst.resume).toBe(`gemini --session-file ${inst.path}`);
    const lines = parseJsonl(readFileSync(inst.path, "utf8"));
    // gemini recognizes the header only with sessionId AND projectHash
    expect(lines[0].sessionId).toBe(inst.sessionId);
    expect(lines[0].projectHash).toBe(createHash("sha256").update("/home/bob/work").digest("hex"));
    expect(readFileSync(inst.path, "utf8")).not.toContain(GEMINI_SID);
  });

  it("transcript shows turns and tool results", () => {
    const md = toTranscript("gemini", sanitize("gemini", parseJsonl(geminiLog())));
    expect(md).toContain("# Shared Gemini CLI session");
    expect(md).toContain("KIWI-7");
    expect(md).toContain("read_file");
    expect(md).toContain("file body");
    expect(md).not.toContain("musing");
  });

  it("reads the legacy single-JSON file", () => {
    const f = join(home, "legacy.json");
    writeFileSync(f, JSON.stringify({ sessionId: GEMINI_SID, projectHash: "h", messages: [{ id: "a", type: "user", content: "hi" }] }));
    const recs = readSession(f);
    expect(detectFormat(recs)).toBe("gemini");
    expect(sanitize("gemini", recs).map((r) => r.id ?? "header")).toEqual(["header", "a"]);
  });
});

// ── opencode ─────────────────────────────────────────────────────────────────

const OC_SID = "ses_d9f726775ffe0DsWpg2r2sdMUh";

function opencodeExport() {
  return {
    info: { id: OC_SID, slug: "quick-knight", projectID: "global", directory: "/home/alice/proj", path: "home/alice/proj", title: "Fruit", version: "1.18.18",
      time: { created: 1, updated: 2 }, cost: 0.5, tokens: { input: 9 }, permission: [{ permission: "question", action: "deny" }] },
    messages: [
      { info: { id: "msg_2608d98e30010V0w2nu7r3S39G", sessionID: OC_SID, role: "user", time: { created: 1 }, summary: { diffs: [] }, agent: "build" },
        parts: [{ id: "prt_2608d98ef001aaaaaaaaaaaaaa", sessionID: OC_SID, messageID: "msg_2608d98e30010V0w2nu7r3S39G", type: "text", text: "the word is MANGO-5" }] },
      { info: { id: "msg_2608da093001UIRv7AJpnYE4y4", sessionID: OC_SID, parentID: "msg_2608d98e30010V0w2nu7r3S39G", role: "assistant", time: { created: 2 }, cost: 0.5,
          tokens: { input: 9, output: 1 }, providerID: "p", modelID: "m", mode: "build", path: { cwd: "/home/alice/proj", root: "/" } },
        parts: [
          { id: "prt_2608dab4c001bbbbbbbbbbbbbb", type: "step-start", snapshot: "abc" },
          { id: "prt_2608dab5b001cccccccccccccc", type: "tool", tool: "read", callID: "c1",
            state: { status: "completed", input: { filePath: "nota.txt" }, output: "MANGO-5", metadata: { preview: "secret preview" }, title: "nota.txt" } },
          { id: "prt_2608dad6e001dddddddddddddd", type: "reasoning", text: "private musing" },
          { id: "prt_2608dad6e002eeeeeeeeeeeeee", type: "step-finish", reason: "stop", tokens: { input: 9 }, cost: 0.5 },
        ] },
    ],
  };
}

describe("opencode", () => {
  it("is read from an export file and detected", () => {
    const f = join(home, "export.json");
    writeFileSync(f, JSON.stringify(opencodeExport(), null, 2));
    const recs = readSession(f);
    expect(recs).toHaveLength(1);
    expect(detectFormat(recs)).toBe("opencode");
  });

  it("drops usage, permissions, tool metadata, snapshots and reasoning", () => {
    const [rec] = sanitize("opencode", [opencodeExport()]);
    const text = JSON.stringify(rec);
    expect(text).toContain("MANGO-5");
    expect(text).toContain("nota.txt");
    for (const gone of ['"cost"', '"tokens"', "permission", "secret preview", '"snapshot"', "private musing", '"summary"'])
      expect(text).not.toContain(gone);
  });

  it("mints ids in opencode's own shape: one millisecond each, counter 1", () => {
    const ms = 1796916222091;
    const a = opencodeId("msg", ms);
    const b = opencodeId("msg", ms + 1);
    expect(a).toMatch(/^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
    expect(parseInt(a.slice(4, 16), 16) & 0xfff).toBe(1);
    expect(a < b).toBe(true);
    // sessions are bit-inverted so the newest sorts first
    expect(opencodeId("ses", ms + 1, true) < opencodeId("ses", ms, true)).toBe(true);
  });

  it.skipIf(process.platform === "win32")("installs through `opencode import` with fresh ids and the receiver's folder", () => {
    // a stand-in `opencode` that records what it was asked to import
    const bin = join(home, "bin");
    mkdirSync(bin);
    const seen = join(home, "imported.json");
    writeFileSync(join(bin, "opencode"), `#!/bin/sh\n[ "$1" = import ] && cp "$2" "${seen}"\n`);
    chmodSync(join(bin, "opencode"), 0o755);
    process.env.PATH = `${bin}:${process.env.PATH}`;

    const recs = sanitize("opencode", [opencodeExport()]);
    const inst = installNative("opencode", recs, "/home/bob/work", new Date(1796916300000));
    expect(inst.resume).toBe(`opencode -s ${inst.sessionId}`);
    const out = JSON.parse(readFileSync(seen, "utf8"));
    const text = JSON.stringify(out);
    expect(text).not.toContain(OC_SID);
    expect(text).not.toContain("msg_2608d98e30010V0w2nu7r3S39G");
    expect(out.info.id).toBe(inst.sessionId);
    expect(out.info.directory).toBe("/home/bob/work");
    expect(out.messages[1].info.parentID).toBe(out.messages[0].info.id);
    expect(out.messages[1].parts.every((p: { sessionID?: string }) => !p.sessionID || p.sessionID === inst.sessionId)).toBe(true);
    // the importer requires usage fields; they come back as zeros, never the sender's
    expect(out.messages[1].info.cost).toBe(0);
    expect(out.messages[1].info.tokens.input).toBe(0);
  });

  it("transcript shows text and tool calls", () => {
    const md = toTranscript("opencode", sanitize("opencode", [opencodeExport()]));
    expect(md).toContain("# Shared opencode session: Fruit");
    expect(md).toContain("MANGO-5");
    expect(md).toContain("read");
    expect(md).not.toContain("private musing");
  });
});

// ── Cursor ───────────────────────────────────────────────────────────────────

function cursorChat() {
  return {
    type: "cursor-chat",
    composerId: "0809c85a-60c0-4ae7-9b8f-a76e664d7fca",
    name: "Staking",
    createdAt: 1736468090064,
    secretField: "should not survive",
    messages: [
      { role: "user", text: "add the staking functions", extra: "x" },
      { role: "assistant", text: "done, see diff", tool: { name: "edit_file", args: '{"path":"a.ts"}', result: "ok" } },
    ],
  };
}

describe("cursor", () => {
  it("is rebuilt field by field and always lands as a transcript", () => {
    const recs = sanitize("cursor", [cursorChat()]);
    expect(detectFormat(recs)).toBe("cursor");
    expect(JSON.stringify(recs)).not.toContain("should not survive");
    expect(() => installNative("cursor", recs, "/x")).toThrow();
    const md = toTranscript("cursor", recs);
    expect(md).toContain("# Shared Cursor session: Staking");
    expect(md).toContain("add the staking functions");
    expect(md).toContain("edit_file");
  });
});

// ── Choosing where a session lands ───────────────────────────────────────────

describe("chooseTarget", () => {
  it("native only for the same tool, and never for Cursor", () => {
    expect(chooseTarget("opencode", "opencode")).toBe("opencode");
    expect(chooseTarget("gemini", "opencode")).toBe("transcript");
    expect(chooseTarget("cursor", "cursor")).toBe("transcript");
    expect(chooseTarget("gemini", "transcript")).toBe("transcript");
    for (const k of Object.keys(process.env)) if (/^(CLAUDE|CODEX|GEMINI|OPENCODE|CURSOR)/.test(k)) delete process.env[k];
    expect(chooseTarget("cursor", undefined)).toBe("transcript");
    process.env.GEMINI_CLI = "1";
    expect(chooseTarget("gemini", undefined)).toBe("gemini");
    expect(chooseTarget("opencode", undefined)).toBe("transcript");
  });

  it("detects the running tool from its environment", () => {
    expect(detectRunningTool({ GEMINI_CLI: "1" })).toBe("gemini");
    expect(detectRunningTool({ OPENCODE_TERMINAL: "1" })).toBe("opencode");
    expect(detectRunningTool({ CURSOR_TRACE_ID: "x" })).toBe("cursor");
    expect(detectRunningTool({})).toBeUndefined();
  });
});
