import { execFile } from "node:child_process";
import { open, readFile, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Result, Schema } from "effect";
import {
  compactText,
  parseTranscriptLine,
  redactSecrets,
  sessionMetaFromPath,
  type SessionAgent,
  type SessionFile,
  type Transcript,
  type TranscriptEntry,
} from "./domain.ts";

import { readBoundedJsonl } from "./streaming.ts";

const DISCOVERY_HARD_LIMIT = 50_000;
const OPENCODE_MAX_MESSAGES_PER_SESSION = 2_000;
const OPENCODE_MAX_PARTS_PER_SESSION = 5_000;
const OPENCODE_MAX_DATA_BYTES = 8 * 1024;
const OPENCODE_V2_MAX_TEXT_CHARS = 8 * 1024;
const OPENCODE_V2_MAX_TOOL_INPUT_CHARS = 2 * 1024;
const OPENCODE_V2_MAX_TOOL_OUTPUT_CHARS = 4 * 1024;

/** Message shown when an OpenCode store has neither known table layout. */
export const OPENCODE_UNSUPPORTED_SCHEMA = "unsupported OpenCode schema";

/** Table layouts the OpenCode adapter knows how to read, newest first. */
const OPENCODE_SCHEMAS = [
  { version: "v2", tables: ["session_v2", "session_message", "session_part"] },
  { version: "v1", tables: ["session", "message", "part"] },
] as const;
type OpenCodeSchemaVersion = (typeof OPENCODE_SCHEMAS)[number]["version"];

/**
 * Column probes per layout: every column the read paths select, so a store
 * with the right table names but missing columns reports degraded.
 */
const OPENCODE_SCHEMA_PROBES: Readonly<Record<OpenCodeSchemaVersion, readonly string[]>> = {
  v2: [
    "SELECT id, title, directory, time_created, time_updated FROM session_v2 LIMIT 1",
    "SELECT id, session_id, seq, type, data FROM session_message LIMIT 1",
    "SELECT message_id, session_id, ordinal, type, data FROM session_part LIMIT 1",
  ],
  v1: [
    "SELECT id, directory, time_created, time_updated FROM session LIMIT 1",
    "SELECT id, session_id, time_created, data FROM message LIMIT 1",
    "SELECT id, message_id, session_id, time_created, data FROM part LIMIT 1",
  ],
};

/**
 * Text of one element of a JSON content array, for use over `json_each(...) AS c`.
 * A plain string element is text; an object counts when its `type` is "text"
 * and its `text` is a string; anything else is NULL. The `c.type` check runs
 * first because `json_extract` throws on a string element, and one odd row must
 * not fail the session.
 *
 * The `group_concat` around this builds the whole joined string inside SQLite
 * before `substr` caps what reaches JavaScript. That stays bounded by one row's
 * `data`, which SQLite already holds, so it is left uncapped on purpose.
 */
const CONTENT_ELEMENT_TEXT = `CASE c.type
                WHEN 'text' THEN c.value
                WHEN 'object' THEN CASE
                  WHEN json_extract(c.value, '$.type') = 'text'
                    AND json_type(c.value, '$.text') = 'text'
                  THEN json_extract(c.value, '$.text')
                END
              END`;

/** Query bounds shared by every native session adapter. */
export interface SessionQuery {
  readonly maxFiles: number;
  readonly signal: AbortSignal;
}

/** A native session source discovered by an adapter. */
export type SessionLocator = SessionFile;

/** Health state for one runtime's local native store. */
export interface AdapterHealth {
  readonly runtime: SessionAgent;
  readonly root: string;
  readonly status: "healthy" | "missing" | "degraded";
  readonly detail: string;
}

/**
 * Reads one runtime's native session store into the common transcript model.
 *
 * Adapters own runtime-specific discovery and decoding. The session store only
 * composes them, so adding a runtime does not spread path checks through the
 * search and inspection workflows.
 */
export interface SessionAdapter {
  readonly runtime: SessionAgent;
  readonly root: string;
  readonly discover: (query: SessionQuery) => AsyncIterable<SessionLocator>;
  readonly canRead: (path: string) => boolean;
  readonly read: (locator: SessionLocator, signal: AbortSignal) => Promise<Transcript>;
  readonly health: (signal: AbortSignal) => Promise<AdapterHealth>;
}

/** Throw the native abort reason before doing more filesystem work. */
function checkSignal(signal: AbortSignal): void {
  if (signal.aborted) throw signal.reason ?? new DOMException("Operation aborted", "AbortError");
}

