import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, test } from "node:test";
import { Effect, Result } from "effect";
import { createSessionAdapters, OPENCODE_UNSUPPORTED_SCHEMA } from "./adapters.ts";
import { type SessionOperation, runOperation } from "./engine.ts";
import { JoelclawIndexLive } from "./joelclaw-index.ts";
import type { ToolPayload } from "./presenter.ts";
import { makeSessionStore, sessionStoreLayer } from "./session-store.ts";

// Every fixture here is synthetic and built in a temporary directory.
const PI_SESSION_ID = "0b9f2c1e-7a44-4c55-9e0d-pi0fixture001";
const OPENCODE_SESSION_ID = "ses_fixture_v2_alpha";
const OPENCODE_V1_SESSION_ID = "ses_fixture_v1_alpha";
const NOW = 1_765_000_000_000;

const temporaryDirectories: string[] = [];
afterEach(async () => {
  while (temporaryDirectories.length > 0) {
    const path = temporaryDirectories.pop();
    if (path) await rm(path, { recursive: true, force: true });
  }
});

async function scratch(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  temporaryDirectories.push(root);
  return root;
}

/** A home with one Pi session that mentions the shared search word. */
async function homeWithPiSession(): Promise<string> {
  const home = await scratch("session-reader-isolation-");
  const directory = join(home, ".pi/agent/sessions/--work-project--");
  await mkdir(directory, { recursive: true });
  const lines = [
    { type: "session", id: PI_SESSION_ID, cwd: "/work/project" },
    { type: "message", message: { role: "user", content: "pi side mentions marmalade evidence" } },
    { type: "message", message: { role: "assistant", content: "pi assistant reply" } },
  ];
  await writeFile(
    join(directory, `2026-12-01T00-00-00-000Z_${PI_SESSION_ID}.jsonl`),
    `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`,
  );
  return home;
}

function walDatabase(path: string): DatabaseSync {
  const database = new DatabaseSync(path);
  database.exec("PRAGMA journal_mode = WAL");
  return database;
}

function v1Database(path: string): void {
  const database = walDatabase(path);
  database.exec(`
    CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT NOT NULL,
      time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL);
    CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL,
      time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
    CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT NOT NULL, session_id TEXT NOT NULL,
      time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
  `);
  database.prepare("INSERT INTO session VALUES (?, ?, ?, ?)").run(OPENCODE_V1_SESSION_ID, "/work/v1", NOW, NOW + 10);
  database
    .prepare("INSERT INTO message VALUES (?, ?, ?, ?, ?)")
    .run("msg_v1_user", OPENCODE_V1_SESSION_ID, NOW + 1, NOW + 1, JSON.stringify({ role: "user" }));
  database
    .prepare("INSERT INTO part VALUES (?, ?, ?, ?, ?, ?)")
    .run(
      "prt_v1_user",
      "msg_v1_user",
      OPENCODE_V1_SESSION_ID,
      NOW + 2,
      NOW + 2,
      JSON.stringify({ type: "text", text: "v1 opencode marmalade question" }),
    );
  database.close();
}

/**
 * Build the session_v2/session_message/session_part layout with the column
 * names and `data` shapes OpenCode writes, filled with synthetic text.
 */
