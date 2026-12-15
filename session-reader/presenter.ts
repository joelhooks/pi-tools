import { Schema } from "effect";
import type { Evidence, Extraction, InspectResult, LocalSessionHit, SkippedRuntime } from "./domain.ts";
import { compactText } from "./domain.ts";
import type { ComposedRecallResultBoundary } from "./flowing-recall.ts";
import type { JoelclawResult } from "./joelclaw-index.ts";
import type { CaptureFileStatus, CaptureHealth } from "./capture-paths.ts";
import type { AdapterHealth } from "./adapters.ts";
import { TRUNCATION_NOTICE } from "./jsonl.ts";

export const MAX_TOOL_TEXT_CHARS = 24_000;
const ENTRY_PREVIEW_CHARS = 360;

export const ToolPayloadSchema = Schema.Struct({
  text: Schema.String,
  details: Schema.Record(Schema.String, Schema.Unknown),
  isError: Schema.optional(Schema.Boolean),
});
export interface ToolPayload extends Schema.Schema.Type<typeof ToolPayloadSchema> {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function capText(value: string, maxChars = MAX_TOOL_TEXT_CHARS): string {
  if (maxChars <= 0) return "";
  if (value.length <= maxChars) return value;
  const notice = "\n\n[Output capped. Use a narrower query or smaller context values.]";
  if (notice.length >= maxChars) return notice.slice(0, maxChars);
  const sliceEnd = maxChars - notice.length;
  const lineBreak = value.lastIndexOf("\n", sliceEnd);
  return `${value.slice(0, lineBreak > 0 ? lineBreak : sliceEnd)}${notice}`;
}

function evidenceLine(item: Evidence): string {
  return `- L${item.line}${item.role ? ` ${item.role}` : ""}${item.kind ? `/${item.kind}` : ""}${item.truncated ? " [truncated prefix]" : ""}: ${item.text}`;
}

export function renderExtraction(extraction: Extraction): string {
  const section = (title: string, items: readonly Evidence[]) =>
    [`## ${title}`, ...(items.length > 0 ? items.map(evidenceLine) : ["- none found"]), ""].join(
      "\n",
    );

  return capText(
    [
      "# Session extraction",
      `- session: ${extraction.sessionId ?? "unknown"}`,
      `- path: ${extraction.path}`,
      `- started: ${extraction.startedAt ?? "unknown"}`,
      `- cwd: ${extraction.cwdKey ?? "unknown"}`,
      `- query: ${compactText(extraction.query, ENTRY_PREVIEW_CHARS) ?? ""}`,
      `- lines: ${extraction.lineCount}`,
      `- redacted: ${extraction.redacted}`,
      ...(extraction.truncated ? [`- ${extraction.truncationReason ?? TRUNCATION_NOTICE}`] : []),
      "",
      section("User prompts", extraction.userPrompts),
      section("Decisions", extraction.decisions),
      section("Commands run", extraction.commandsRun),
      `## Files touched\n${extraction.filesTouched.length > 0 ? extraction.filesTouched.map((file) => `- ${file}`).join("\n") : "- none found"}\n`,
      section("Outputs / receipts", extraction.outputsReceipts),
      section("Verification", extraction.verification),
      section("Blockers", extraction.blockers),
      section("Next actions", extraction.nextActions),
      section("Evidence", extraction.evidence),
    ].join("\n"),
  );
}

export function renderInspect(result: InspectResult, maxChars = MAX_TOOL_TEXT_CHARS): string {
  const matches = result.matches;
  const matchLines = new Set(matches.map((match) => match.matchLine));
  const contextByLine = new Map<number, Evidence>();
  for (const match of matches) {
    for (const entry of match.entries) {
      if (!matchLines.has(entry.line) && !contextByLine.has(entry.line))
        contextByLine.set(entry.line, entry);
    }
  }

  const lines = [
    "# Session inspect",
    "Local Effect engine output. Overlapping windows are deduplicated.",
    `- session: ${result.sessionId ?? "unknown"}`,
    `- path: ${result.path}`,
    `- regex: ${compactText(result.around, ENTRY_PREVIEW_CHARS) ?? ""}`,
    `- matches: ${matches.length}`,
    `- redacted: ${result.redacted}`,
    ...(result.truncated ? [`- ${result.truncationReason ?? TRUNCATION_NOTICE}`] : []),
    "",
    "## Direct matches",
  ];

  if (matches.length === 0) lines.push("- none found");
  for (const match of matches) {
    const direct = match.entries.find((entry) => entry.line === match.matchLine);
    lines.push(
      `- L${match.matchLine}${direct?.kind ? ` ${direct.kind}` : ""}${direct?.truncated ? " [truncated prefix]" : ""} · window L${match.startLine}-L${match.endLine}: ${compactText(direct?.text, ENTRY_PREVIEW_CHARS) ?? "match text unavailable"}`,
    );
  }

  lines.push("", "## Deduplicated context");
  const context = [...contextByLine.values()].sort((left, right) => left.line - right.line);
  if (context.length === 0) lines.push("- none");
  for (const entry of context) {
    lines.push(
      `- L${entry.line}${entry.kind ? ` ${entry.kind}` : ""}${entry.truncated ? " [truncated prefix]" : ""}: ${compactText(entry.text, ENTRY_PREVIEW_CHARS) ?? ""}`,
    );
  }
  return capText(lines.join("\n"), maxChars);
}

export function inspectDetails(result: InspectResult): Record<string, unknown> {
  return {
    sessionId: result.sessionId,
    startedAt: result.startedAt,
    cwdKey: result.cwdKey,
    path: result.path,
    around: compactText(result.around, ENTRY_PREVIEW_CHARS),
    redacted: result.redacted,
    truncated: result.truncated ?? false,
    truncationReason: result.truncationReason,
    matches: result.matches.map((match) => ({
      matchLine: match.matchLine,
      startLine: match.startLine,
      endLine: match.endLine,
      entryCount: match.entries.length,
    })),
  };
}

/** A bounded continuation page for safe transcript expansion. */
export interface ExpansionPage {
  readonly sessionId?: string;
  readonly startedAt?: string;
  readonly cwdKey?: string;
  readonly path: string;
  readonly direction: "forward" | "backward";
  readonly offset: number;
  readonly totalEntries: number;
  readonly truncated?: boolean;
  readonly truncationReason?: string;
  readonly entries: readonly Evidence[];
  readonly nextCursor?: string;
}

/** Render one page without ever emitting the complete transcript. */
export function renderExpansion(page: ExpansionPage): string {
  return capText(
    [
      "# Session expansion",
      "Bounded continuation page. Existing context is preserved by the opaque cursor.",
      `- session: ${page.sessionId ?? "unknown"}`,
      `- path: ${page.path}`,
      `- direction: ${page.direction}`,
      `- entries: ${page.entries.length} of ${page.totalEntries}`,
      `- offset: ${page.offset}`,
      ...(page.truncated ? [`- ${page.truncationReason ?? TRUNCATION_NOTICE}`] : []),
      "",
      ...(page.entries.length > 0
        ? page.entries.map(evidenceLine)
        : ["- no more transcript entries"]),
      "",
      page.nextCursor ? "Next page available via next_cursor in details." : "End of transcript.",
    ].join("\n"),
  );
}

export function expansionDetails(page: ExpansionPage): Record<string, unknown> {
  return {
    sessionId: page.sessionId,
    startedAt: page.startedAt,
    cwdKey: page.cwdKey,
    path: page.path,
    direction: page.direction,
    offset: page.offset,
    returnedEntries: page.entries.length,
    totalEntries: page.totalEntries,
    truncated: page.truncated ?? false,
    truncationReason: page.truncationReason,
    hasMore: Boolean(page.nextCursor),
    nextCursor: page.nextCursor,
  };
}

/** Health and coverage caveats an agent needs before trusting an empty or partial lane. */
function laneNotes(health: unknown, diagnostics: unknown): string | undefined {
  const notes: string[] = [];
  if (isRecord(health) && typeof health._tag === "string" && health._tag !== "Healthy") {
    notes.push(`health: ${health._tag}`);
  }
  if (isRecord(diagnostics)) {
    if (diagnostics.discovery_truncated === true) {
      notes.push(
        `searched the ${String(diagnostics.searched_workstreams ?? "?")} most recently active workstreams; older ones were not searched`,
      );
    }
    if (typeof diagnostics.omitted_conflicted_count === "number" && diagnostics.omitted_conflicted_count > 0) {
      notes.push(
        `${diagnostics.omitted_conflicted_count} matches omitted for ambiguous supersession`,
      );
    }
  }
  return notes.length > 0 ? notes.join("; ") : undefined;
}

export function renderFlowingRecall(result: ComposedRecallResultBoundary): string {
  const lanes = [
    result.lanes.flowingReflections,
    result.lanes.flowingObservations,
    result.lanes.curatedPages,
  ] as const;
  const lines = [
    "# Flowing recall",
    "Canonical lane order is preserved. Scores are never compared across lanes.",
  ];
  for (const lane of lanes) {
    lines.push("", `## ${lane.lane}`);
    if (lane._tag === "RecallLaneUnavailableV1") {
      const message = compactText(lane.message, ENTRY_PREVIEW_CHARS);
      lines.push(`- unavailable: ${lane.code}${message ? ` — ${message}` : ""}`);
      continue;
    }
    const notes = laneNotes(lane.health, lane.diagnostics);
    if (notes) lines.push(`- ${notes}`);
    if (lane.items.length === 0) {
      lines.push("- no matching items");
      continue;
    }
    for (const [index, item] of lane.items.entries()) {
      const record = isRecord(item) ? item : {};
      const title = compactText(record.title, ENTRY_PREVIEW_CHARS) ?? `item ${index + 1}`;
      const summary = compactText(record.summary, ENTRY_PREVIEW_CHARS);
      const evidenceCount = Array.isArray(record.evidenceIds) ? record.evidenceIds.length : 0;
      lines.push(
        `- ${index + 1}. ${title}${summary ? ` — ${summary}` : ""} (evidence: ${evidenceCount})`,
      );
    }
  }
  return capText(lines.join("\n"));
}

/** One note line per runtime a search or chunks call skipped. */
export function renderSkipped(skipped: readonly SkippedRuntime[]): readonly string[] {
  return skipped.map((entry) => {
    if (entry.unreadable === undefined) return `- Skipped ${entry.runtime}: ${entry.reason}`;
    const sessions = entry.unreadable === 1 ? "session" : "sessions";
    const scope = entry.scanned === undefined
      ? `${entry.unreadable} matched ${sessions} unreadable for chunks`
      : `${entry.unreadable} of ${entry.scanned} scanned sessions unreadable`;
    return `- Skipped ${entry.runtime}: ${scope} (${entry.reason})`;
  });
}

export function renderLocalHits(hits: readonly LocalSessionHit[]): string {
  if (hits.length === 0) return "No local transcript matches found.";
  return hits
    .map((hit, index) =>
      [
        `## ${index + 1}. ${hit.agent} ${hit.sessionId ?? "unknown"}`,
        ...(hit.title ? [`Title: ${hit.title}`] : []),
        `Path: ${hit.path}`,
        `Modified: ${hit.mtime}`,
        `Score: ${hit.score}`,
        ...hit.snippets.map((snippet) => `- ${snippet}`),
      ].join("\n"),
    )
    .join("\n\n");
}

export function renderCaptureState(files: readonly CaptureFileStatus[]): string {
  const canonical = files.filter((file) => file.namespace === "canonical");
  const legacy = files.filter((file) => file.namespace === "legacy");
  const render = (file: CaptureFileStatus): string => {
    if (!file.present) return `- ${file.label}: missing (${file.path})`;
    const pending = file.pendingCount === undefined ? "" : `, pending=${file.pendingCount}`;
    return `- ${file.label}: present${pending}, modified ${file.modified ?? "unknown"} (${file.path})${file.tail ? `\n  ${file.tail}` : ""}`;
  };
  return [
    "## Canonical namespace",
    ...canonical.map(render),
    "",
    "## Legacy / ambiguous files",
    ...legacy.map(render),
  ].join("\n");
}

/**
 * Render the capture health verdict. Missing namespaces are never "ok".
 *
 * @param health - Aggregated runtime and Central classification
 */
export function renderCaptureHealth(health: CaptureHealth): string {
  const runtimeLines = health.runtimes.map((runtime) => {
    const pending = runtime.pendingCount > 0 ? `, pending=${runtime.pendingCount}` : "";
    const legacy = runtime.legacyPresent ? ", legacy files present" : "";
    return `- ${runtime.runtime}: ${runtime.status}${pending}${legacy}`;
  });
  const central =
    health.central.status === "configured"
      ? `configured (${health.central.source ?? "unknown source"})`
      : `${health.central.status}${health.central.reason ? ` — ${health.central.reason}` : ""}`;
  return [
    `Current flowing capture: ${health.currentCapture} (machine ${health.machineId})`,
    "This reader verifies native transcript readability but has no collector-receipt adapter.",
    `Legacy Central diagnostics: ${health.legacyCentralOk ? "clear" : "degraded"}`,
    `Legacy Central configuration: ${central}`,
    ...runtimeLines,
  ].join("\n");
}

export function renderAdapterHealth(adapters: readonly AdapterHealth[]): string {
  return adapters
    .map(
      (adapter) => `- ${adapter.runtime}: ${adapter.status} — ${adapter.detail} (${adapter.root})`,
    )
    .join("\n");
}

function remoteResult(result: JoelclawResult): unknown {
  if (!isRecord(result.json)) return undefined;
  return result.json.result;
}

export function renderRemote(result: JoelclawResult): string {
  if (!result.ok) {
    return capText(
      [
        "joelclaw index adapter failed.",
        `Command: ${result.command}`,
        result.exitCode !== null ? `Exit code: ${result.exitCode}` : "",
        result.error ? `Error: ${result.error}` : "",
        result.stderr ? `Stderr: ${result.stderr}` : "",
      ]
        .filter(Boolean)
        .join("\n"),
      8_000,
    );
  }

  const value = remoteResult(result);
  if (isRecord(value) && typeof value.markdown === "string") return capText(value.markdown, 12_000);
  return capText(JSON.stringify(value ?? { ok: true }, null, 2), 12_000);
}

export function remoteDetails(result: JoelclawResult): Record<string, unknown> {
  const value = remoteResult(result);
  const record = isRecord(value) ? value : {};
  const hits = Array.isArray(record.hits) ? record.hits : [];
  return {
    ok: result.ok,
    command: result.command,
    exitCode: result.exitCode,
    error: result.error,
    stderr: result.stderr,
    hitCount: hits.length,
    local: isRecord(record.local)
      ? {
          found: record.local.found,
          rawReturned: record.local.rawReturned,
          emittedHits: record.local.emittedHits,
          emittedChunks: record.local.emittedChunks,
          searchedFiles: record.local.searchedFiles,
        }
      : undefined,
  };
}