function pathWithin(root: string, path: string): boolean {
  const normalizedRoot = root.endsWith("/") ? root : `${root}/`;
  return path === root || path.startsWith(normalizedRoot);
}

async function discoverFiles(
  root: string,
  runtime: SessionAgent,
  matches: (name: string) => boolean,
  query: SessionQuery,
): Promise<readonly SessionLocator[]> {
  const paths: string[] = [];
  const visit = async (directory: string): Promise<void> => {
    if (paths.length >= DISCOVERY_HARD_LIMIT) return;
    checkSignal(query.signal);

    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (paths.length >= DISCOVERY_HARD_LIMIT) break;
      checkSignal(query.signal);
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await visit(path);
      else if (entry.isFile() && matches(entry.name)) paths.push(path);
    }
  };

  await visit(root);
  const files: SessionLocator[] = [];
  for (let offset = 0; offset < paths.length; offset += 128) {
    checkSignal(query.signal);
    const batch = await Promise.all(
      paths.slice(offset, offset + 128).map(async (path) => {
        try {
          const metadata = await stat(path);
          return {
            agent: runtime,
            path,
            mtimeMs: metadata.mtimeMs,
            mtime: metadata.mtime.toISOString(),
          } satisfies SessionLocator;
        } catch {
          return undefined;
        }
      }),
    );
    files.push(...batch.filter((file): file is SessionLocator => file !== undefined));
  }

  return files
    .sort((left, right) => right.mtimeMs - left.mtimeMs)
    .slice(0, Math.max(0, query.maxFiles));
}

export const readJsonlTranscript = readBoundedJsonl;

const CursorMetaSchema = Schema.Struct({
  agentId: Schema.optional(Schema.String),
  cwd: Schema.optional(Schema.String),
  createdAt: Schema.optional(Schema.Number),
});
const CursorBlobSchema = Schema.Struct({
  rowid: Schema.Number,
  role: Schema.Union([Schema.Literal("user"), Schema.Literal("assistant"), Schema.Literal("tool")]),
  content: Schema.optional(Schema.Unknown),
  id: Schema.optional(Schema.String),
});
type CursorBlob = typeof CursorBlobSchema.Type;

const OpenCodeMessageDataSchema = Schema.Struct({
  role: Schema.Union([Schema.Literal("user"), Schema.Literal("assistant")]),
  summary: Schema.optional(Schema.Boolean),
  time: Schema.optional(
    Schema.Struct({
      completed: Schema.optional(Schema.Number),
    }),
  ),
});
const OpenCodePartDataSchema = Schema.Struct({
  type: Schema.String,
  text: Schema.optional(Schema.String),
  ignored: Schema.optional(Schema.Boolean),
  synthetic: Schema.optional(Schema.Boolean),
});

interface OpenCodeSessionRow {
  readonly id: string;
  readonly directory: string;
  readonly time_created: number;
  readonly time_updated: number;
}

interface OpenCodeMessageRow {
  readonly id: string;
  readonly data: string | null;
  readonly data_length: number;
  readonly time_created: number;
  readonly time_updated: number;
}

interface OpenCodePartRow {
  readonly id: string;
  readonly message_id: string;
  readonly data: string | null;
  readonly data_length: number;
}

interface OpenCodeV2SessionRow extends OpenCodeSessionRow {
  readonly title: string | null;
}

/** One v2 message with only the bounded fields the reader needs. */
interface OpenCodeV2MessageRow {
  readonly id: string;
  readonly type: string;
  readonly completed: number | null;
  readonly text: string | null;
  readonly text_length: number | null;
  readonly content_text: string | null;
  readonly content_text_length: number | null;
}

/** One v2 text or tool part with only the bounded fields the reader needs. */
interface OpenCodeV2PartRow {
  readonly message_id: string;
  readonly ordinal: number;
  readonly type: string;
  readonly text: string | null;
  readonly text_length: number | null;
  readonly ignored: number | null;
  readonly synthetic: number | null;
  readonly tool_name: string | null;
  readonly tool_input: string | null;
  readonly tool_input_length: number | null;
  readonly tool_output: string | null;
  readonly tool_output_length: number | null;
}