function v2Database(path: string): void {
  const database = walDatabase(path);
  database.exec(`
    CREATE TABLE session_v2 (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, workspace_id TEXT, parent_id TEXT,
      slug TEXT NOT NULL, directory TEXT NOT NULL, path TEXT, title TEXT, version TEXT NOT NULL,
      time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL);
    CREATE TABLE session_message (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL,
      time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
    CREATE TABLE session_part (
      message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
      type TEXT NOT NULL, call_id TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL,
      data TEXT NOT NULL, PRIMARY KEY (message_id, ordinal));
  `);
  database
    .prepare("INSERT INTO session_v2 VALUES (?, ?, NULL, NULL, ?, ?, NULL, ?, ?, ?, ?)")
    .run(OPENCODE_SESSION_ID, "prj_fixture", "alpha", "/work/v2", "Quince planning", "1", NOW, NOW + 100);

  const message = database.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)");
  // `time_created` runs backwards against `seq` so ordering must come from seq.
  const messages: ReadonlyArray<readonly [string, string, number, unknown]> = [
    ["msg_a_user", "user", 1, { time: { created: NOW }, text: "first marmalade question from the user" }],
    [
      "msg_b_assistant",
      "assistant",
      2,
      { time: { created: NOW, completed: NOW + 5 }, agent: "build", content: [], finish: "tool-calls" },
    ],
    ["msg_c_synthetic", "synthetic", 3, { time: { created: NOW }, text: "synthetic runtime note", description: "x" }],
    [
      "msg_d_assistant",
      "assistant",
      4,
      {
        time: { created: NOW },
        agent: "build",
        content: [{ type: "text", text: "inline assistant content marmalade" }],
        finish: "stop",
      },
    ],
    ["msg_e_incomplete", "assistant", 5, { time: { created: NOW }, agent: "build", content: [] }],
    ["msg_f_idle", "idle", 6, { time: { created: NOW }, outcome: "done" }],
    ["msg_g_user", "user", 7, { time: { created: NOW }, text: "second user turn" }],
  ];
  for (const [index, [id, type, seq, data]] of messages.entries()) {
    const created = NOW + 1_000 - index;
    message.run(id, OPENCODE_SESSION_ID, type, seq, created, created, JSON.stringify(data));
  }
  // The inline-content assistant message is complete; give it a completed time.
  database
    .prepare("UPDATE session_message SET data = json_set(data, '$.time.completed', ?) WHERE id = ?")
    .run(NOW + 9, "msg_d_assistant");
  database.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)").run(
    "msg_h_broken", OPENCODE_SESSION_ID, "user", 8, NOW, NOW, "{not json",
  );

  const part = database.prepare("INSERT INTO session_part VALUES (?, ?, ?, ?, NULL, ?, ?, ?)");
  // Inserted out of ordinal order so ordering must come from `ordinal`.
  part.run("msg_b_assistant", OPENCODE_SESSION_ID, 2, "text", NOW, NOW, JSON.stringify({
    type: "text", text: "assistant marmalade answer after the tool", native: { itemId: "i" },
  }));
  part.run("msg_b_assistant", OPENCODE_SESSION_ID, 0, "reasoning", NOW, NOW, JSON.stringify({
    type: "reasoning", text: "hidden reasoning must not appear", native: { reasoningEncryptedContent: "z".repeat(20_000) },
  }));
  part.run("msg_b_assistant", OPENCODE_SESSION_ID, 1, "tool", NOW, NOW, JSON.stringify({
    type: "tool",
    id: "call_1",
    name: "bash",
    executed: false,
    native: { itemId: "i" },
    state: {
      status: "completed",
      input: { command: "ls marmalade-dir" },
      content: [{ type: "text", text: `tool output line\n${"y".repeat(10_000)}` }],
      metadata: {},
    },
    time: { created: NOW, ran: NOW, completed: NOW },
  }));
  part.run("msg_e_incomplete", OPENCODE_SESSION_ID, 0, "text", NOW, NOW, JSON.stringify({
    type: "text", text: "unfinished assistant text must not appear",
  }));
  database.close();
}

/** Add one more v2 session whose single user message carries `text`. */
function addV2Session(path: string, id: string, title: string, text: string, updated: number): void {
  const database = new DatabaseSync(path);
  database
    .prepare("INSERT INTO session_v2 VALUES (?, ?, NULL, NULL, ?, ?, NULL, ?, ?, ?, ?)")
    .run(id, "prj_fixture", id, "/work/v2", title, "1", NOW, updated);
  database
    .prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(`msg_${id}`, id, "user", 1, NOW, NOW, JSON.stringify({ time: { created: NOW }, text }));
  database.close();
}

/** Wrap the OpenCode adapter so chosen reads fail, keeping the real store. */
function failOpenCodeReads(
  registry: Registry,
  shouldFail: (path: string, readNumber: number) => boolean,
): Registry {
  const reads = new Map<string, number>();
  return registry.map((adapter) =>
    adapter.runtime !== "opencode"
      ? adapter
      : {
          ...adapter,
          read: async (locator, signal) => {
            const readNumber = (reads.get(locator.path) ?? 0) + 1;
            reads.set(locator.path, readNumber);
            if (shouldFail(locator.path, readNumber)) throw new Error("synthetic read failure");
            return adapter.read(locator, signal);
          },
        },
  );
}

/** A WAL SQLite file with neither known OpenCode layout. */
function unknownDatabase(path: string): void {
  const database = walDatabase(path);
  database.exec("CREATE TABLE migration (id TEXT PRIMARY KEY, time_completed INTEGER NOT NULL)");
  database.close();
}

async function registryFor(build: (path: string) => void) {
  const home = await homeWithPiSession();
  const openCodeDatabase = join(await scratch("session-reader-opencode-db-"), "opencode.db");
  build(openCodeDatabase);
  return {
    openCodeDatabase,
    registry: createSessionAdapters({ home, grokHome: join(home, ".grok"), openCodeDatabase }),
  };
}

type Registry = Awaited<ReturnType<typeof registryFor>>["registry"];

async function run(
  registry: Registry,
  operation: SessionOperation,
): Promise<Result.Result<ToolPayload, { readonly message: string }>> {
  return Effect.runPromise(
    runOperation(operation).pipe(
      Effect.provide(sessionStoreLayer(registry)),
      Effect.provide(JoelclawIndexLive),
      Effect.result,
    ),
  );
}

async function succeed(registry: Registry, operation: SessionOperation): Promise<ToolPayload> {
  const result = await run(registry, operation);
  if (Result.isFailure(result)) assert.fail(`operation failed: ${result.failure.message}`);
  return result.success;
}

const search = (query: string, agent: "all" | "opencode" = "all"): SessionOperation => ({
  _tag: "Search",
  query,
  agent,
  source: "local",
  machine: "fixture",
  limit: 10,
  maxFiles: 50,
  cwd: "/work",
  extract: false,
});

const chunks = (query: string): SessionOperation => ({
  _tag: "Chunks",
  query,
  source: "local",
  machine: "fixture",
  limit: 10,
  contextBefore: 1,
  contextAfter: 1,
  maxFiles: 50,
  cwd: "/work",
  excludeCurrent: false,
  warnings: [],
});

const inspect = (sessionId: string, around: string): SessionOperation => ({
  _tag: "Inspect",
  sessionId,
  around,
  before: 1,
  after: 1,
});

const extract = (sessionId: string, query: string): SessionOperation => ({
  _tag: "Extract",
  sessionId,
  query,
});

function hitAgents(payload: ToolPayload): readonly string[] {
  const hits = (payload.details as { readonly localHits: readonly { readonly agent: string }[] }).localHits;
  return hits.map((hit) => hit.agent).sort();
}

describe("OpenCode schema v1", () => {
  test("searches and inspects as before", async () => {
    const { registry } = await registryFor(v1Database);
    const found = await succeed(registry, search("marmalade"));
    assert.deepEqual(hitAgents(found), ["opencode", "pi"]);

    const inspected = await succeed(registry, inspect(OPENCODE_V1_SESSION_ID, "marmalade"));
    assert.match(inspected.text, /v1 opencode marmalade question/u);

    const health = await Effect.runPromise(makeSessionStore(registry).adapterHealth);
    const openCode = health.find((entry) => entry.runtime === "opencode");
    assert.equal(openCode?.status, "healthy");
    assert.match(openCode?.detail ?? "", /schema v1/u);
  });
});