const CURSOR_BLOB_EXPORTER = String.raw`
import json
import sqlite3
import sys

database = sqlite3.connect("file:" + sys.argv[1] + "?mode=ro", uri=True)
for rowid, data in database.execute("select rowid, data from blobs order by rowid"):
    try:
        value = json.loads(bytes(data))
    except Exception:
        continue
    if not isinstance(value, dict) or value.get("role") not in {"user", "assistant", "tool"}:
        continue
    print(json.dumps({
        "rowid": rowid,
        "role": value.get("role"),
        "content": value.get("content"),
        "id": value.get("id"),
    }, ensure_ascii=False))
`;

function decodeJson<T>(schema: Schema.ConstraintDecoder<T>, value: string): T | undefined {
  try {
    const decoded = Schema.decodeUnknownResult(schema)(JSON.parse(value));
    return Result.isSuccess(decoded) ? decoded.success : undefined;
  } catch {
    return undefined;
  }
}

async function pathIsFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

async function readCursorBlobs(
  storePath: string,
  signal: AbortSignal,
): Promise<readonly CursorBlob[]> {
  return new Promise((resolve, reject) => {
    execFile(
      "python3",
      ["-c", CURSOR_BLOB_EXPORTER, storePath],
      { encoding: "utf8", maxBuffer: 128 * 1024 * 1024, signal },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(`Cursor store read failed: ${String(stderr || error.message)}`));
          return;
        }
        const entries = String(stdout)
          .split("\n")
          .filter(Boolean)
          .flatMap((line) => {
            const decoded = decodeJson(CursorBlobSchema, line);
            return decoded ? [decoded] : [];
          })
          .sort((left, right) => left.rowid - right.rowid);
        resolve(entries);
      },
    );
  });
}

async function readCursorTranscript(
  locator: SessionLocator,
  signal: AbortSignal,
): Promise<Transcript> {
  const metadata = decodeJson(CursorMetaSchema, await readFile(locator.path, "utf8")) ?? {};
  const storePath = join(dirname(locator.path), "store.db");
  const rawEntries = (await pathIsFile(storePath)) ? await readCursorBlobs(storePath, signal) : [];
  const entries: TranscriptEntry[] = [];
  let redacted = false;
  const timestamp =
    metadata.createdAt !== undefined ? new Date(metadata.createdAt).toISOString() : undefined;

  for (const [index, raw] of rawEntries.entries()) {
    const parsed = parseTranscriptLine(
      JSON.stringify({ ...raw, type: raw.role, timestamp }),
      index + 1,
    );
    if (parsed.redacted) redacted = true;
    if (parsed.entry) entries.push(parsed.entry);
  }

  return {
    sessionId: metadata.agentId ?? sessionMetaFromPath(locator.path).sessionId,
    startedAt: timestamp,
    cwdKey: metadata.cwd,
    path: locator.path,
    entries,
    redacted,
  };
}

function openCodeLocator(databasePath: string, sessionId: string): string {
  return `${databasePath}#session=${encodeURIComponent(sessionId)}`;
}