describe("OpenCode schema v2", () => {
  test("reads messages by seq and parts by ordinal into the domain transcript", async () => {
    const { registry } = await registryFor(v2Database);
    const adapter = registry.find((candidate) => candidate.runtime === "opencode");
    assert.ok(adapter);
    const signal = new AbortController().signal;
    const located = [];
    for await (const locator of adapter.discover({ maxFiles: 5, signal })) located.push(locator);
    assert.equal(located.length, 1);
    assert.equal(located[0].mtimeMs, NOW + 100);

    const transcript = await adapter.read(located[0], signal);
    assert.equal(transcript.sessionId, OPENCODE_SESSION_ID);
    assert.equal(transcript.title, "Quince planning");
    assert.equal(transcript.cwdKey, "/work/v2");
    assert.equal(transcript.startedAt, new Date(NOW).toISOString());
    assert.deepEqual(
      transcript.entries.map((entry) => [entry.role, entry.kind, entry.text.split("\n")[0]]),
      [
        ["user", "message", "first marmalade question from the user"],
        ["tool", "tool", 'bash {"command":"ls marmalade-dir"}'],
        ["assistant", "message", "assistant marmalade answer after the tool"],
        ["assistant", "message", "inline assistant content marmalade"],
        ["user", "message", "second user turn"],
      ],
    );
    const tool = transcript.entries[1];
    assert.match(tool.text, /tool output line/u);
    assert.equal(tool.truncated, true);
    assert.ok(tool.text.length < 8_000);
    const serialized = JSON.stringify(transcript);
    for (const hidden of ["hidden reasoning", "synthetic runtime note", "unfinished assistant", "zzzz"]) {
      assert.equal(serialized.includes(hidden), false, hidden);
    }
  });

  test("search, chunks, inspect and context all work", async () => {
    const { registry } = await registryFor(v2Database);

    const found = await succeed(registry, search("marmalade"));
    assert.deepEqual(hitAgents(found), ["opencode", "pi"]);
    assert.match(found.text, /Title: Quince planning/u);
    assert.doesNotMatch(found.text, /Skipped/u);

    const byTitle = await succeed(registry, search("quince", "opencode"));
    assert.deepEqual(hitAgents(byTitle), ["opencode"]);

    const chunked = await succeed(registry, chunks("marmalade"));
    const shown = (chunked.details as { readonly chunks: readonly { readonly sessionId?: string; readonly matchCount: number }[] }).chunks;
    const openCodeChunk = shown.find((chunk) => chunk.sessionId === OPENCODE_SESSION_ID);
    assert.ok(openCodeChunk);
    assert.equal(openCodeChunk.matchCount, 4);

    const inspected = await succeed(registry, inspect(OPENCODE_SESSION_ID, "inline assistant"));
    assert.match(inspected.text, /inline assistant content marmalade/u);

    const context = await succeed(registry, extract(OPENCODE_SESSION_ID, "marmalade"));
    assert.equal((context.details as { readonly lineCount: number }).lineCount, 5);

    const health = await Effect.runPromise(makeSessionStore(registry).adapterHealth);
    const openCode = health.find((entry) => entry.runtime === "opencode");
    assert.equal(openCode?.status, "healthy");
    assert.match(openCode?.detail ?? "", /schema v2/u);
  });
});

describe("OpenCode schema edge cases", () => {
  test("v2 tables missing a column degrade health and give the clean schema error", async () => {
    const { registry } = await registryFor((path) => {
      v2Database(path);
      const database = new DatabaseSync(path);
      database.exec("ALTER TABLE session_message DROP COLUMN seq");
      database.close();
    });

    const health = await Effect.runPromise(makeSessionStore(registry).adapterHealth);
    const openCode = health.find((entry) => entry.runtime === "opencode");
    assert.equal(openCode?.status, "degraded");
    assert.equal(openCode?.detail, "unsupported OpenCode schema: column seq is missing");

    for (const operation of [inspect(OPENCODE_SESSION_ID, "x"), extract(OPENCODE_SESSION_ID, "x")]) {
      const failed = await run(registry, operation);
      assert.ok(Result.isFailure(failed));
      assert.match(failed.failure.message, /unsupported OpenCode schema: column seq is missing/u);
      assert.doesNotMatch(failed.failure.message, /no such column/u);
    }

    const found = await succeed(registry, search("marmalade"));
    assert.deepEqual(hitAgents(found), ["pi"]);
    assert.match(
      found.text,
      /Skipped opencode: 1 of 1 scanned sessions unreadable \(unsupported OpenCode schema: column seq is missing\)/u,
    );
    const piInspect = await succeed(registry, inspect(PI_SESSION_ID, "marmalade"));
    assert.match(piInspect.text, /pi side mentions marmalade evidence/u);
  });

  test("content arrays mixing strings and objects keep the text and never throw", async () => {
    const { registry } = await registryFor((path) => {
      v2Database(path);
      const database = new DatabaseSync(path);
      database.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)").run(
        "msg_i_mixed", OPENCODE_SESSION_ID, "assistant", 9, NOW, NOW,
        JSON.stringify({
          time: { created: NOW, completed: NOW + 1 },
          content: ["plain mixed string", { type: "text", text: "object mixed text" }, 42, { type: "image" }, { type: "text", text: 7 }, null],
        }),
      );
      database.prepare("INSERT INTO session_part VALUES (?, ?, ?, ?, NULL, ?, ?, ?)").run(
        "msg_i_mixed", OPENCODE_SESSION_ID, 0, "tool", NOW, NOW,
        JSON.stringify({
          type: "tool",
          name: "read",
          state: { status: "completed", input: { path: "a" }, content: ["string output", { type: "text", text: "object output" }, ["nested"]] },
        }),
      );
      // An object where an array belongs is skipped, not iterated by key.
      database.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)").run(
        "msg_j_object_content", OPENCODE_SESSION_ID, "assistant", 10, NOW, NOW,
        JSON.stringify({ time: { created: NOW, completed: NOW + 1 }, content: { type: "text", text: "not an array" } }),
      );
      database.close();
    });
    const adapter = registry.find((candidate) => candidate.runtime === "opencode");
    assert.ok(adapter);
    const transcript = await adapter.read(
      { agent: "opencode", path: `${adapter.root}#session=${OPENCODE_SESSION_ID}`, mtimeMs: 0, mtime: "" },
      new AbortController().signal,
    );
    const texts = transcript.entries.map((entry) => entry.text);
    assert.ok(texts.includes("plain mixed string\nobject mixed text"));
    assert.ok(texts.includes('read {"path":"a"}\nstring output\nobject output'));
    assert.equal(JSON.stringify(transcript).includes("not an array"), false);
    assert.equal(texts.length, 7);
  });

  test("a store with both layouts reads v2", async () => {
    const { registry } = await registryFor((path) => {
      v1Database(path);
      v2Database(`${path}.v2`);
      const database = new DatabaseSync(path);
      database.exec(`ATTACH DATABASE '${path}.v2' AS v2`);
      for (const table of ["session_v2", "session_message", "session_part"]) {
        database.exec(`CREATE TABLE ${table} AS SELECT * FROM v2.${table}`);
      }
      database.exec("DETACH DATABASE v2");
      database.close();
    });
    const adapter = registry.find((candidate) => candidate.runtime === "opencode");
    assert.ok(adapter);
    const signal = new AbortController().signal;
    const located = [];
    for await (const locator of adapter.discover({ maxFiles: 5, signal })) located.push(locator);
    assert.deepEqual(
      located.map((locator) => decodeURIComponent(locator.path.split("#session=")[1] ?? "")),
      [OPENCODE_SESSION_ID],
    );
    assert.match((await adapter.health(signal)).detail, /schema v2/u);
    const inspected = await succeed(registry, inspect(OPENCODE_SESSION_ID, "inline assistant"));
    assert.match(inspected.text, /inline assistant content marmalade/u);
  });
});