function openCodeSessionId(databasePath: string, locator: string): string | undefined {
  const prefix = `${databasePath}#session=`;
  if (!locator.startsWith(prefix)) return undefined;
  try {
    const value = decodeURIComponent(locator.slice(prefix.length));
    return value.length > 0 ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Pick the OpenCode table layout from the tables actually present. */
function detectOpenCodeSchema(database: DatabaseSync): OpenCodeSchemaVersion {
  const rows = database
    .prepare("SELECT name FROM sqlite_schema WHERE type = 'table'")
    .all() as unknown as readonly { readonly name: unknown }[];
  const tables = new Set(rows.map((row) => String(row.name)));
  const schema = OPENCODE_SCHEMAS.find((candidate) =>
    candidate.tables.every((table) => tables.has(table)),
  );
  if (!schema) {
    throw new Error(
      `${OPENCODE_UNSUPPORTED_SCHEMA}: found neither session/message/part nor session_v2/session_message/session_part tables`,
    );
  }
  return schema.version;
}

/**
 * Turn a raw SQLite failure into a short, runtime-scoped reason.
 *
 * Callers see why the OpenCode store is unusable without a raw driver message
 * standing in for a diagnosis.
 */
function openCodeFailure(cause: unknown): Error {
  const message = cause instanceof Error ? cause.message : String(cause);
  if (message.startsWith(OPENCODE_UNSUPPORTED_SCHEMA) || message.startsWith("OpenCode ")) {
    return cause instanceof Error ? cause : new Error(message);
  }
  const missing = /no such (table|column): ([\w.]+)/iu.exec(message);
  const reason = missing
    ? `${OPENCODE_UNSUPPORTED_SCHEMA}: ${missing[1].toLowerCase()} ${missing[2]} is missing`
    : /no such (table|column)/iu.test(message)
      ? `${OPENCODE_UNSUPPORTED_SCHEMA}: an expected table or column is missing`
      : /malformed JSON|JSON (path|cannot)/iu.test(message)
        ? "OpenCode session has a malformed JSON row"
      : /database is locked|SQLITE_BUSY/iu.test(message)
        ? "OpenCode store is locked"
        : /file is not a database|database disk image is malformed|SQLITE_CORRUPT|SQLITE_NOTADB/iu.test(message)
          ? "OpenCode store is corrupt or not SQLite"
          : `OpenCode store could not be read (${compactText(message, 160) ?? "unknown error"})`;
  return new Error(reason, { cause });
}

function withOpenCodeDatabase<A>(
  databasePath: string,
  signal: AbortSignal,
  run: (database: DatabaseSync, schema: OpenCodeSchemaVersion) => A,
): A {
  try {
    return withOpenCodeSnapshot(databasePath, (database) =>
      run(database, detectOpenCodeSchema(database)),
    );
  } catch (cause) {
    if (signal.aborted) throw cause;
    throw openCodeFailure(cause);
  }
}

function withOpenCodeSnapshot<A>(databasePath: string, run: (database: DatabaseSync) => A): A {
  const databaseOptions: NonNullable<ConstructorParameters<typeof DatabaseSync>[1]> & {
    readonly timeout: number;
  } = {
    allowExtension: false,
    enableForeignKeyConstraints: true,
    open: true,
    readOnly: true,
    timeout: 2_500,
  };
  const database = new DatabaseSync(databasePath, databaseOptions);
  let transactionOpen = false;
  try {
    database.exec("PRAGMA query_only = ON; PRAGMA busy_timeout = 2500");
    const queryOnly = database.prepare("PRAGMA query_only").get() as
      | { readonly query_only?: unknown }
      | undefined;
    const journalMode = database.prepare("PRAGMA journal_mode").get() as
      | { readonly journal_mode?: unknown }
      | undefined;
    if (queryOnly?.query_only !== 1 || String(journalMode?.journal_mode).toLowerCase() !== "wal") {
      throw new Error("OpenCode SQLite is not configured for a read-only WAL snapshot");
    }
    database.exec("BEGIN DEFERRED TRANSACTION");
    transactionOpen = true;
    database.prepare("SELECT count(*) FROM sqlite_schema").get();
    const result = run(database);
    database.exec("COMMIT");
    transactionOpen = false;
    return result;
  } catch (error) {
    if (transactionOpen) {
      try {
        database.exec("ROLLBACK");
      } catch {
        // Preserve the first bounded source failure.
      }
    }
    throw error;
  } finally {
    database.close();
  }
}

const V1_SESSION_COLUMNS = "id, directory, time_created, time_updated";

function validSessionRow(row: OpenCodeSessionRow): boolean {
  return (
    typeof row.id === "string" &&
    typeof row.directory === "string" &&
    Number.isSafeInteger(row.time_created) &&
    Number.isSafeInteger(row.time_updated)
  );
}

function listOpenCodeSessions(
  database: DatabaseSync,
  schema: OpenCodeSchemaVersion,
  limit: number,
): readonly OpenCodeSessionRow[] {
  const table = schema === "v2" ? "session_v2" : "session";
  return database
    .prepare(
      `SELECT ${V1_SESSION_COLUMNS}
       FROM ${table}
       ORDER BY time_updated DESC, id DESC
       LIMIT ?`,
    )
    .all(Math.max(0, limit)) as unknown as readonly OpenCodeSessionRow[];
}

/** Read one session from the original session/message/part layout. */
function readOpenCodeV1(
  database: DatabaseSync,
  sessionId: string,
  path: string,
  signal: AbortSignal,
): Transcript {
  const session = database
    .prepare(
      `SELECT ${V1_SESSION_COLUMNS}
       FROM session
       WHERE id = ?`,
    )
    .get(sessionId) as unknown as OpenCodeSessionRow | undefined;
  if (!session) throw new Error("OpenCode session not found");
  checkSignal(signal);
  const messages = database
    .prepare(
      `SELECT id,
              CASE
                WHEN length(CAST(data AS BLOB)) <= ? THEN data
                ELSE NULL
              END AS data,
              length(CAST(data AS BLOB)) AS data_length,
              time_created,
              time_updated
       FROM message
       WHERE session_id = ?
       ORDER BY time_created, id
       LIMIT ?`,
    )
    .all(
      OPENCODE_MAX_DATA_BYTES + 1,
      sessionId,
      OPENCODE_MAX_MESSAGES_PER_SESSION + 1,
    ) as unknown as readonly OpenCodeMessageRow[];
  checkSignal(signal);
  const parts = database
    .prepare(
      `SELECT id,
              message_id,
              CASE
                WHEN length(CAST(data AS BLOB)) <= ? THEN data
                ELSE NULL
              END AS data,
              length(CAST(data AS BLOB)) AS data_length
       FROM part
       WHERE session_id = ?
       ORDER BY time_created, id
       LIMIT ?`,
    )
    .all(
      OPENCODE_MAX_DATA_BYTES + 1,
      sessionId,
      OPENCODE_MAX_PARTS_PER_SESSION + 1,
    ) as unknown as readonly OpenCodePartRow[];
  if (
    messages.length > OPENCODE_MAX_MESSAGES_PER_SESSION ||
    parts.length > OPENCODE_MAX_PARTS_PER_SESSION ||
    messages.some(
      (message) =>
        !Number.isSafeInteger(message.data_length) ||
        message.data_length < 0 ||
        message.data === null ||
        message.data_length > OPENCODE_MAX_DATA_BYTES,
    ) ||
    parts.some(
      (part) =>
        !Number.isSafeInteger(part.data_length) ||
        part.data_length < 0 ||
        part.data === null ||
        part.data_length > OPENCODE_MAX_DATA_BYTES,
    )
  ) {
    throw new Error("OpenCode session exceeds bounded reader limits");
  }
  const partsByMessage = new Map<string, OpenCodePartRow[]>();
  for (const [index, part] of parts.entries()) {
    if (index % 128 === 0) checkSignal(signal);
    const current = partsByMessage.get(part.message_id) ?? [];
    current.push(part);
    partsByMessage.set(part.message_id, current);
  }
  const entries: TranscriptEntry[] = [];
  let redacted = false;
  for (const [index, message] of messages.entries()) {
    if (index % 128 === 0) checkSignal(signal);
    if (message.data === null) throw new Error("OpenCode message exceeds bounded reader limits");
    const data = decodeJson(OpenCodeMessageDataSchema, message.data);
    if (!data || (data.role === "assistant" && data.summary === true)) continue;
    if (
      data.role === "assistant" &&
      (!Number.isSafeInteger(data.time?.completed) || Number(data.time?.completed) < 0)
    ) {
      continue;
    }
    const visible = (partsByMessage.get(message.id) ?? []).flatMap((part) => {
      if (part.data === null) throw new Error("OpenCode part exceeds bounded reader limits");
      const decoded = decodeJson(OpenCodePartDataSchema, part.data);
      if (
        !decoded ||
        decoded.type !== "text" ||
        decoded.ignored === true ||
        decoded.synthetic === true ||
        !decoded.text?.trim()
      ) {
        return [];
      }
      return [decoded.text];
    });
    if (visible.length === 0) continue;
    const protectedText = redactSecrets(visible.join("\n"));
    redacted ||= protectedText.redacted;
    entries.push({
      line: entries.length + 1,
      raw: { messageId: message.id },
      text: protectedText.text,
      role: data.role,
      kind: "message",
    });
  }
  return {
    sessionId: session.id,
    startedAt: new Date(session.time_created).toISOString(),
    cwdKey: session.directory,
    path,
    entries,
    redacted,
  };
}

function exceeds(length: number | null, limit: number): boolean {
  return typeof length === "number" && length > limit;
}

/**
 * Read one session from the session_v2/session_message/session_part layout.
 *
 * SQLite extracts only the fields the transcript needs, each capped, so large
 * tool output and encrypted reasoning blobs never cross into JavaScript. A
 * session past the row caps comes back truncated rather than refused.
 */
function readOpenCodeV2(
  database: DatabaseSync,
  sessionId: string,
  path: string,
  signal: AbortSignal,
): Transcript {
  const session = database
    .prepare(
      `SELECT id, title, directory, time_created, time_updated
       FROM session_v2
       WHERE id = ?`,
    )
    .get(sessionId) as unknown as OpenCodeV2SessionRow | undefined;
  if (!session) throw new Error("OpenCode session not found");
  checkSignal(signal);
  const messages = database
    .prepare(
      `WITH m AS (
         SELECT id, type, seq, CASE WHEN json_valid(data) THEN data END AS doc
         FROM session_message
         WHERE session_id = ?
         ORDER BY seq, id
         LIMIT ?
       )
       SELECT id,
              type,
              json_extract(doc, '$.time.completed') AS completed,
              substr(json_extract(doc, '$.text'), 1, ?) AS text,
              length(json_extract(doc, '$.text')) AS text_length,
              (SELECT substr(group_concat(${CONTENT_ELEMENT_TEXT}, char(10)), 1, ?)
                 FROM json_each(doc, '$.content') AS c
                 WHERE json_type(doc, '$.content') = 'array') AS content_text,
              (SELECT length(group_concat(${CONTENT_ELEMENT_TEXT}, char(10)))
                 FROM json_each(doc, '$.content') AS c
                 WHERE json_type(doc, '$.content') = 'array') AS content_text_length
       FROM m
       ORDER BY seq, id`,
    )
    .all(
      sessionId,
      OPENCODE_MAX_MESSAGES_PER_SESSION + 1,
      OPENCODE_V2_MAX_TEXT_CHARS,
      OPENCODE_V2_MAX_TEXT_CHARS,
    ) as unknown as readonly OpenCodeV2MessageRow[];
  checkSignal(signal);
  const parts = database
    .prepare(
      `WITH p AS (
         SELECT part.message_id,
                part.ordinal,
                part.type,
                message.seq,
                CASE WHEN json_valid(part.data) THEN part.data END AS doc
         FROM session_part AS part
         JOIN session_message AS message ON message.id = part.message_id
         WHERE part.session_id = ? AND part.type IN ('text', 'tool')
         ORDER BY message.seq, part.ordinal
         LIMIT ?
       )
       SELECT message_id,
              ordinal,
              type,
              substr(json_extract(doc, '$.text'), 1, ?) AS text,
              length(json_extract(doc, '$.text')) AS text_length,
              json_extract(doc, '$.ignored') AS ignored,
              json_extract(doc, '$.synthetic') AS synthetic,
              substr(json_extract(doc, '$.name'), 1, 200) AS tool_name,
              substr(json_extract(doc, '$.state.input'), 1, ?) AS tool_input,
              length(json_extract(doc, '$.state.input')) AS tool_input_length,
              (SELECT substr(group_concat(${CONTENT_ELEMENT_TEXT}, char(10)), 1, ?)
                 FROM json_each(doc, '$.state.content') AS c
                 WHERE json_type(doc, '$.state.content') = 'array') AS tool_output,
              (SELECT length(group_concat(${CONTENT_ELEMENT_TEXT}, char(10)))
                 FROM json_each(doc, '$.state.content') AS c
                 WHERE json_type(doc, '$.state.content') = 'array') AS tool_output_length
       FROM p
       ORDER BY seq, ordinal`,
    )
    .all(
      sessionId,
      OPENCODE_MAX_PARTS_PER_SESSION + 1,
      OPENCODE_V2_MAX_TEXT_CHARS,
      OPENCODE_V2_MAX_TOOL_INPUT_CHARS,
      OPENCODE_V2_MAX_TOOL_OUTPUT_CHARS,
    ) as unknown as readonly OpenCodeV2PartRow[];
  checkSignal(signal);

  const truncatedRows =
    messages.length > OPENCODE_MAX_MESSAGES_PER_SESSION ||
    parts.length > OPENCODE_MAX_PARTS_PER_SESSION;
  const partsByMessage = new Map<string, OpenCodeV2PartRow[]>();
  for (const [index, part] of parts.slice(0, OPENCODE_MAX_PARTS_PER_SESSION).entries()) {
    if (index % 128 === 0) checkSignal(signal);
    const current = partsByMessage.get(part.message_id) ?? [];
    current.push(part);
    partsByMessage.set(part.message_id, current);
  }

  const entries: TranscriptEntry[] = [];
  let redacted = false;
  const push = (
    text: string,
    fields: { readonly role: string; readonly kind: string; readonly truncated: boolean; readonly raw: unknown },
  ) => {
    const protectedText = redactSecrets(text);
    redacted ||= protectedText.redacted;
    entries.push({
      line: entries.length + 1,
      raw: fields.raw,
      text: protectedText.text,
      role: fields.role,
      kind: fields.kind,
      ...(fields.truncated ? { truncated: true } : {}),
    });
  };

  for (const [index, message] of messages.slice(0, OPENCODE_MAX_MESSAGES_PER_SESSION).entries()) {
    if (index % 128 === 0) checkSignal(signal);
    if (message.type === "user") {
      if (message.text?.trim()) {
        push(message.text, {
          role: "user",
          kind: "message",
          truncated: exceeds(message.text_length, OPENCODE_V2_MAX_TEXT_CHARS),
          raw: { messageId: message.id },
        });
      }
      continue;
    }
    // Idle markers and synthetic notes are runtime bookkeeping, not conversation.
    if (message.type !== "assistant") continue;
    if (!Number.isSafeInteger(message.completed) || Number(message.completed) < 0) continue;
    if (message.content_text?.trim()) {
      push(message.content_text, {
        role: "assistant",
        kind: "message",
        truncated: exceeds(message.content_text_length, OPENCODE_V2_MAX_TEXT_CHARS),
        raw: { messageId: message.id },
      });
    }
    const ordered = [...(partsByMessage.get(message.id) ?? [])].sort(
      (left, right) => left.ordinal - right.ordinal,
    );
    for (const part of ordered) {
      const raw = { messageId: message.id, ordinal: part.ordinal };
      if (part.type === "text") {
        if (part.ignored === 1 || part.synthetic === 1 || !part.text?.trim()) continue;
        push(part.text, {
          role: "assistant",
          kind: "message",
          truncated: exceeds(part.text_length, OPENCODE_V2_MAX_TEXT_CHARS),
          raw,
        });
      } else if (part.type === "tool") {
        const name = part.tool_name?.trim() || "tool";
        const lines = [`${name} ${part.tool_input ?? ""}`.trimEnd()];
        if (part.tool_output?.trim()) lines.push(part.tool_output);
        push(lines.join("\n"), {
          role: "tool",
          kind: "tool",
          truncated:
            exceeds(part.tool_input_length, OPENCODE_V2_MAX_TOOL_INPUT_CHARS) ||
            exceeds(part.tool_output_length, OPENCODE_V2_MAX_TOOL_OUTPUT_CHARS),
          raw,
        });
      }
    }
  }

  return {
    sessionId: session.id,
    ...(typeof session.title === "string" && session.title.trim()
      ? { title: redactSecrets(session.title).text }
      : {}),
    startedAt: new Date(session.time_created).toISOString(),
    cwdKey: session.directory,
    path,
    entries,
    redacted,
    ...(truncatedRows
      ? {
          truncated: true,
          truncationReason: `OpenCode session exceeds ${OPENCODE_MAX_MESSAGES_PER_SESSION} messages or ${OPENCODE_MAX_PARTS_PER_SESSION} parts; showing the first rows`,
        }
      : {}),
  };
}

function openCodeAdapter(databasePath: string): SessionAdapter {
  const runtime = "opencode" as const;
  return {
    runtime,
    root: databasePath,
    discover: async function* (query) {
      checkSignal(query.signal);
      if (!(await pathIsFile(databasePath))) return;
      const rows = withOpenCodeDatabase(databasePath, query.signal, (database, schema) =>
        listOpenCodeSessions(database, schema, query.maxFiles),
      );
      for (const row of rows) {
        checkSignal(query.signal);
        if (!validSessionRow(row)) continue;
        yield {
          agent: runtime,
          path: openCodeLocator(databasePath, row.id),
          mtimeMs: row.time_updated,
          mtime: new Date(row.time_updated).toISOString(),
        };
      }
    },
    canRead: (path) => openCodeSessionId(databasePath, path) !== undefined,
    read: async (locator, signal) => {
      checkSignal(signal);
      const sessionId = openCodeSessionId(databasePath, locator.path);
      if (!sessionId) throw new Error("Invalid OpenCode session locator");
      if (!(await pathIsFile(databasePath))) throw new Error("OpenCode store is not present");
      const transcript = withOpenCodeDatabase(databasePath, signal, (database, schema) =>
        schema === "v2"
          ? readOpenCodeV2(database, sessionId, locator.path, signal)
          : readOpenCodeV1(database, sessionId, locator.path, signal),
      );
      checkSignal(signal);
      return transcript;
    },
    health: async (signal) => {
      checkSignal(signal);
      if (!(await pathIsFile(databasePath))) {
        return {
          runtime,
          root: databasePath,
          status: "missing",
          detail: "SQLite store is not present",
        };
      }
      try {
        const schema = withOpenCodeDatabase(databasePath, signal, (database, version) => {
          for (const probe of OPENCODE_SCHEMA_PROBES[version]) database.prepare(probe).get();
          listOpenCodeSessions(database, version, 1);
          return version;
        });
        return {
          runtime,
          root: databasePath,
          status: "healthy",
          detail: `read-only SQLite store is readable (OpenCode schema ${schema})`,
        };
      } catch (cause) {
        if (signal.aborted) throw cause;
        return {
          runtime,
          root: databasePath,
          status: "degraded",
          detail: cause instanceof Error ? cause.message : String(cause),
        };
      }
    },
  };
}

function jsonlAdapter(
  runtime: Exclude<SessionAgent, "cursor" | "opencode">,
  root: string,
  matches: (name: string) => boolean,
): SessionAdapter {
  return {
    runtime,
    root,
    discover: async function* (query) {
      const files = await discoverFiles(root, runtime, matches, query);
      for (const file of files) yield file;
    },
    canRead: (path) => pathWithin(root, path),
    read: (locator, signal) => readJsonlTranscript(locator.path, signal),
    health: async (signal) => {
      checkSignal(signal);
      try {
        const metadata = await stat(root);
        return metadata.isDirectory()
          ? { runtime, root, status: "healthy", detail: "native root is readable" }
          : { runtime, root, status: "degraded", detail: "native root is not a directory" };
      } catch {
        return { runtime, root, status: "missing", detail: "native root is not present" };
      }
    },
  };
}

function cursorAdapter(root: string): SessionAdapter {
  const runtime = "cursor" as const;
  return {
    runtime,
    root,
    discover: async function* (query) {
      const files = await discoverFiles(root, runtime, (name) => name === "meta.json", query);
      for (const file of files) yield file;
    },
    canRead: (path) => pathWithin(root, path) && path.endsWith("/meta.json"),
    read: readCursorTranscript,
    health: async (signal) => {
      checkSignal(signal);
      try {
        const metadata = await stat(root);
        return metadata.isDirectory()
          ? { runtime, root, status: "healthy", detail: "ACP session root is readable" }
          : { runtime, root, status: "degraded", detail: "ACP session root is not a directory" };
      } catch {
        return { runtime, root, status: "missing", detail: "ACP session root is not present" };
      }
    },
  };
}

/** Build the runtime adapter registry from the current user's native roots. */
export function createSessionAdapters(
  options: {
    readonly home?: string;
    readonly grokHome?: string;
    readonly openCodeDatabase?: string;
  } = {},
): readonly SessionAdapter[] {
  const home = options.home ?? homedir();
  const grokHome = options.grokHome ?? process.env.GROK_HOME?.trim() ?? join(home, ".grok");
  const openCodeDatabase =
    options.openCodeDatabase ?? join(home, ".local/share/opencode/opencode.db");
  return [
    jsonlAdapter("pi", join(home, ".pi/agent/sessions"), (name) => name.endsWith(".jsonl")),
    jsonlAdapter("claude", join(home, ".claude/projects"), (name) => name.endsWith(".jsonl")),
    jsonlAdapter("codex", join(home, ".codex/sessions"), (name) => name.endsWith(".jsonl")),
    cursorAdapter(join(home, ".cursor/acp-sessions")),
    jsonlAdapter("grok", join(grokHome, "sessions"), (name) => name === "chat_history.jsonl"),
    openCodeAdapter(openCodeDatabase),
  ];
}

/** Read a bounded tail without exposing raw capture secrets. */
export async function readRedactedTail(
  path: string,
  signal: AbortSignal,
  maxBytes: number,
): Promise<string> {
  checkSignal(signal);
  const metadata = await stat(path);
  const length = Math.min(metadata.size, maxBytes);
  if (length <= 0) return "";
  const handle = await open(path, "r");
  try {
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, Math.max(0, metadata.size - length));
    checkSignal(signal);
    return buffer
      .toString("utf8")
      .split("\n")
      .filter(Boolean)
      .slice(-3)
      .map((line) => {
        try {
          return compactText(redactSecrets(JSON.stringify(JSON.parse(line))).text, 500) ?? "";
        } catch {
          return compactText(redactSecrets(line).text, 500) ?? "";
        }
      })
      .join("\n  ");
  } finally {
    await handle.close();
  }
}