describe("per-runtime isolation", () => {
  test("search reports partial skips even when other reads in that runtime succeed", async () => {
    const built = await registryFor((path) => {
      v2Database(path);
      addV2Session(path, "ses_fixture_v2_beta", "Beta", "beta marmalade note", NOW + 50);
    });
    const registry = failOpenCodeReads(built.registry, (path) => path.endsWith("ses_fixture_v2_beta"));

    const found = await succeed(registry, search("marmalade"));
    assert.deepEqual(hitAgents(found), ["opencode", "pi"]);
    assert.match(
      found.text,
      /Skipped opencode: 1 of 2 scanned sessions unreadable \(synthetic read failure\)/u,
    );
    const skipped = (found.details as { readonly skipped: readonly unknown[] }).skipped;
    assert.deepEqual(skipped, [
      { runtime: "opencode", reason: "synthetic read failure", unreadable: 1, scanned: 2 },
    ]);

    const chunked = await succeed(registry, chunks("marmalade"));
    assert.match(chunked.text, /Skipped opencode: 1 of 2 scanned sessions unreadable/u);
  });

  test("chunks back-fill a hit whose second read fails", async () => {
    const built = await registryFor((path) => {
      v2Database(path);
      // The title match ranks this session first, so it is the hit that fails.
      addV2Session(path, "ses_fixture_v2_gamma", "marmalade gamma", "gamma marmalade note", NOW + 50);
    });
    // Rank against the plain registry so the wrapped one starts at read one.
    const found = await succeed(built.registry, search("marmalade"));
    const firstHit = (found.details as { readonly localHits: readonly { readonly sessionId?: string }[] }).localHits[0];
    assert.equal(firstHit?.sessionId, "ses_fixture_v2_gamma");

    const registry = failOpenCodeReads(
      built.registry,
      (path, readNumber) => path.endsWith("ses_fixture_v2_gamma") && readNumber > 1,
    );

    const chunked = await succeed(registry, { ...chunks("marmalade"), limit: 2 } as SessionOperation);
    const shown = (chunked.details as { readonly chunks: readonly { readonly sessionId?: string }[] }).chunks;
    assert.equal(shown.length, 2);
    assert.equal(shown.some((chunk) => chunk.sessionId === "ses_fixture_v2_gamma"), false);
    assert.match(chunked.text, /Skipped opencode: 1 matched session unreadable for chunks \(.*synthetic read failure\)/u);
  });

  test("a store with neither schema degrades OpenCode only", async () => {
    const { registry, openCodeDatabase } = await registryFor(unknownDatabase);

    const health = await Effect.runPromise(makeSessionStore(registry).adapterHealth);
    const openCode = health.find((entry) => entry.runtime === "opencode");
    assert.equal(openCode?.status, "degraded");
    assert.match(openCode?.detail ?? "", new RegExp(OPENCODE_UNSUPPORTED_SCHEMA, "u"));
    assert.equal(health.find((entry) => entry.runtime === "pi")?.status, "healthy");

    const found = await succeed(registry, search("marmalade"));
    assert.deepEqual(hitAgents(found), ["pi"]);
    assert.match(found.text, /Skipped opencode: unsupported OpenCode schema/u);

    const chunked = await succeed(registry, chunks("marmalade"));
    assert.match(chunked.text, /Skipped opencode: unsupported OpenCode schema/u);

    // The cross-runtime check: a Pi id resolves while OpenCode's store is broken.
    const piInspect = await succeed(registry, inspect(PI_SESSION_ID, "marmalade"));
    assert.match(piInspect.text, /pi side mentions marmalade evidence/u);
    const piContext = await succeed(registry, extract(PI_SESSION_ID, "marmalade"));
    assert.equal((piContext.details as { readonly lineCount: number }).lineCount, 3);

    for (const sessionId of [
      OPENCODE_SESSION_ID,
      `${openCodeDatabase}#session=${OPENCODE_SESSION_ID}`,
    ]) {
      for (const operation of [inspect(sessionId, "x"), extract(sessionId, "x")]) {
        const failed = await run(registry, operation);
        assert.ok(Result.isFailure(failed));
        assert.match(failed.failure.message, /unsupported OpenCode schema/u);
        assert.doesNotMatch(failed.failure.message, /no such table/u);
      }
    }
  });

  test("a corrupt OpenCode store degrades with a short reason", async () => {
    const { registry } = await registryFor((path) => {
      writeFileSync(path, "this is not sqlite at all, just bytes".repeat(200));
    });
    const health = await Effect.runPromise(makeSessionStore(registry).adapterHealth);
    const openCode = health.find((entry) => entry.runtime === "opencode");
    assert.equal(openCode?.status, "degraded");
    assert.equal(openCode?.detail, "OpenCode store is corrupt or not SQLite");
    const piInspect = await succeed(registry, inspect(PI_SESSION_ID, "marmalade"));
    assert.match(piInspect.text, /pi side mentions marmalade evidence/u);
  });
});
