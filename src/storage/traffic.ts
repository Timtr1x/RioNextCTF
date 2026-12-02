import { randomBytes } from "node:crypto";
import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { Store, asJson, fromJson, nowIso } from "./db.ts";

function newTrafficId(): string {
  return `trf_${Date.now().toString(36)}_${randomBytes(5).toString("hex")}`;
}

const MAX_REQ_BODY_CHARS = 32 * 1024;
const MAX_RES_BODY_CHARS = 64 * 1024;

export interface HttpTrafficInput {
  id?: string;
  run_id?: string | null;
  parent_id?: string | null;
  source?: string;
  ts?: string;
  method: string;
  url: string;
  host?: string;
  path?: string;
  status?: number | null;
  req_headers?: Record<string, unknown>;
  req_body?: string;
  res_headers?: Record<string, unknown>;
  res_body?: string;
  duration_ms?: number;
}

export interface HttpTrafficRecord {
  id: string;
  campaign_id: string;
  run_id: string | null;
  parent_id: string | null;
  source: string;
  ts: string;
  method: string;
  url: string;
  host: string;
  path: string;
  status: number | null;
  req_headers: Record<string, unknown>;
  req_body: string;
  res_headers: Record<string, unknown>;
  res_body: string;
  duration_ms: number;
}

export interface TrafficSearchOpts {
  query?: string;
  method?: string;
  status?: number;
  host?: string;
  path_prefix?: string;
  source?: string;
  limit?: number;
}

export interface TrafficSearchItem {
  traffic_id: string;
  id: string;
  parent_id: string | null;
  run_id: string | null;
  source: string;
  ts: string;
  method: string;
  url: string;
  host: string;
  path: string;
  status: number | null;
  duration_ms: number;
  req_body_bytes: number;
  res_body_bytes: number;
  res_preview: string;
}

export interface TrafficSearchResult {
  query: string;
  total_returned: number;
  items: TrafficSearchItem[];
}

interface RawTrafficRow {
  id: string;
  campaign_id: string;
  run_id: string | null;
  parent_id: string | null;
  source: string;
  ts: string;
  method: string;
  url: string;
  host: string;
  path: string;
  status: number | null;
  req_headers_json: string;
  req_body: string;
  res_headers_json: string;
  res_body: string;
  duration_ms: number;
}

function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (m) => `\\${m}`);
}

function deriveHostAndPath(url: string): { host: string; path: string } {
  try {
    const parsed = new URL(url);
    return { host: parsed.host, path: `${parsed.pathname}${parsed.search}` };
  } catch {
    return { host: "", path: "" };
  }
}

function headersToSearchText(headers: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(headers)) {
    parts.push(`${k}: ${String(v ?? "")}`);
  }
  return parts.join("\n");
}

function toRecord(row: RawTrafficRow): HttpTrafficRecord {
  return {
    id: String(row.id),
    campaign_id: String(row.campaign_id),
    run_id: row.run_id ?? null,
    parent_id: row.parent_id ?? null,
    source: String(row.source ?? "proxy"),
    ts: String(row.ts ?? ""),
    method: String(row.method ?? "GET"),
    url: String(row.url ?? ""),
    host: String(row.host ?? ""),
    path: String(row.path ?? ""),
    status: row.status == null ? null : Number(row.status),
    req_headers: fromJson<Record<string, unknown>>(row.req_headers_json, {}),
    req_body: String(row.req_body ?? ""),
    res_headers: fromJson<Record<string, unknown>>(row.res_headers_json, {}),
    res_body: String(row.res_body ?? ""),
    duration_ms: Number(row.duration_ms ?? 0),
  };
}

function toSummaryItem(row: RawTrafficRow): TrafficSearchItem {
  const reqBody = String(row.req_body ?? "");
  const resBody = String(row.res_body ?? "");
  return {
    traffic_id: String(row.id),
    id: String(row.id),
    parent_id: row.parent_id ?? null,
    run_id: row.run_id ?? null,
    source: String(row.source ?? "proxy"),
    ts: String(row.ts ?? ""),
    method: String(row.method ?? "GET"),
    url: String(row.url ?? ""),
    host: String(row.host ?? ""),
    path: String(row.path ?? ""),
    status: row.status == null ? null : Number(row.status),
    duration_ms: Number(row.duration_ms ?? 0),
    req_body_bytes: Buffer.byteLength(reqBody, "utf8"),
    res_body_bytes: Buffer.byteLength(resBody, "utf8"),
    res_preview: resBody.slice(0, 300),
  };
}

export class TrafficStore {
  private schemaReady = false;

  constructor(private readonly store: Store) {}

  private isReadOnly(): boolean {
    if (this.store.readOnly) return true;
    try {
      const row = this.store.db.prepare("PRAGMA query_only").get() as { query_only?: number } | undefined;
      return Number(row?.query_only ?? 0) !== 0;
    } catch {
      return true;
    }
  }

  private hasTrafficTables(): boolean {
    try {
      const row = this.store.db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'http_traffic'")
        .get();
      return Boolean(row);
    } catch {
      return false;
    }
  }

  private ensureSchema(): boolean {
    if (this.schemaReady) return true;
    if (this.isReadOnly()) {
      return this.hasTrafficTables();
    }
    this.store.db.exec(`
      CREATE TABLE IF NOT EXISTS http_traffic (
        id TEXT PRIMARY KEY,
        campaign_id TEXT NOT NULL,
        run_id TEXT,
        parent_id TEXT,
        source TEXT NOT NULL DEFAULT 'proxy',
        ts TEXT NOT NULL,
        method TEXT NOT NULL,
        url TEXT NOT NULL,
        host TEXT NOT NULL,
        path TEXT NOT NULL,
        status INTEGER,
        req_headers_json TEXT NOT NULL,
        req_body TEXT NOT NULL,
        res_headers_json TEXT NOT NULL,
        res_body TEXT NOT NULL,
        duration_ms INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_http_traffic_campaign_ts ON http_traffic(campaign_id, ts DESC);
      CREATE VIRTUAL TABLE IF NOT EXISTS http_traffic_fts USING fts5(
        traffic_id UNINDEXED,
        campaign_id UNINDEXED,
        method,
        url,
        host,
        path,
        req_headers,
        req_body,
        res_headers,
        res_body
      );
      CREATE TABLE IF NOT EXISTS http_traffic_offsets (
        campaign_id TEXT NOT NULL,
        file_path TEXT NOT NULL,
        byte_offset INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (campaign_id, file_path)
      );
    `);
    this.schemaReady = true;
    return true;
  }

  private insertOneInTx(campaignId: string, entry: HttpTrafficInput): { record: HttpTrafficRecord; inserted: boolean } {
    const derived = deriveHostAndPath(entry.url);
    const id = typeof entry.id === "string" && entry.id.trim().length > 0 ? entry.id.trim() : newTrafficId();
    const ts = typeof entry.ts === "string" && entry.ts.trim().length > 0 ? entry.ts : nowIso();
    const method = String(entry.method || "GET").trim().toUpperCase();
    const url = String(entry.url || "");
    const host = entry.host !== undefined && entry.host !== "" ? String(entry.host) : derived.host;
    const path = entry.path !== undefined && entry.path !== "" ? String(entry.path) : derived.path;
    const status = entry.status == null || !Number.isFinite(Number(entry.status)) ? null : Number(entry.status);
    const reqHeaders = entry.req_headers && typeof entry.req_headers === "object" ? entry.req_headers : {};
    const resHeaders = entry.res_headers && typeof entry.res_headers === "object" ? entry.res_headers : {};
    const reqBody = String(entry.req_body ?? "").slice(0, MAX_REQ_BODY_CHARS);
    const resBody = String(entry.res_body ?? "").slice(0, MAX_RES_BODY_CHARS);
    const durationMs = Number.isFinite(Number(entry.duration_ms)) ? Math.max(0, Math.round(Number(entry.duration_ms))) : 0;
    const source = String(entry.source || "proxy");
    const runId = entry.run_id ?? null;
    const parentId = entry.parent_id ?? null;

    const res = this.store.db
      .prepare(
        `INSERT OR IGNORE INTO http_traffic(
          id, campaign_id, run_id, parent_id, source, ts, method, url, host, path, status,
          req_headers_json, req_body, res_headers_json, res_body, duration_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        campaignId,
        runId,
        parentId,
        source,
        ts,
        method,
        url,
        host,
        path,
        status,
        asJson(reqHeaders),
        reqBody,
        asJson(resHeaders),
        resBody,
        durationMs,
      );

    const inserted = Number(res.changes ?? 0) > 0;
    if (inserted) {
      this.store.db
        .prepare(
          `INSERT INTO http_traffic_fts(
            traffic_id, campaign_id, method, url, host, path, req_headers, req_body, res_headers, res_body
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          campaignId,
          method,
          url,
          host,
          path,
          headersToSearchText(reqHeaders),
          reqBody,
          headersToSearchText(resHeaders),
          resBody,
        );
    }

    return {
      inserted,
      record: {
        id,
        campaign_id: campaignId,
        run_id: runId,
        parent_id: parentId,
        source,
        ts,
        method,
        url,
        host,
        path,
        status,
        req_headers: reqHeaders,
        req_body: reqBody,
        res_headers: resHeaders,
        res_body: resBody,
        duration_ms: durationMs,
      },
    };
  }

  syncFromWorkspace(campaignId: string, workspaceHost?: string): number {
    if (!workspaceHost || this.isReadOnly()) return 0;
    const filePath = join(workspaceHost, "shared", "traffic.jsonl");
    if (!existsSync(filePath)) return 0;
    if (!this.ensureSchema()) return 0;

    let size = 0;
    try {
      size = statSync(filePath).size;
    } catch {
      return 0;
    }

    const offsetRow = this.store.db
      .prepare("SELECT byte_offset FROM http_traffic_offsets WHERE campaign_id = ? AND file_path = ?")
      .get(campaignId, filePath) as { byte_offset: number } | undefined;
    let offset = offsetRow ? Number(offsetRow.byte_offset) : 0;
    if (!Number.isFinite(offset) || offset < 0 || size < offset) {
      // File was truncated or rotated: restart from byte 0.
      offset = 0;
    }
    if (size === offset) return 0;

    const toRead = size - offset;
    const buf = Buffer.alloc(toRead);
    let bytesRead = 0;
    const fd = openSync(filePath, "r");
    try {
      bytesRead = readSync(fd, buf, 0, toRead, offset);
    } finally {
      closeSync(fd);
    }
    if (bytesRead <= 0) return 0;

    const chunk = buf.subarray(0, bytesRead);
    const lastNl = chunk.lastIndexOf(0x0a);
    const lines: string[] = [];
    let nextOffset = offset;

    if (lastNl >= 0) {
      const head = chunk.subarray(0, lastNl).toString("utf8");
      for (const line of head.split(/\r?\n/)) {
        if (line.trim()) lines.push(line);
      }
      nextOffset = offset + lastNl + 1;
      const tail = chunk.subarray(lastNl + 1).toString("utf8").trim();
      if (tail) {
        try {
          const parsedTail = JSON.parse(tail) as unknown;
          if (parsedTail && typeof parsedTail === "object" && !Array.isArray(parsedTail)) {
            lines.push(tail);
            nextOffset = offset + bytesRead;
          }
        } catch {
          // Incomplete trailing JSON line; leave for the next sync.
        }
      }
    } else {
      const whole = chunk.toString("utf8").trim();
      if (whole) {
        try {
          const parsedWhole = JSON.parse(whole) as unknown;
          if (parsedWhole && typeof parsedWhole === "object" && !Array.isArray(parsedWhole)) {
            lines.push(whole);
            nextOffset = offset + bytesRead;
          }
        } catch {
          // Incomplete single line; wait for newline.
        }
      }
    }

    if (lines.length === 0 && nextOffset === offset) return 0;

    let ingested = 0;
    this.store.transaction(() => {
      for (const line of lines) {
        let parsed: Record<string, unknown> | null = null;
        try {
          const v = JSON.parse(line) as unknown;
          if (v && typeof v === "object" && !Array.isArray(v)) {
            parsed = v as Record<string, unknown>;
          }
        } catch {
          continue;
        }
        if (!parsed || typeof parsed.url !== "string" || !parsed.url) continue;
        const { inserted } = this.insertOneInTx(campaignId, {
          id: typeof parsed.id === "string" ? parsed.id : undefined,
          run_id: typeof parsed.run_id === "string" ? parsed.run_id : null,
          parent_id: typeof parsed.parent_id === "string" ? parsed.parent_id : null,
          source: typeof parsed.source === "string" ? parsed.source : "proxy",
          ts: typeof parsed.ts === "string" ? parsed.ts : undefined,
          method: typeof parsed.method === "string" ? parsed.method : "GET",
          url: parsed.url,
          host: typeof parsed.host === "string" ? parsed.host : undefined,
          path: typeof parsed.path === "string" ? parsed.path : undefined,
          status: parsed.status == null ? null : Number(parsed.status),
          req_headers:
            parsed.req_headers && typeof parsed.req_headers === "object" && !Array.isArray(parsed.req_headers)
              ? (parsed.req_headers as Record<string, unknown>)
              : {},
          req_body: typeof parsed.req_body === "string" ? parsed.req_body : "",
          res_headers:
            parsed.res_headers && typeof parsed.res_headers === "object" && !Array.isArray(parsed.res_headers)
              ? (parsed.res_headers as Record<string, unknown>)
              : {},
          res_body: typeof parsed.res_body === "string" ? parsed.res_body : "",
          duration_ms: parsed.duration_ms == null ? 0 : Number(parsed.duration_ms),
        });
        if (inserted) ingested += 1;
      }

      this.store.db
        .prepare(
          `INSERT INTO http_traffic_offsets(campaign_id, file_path, byte_offset, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(campaign_id, file_path) DO UPDATE SET
             byte_offset = excluded.byte_offset,
             updated_at = excluded.updated_at`,
        )
        .run(campaignId, filePath, nextOffset, nowIso());
    });

    return ingested;
  }

  record(campaignId: string, entry: HttpTrafficInput): HttpTrafficRecord {
    if (this.isReadOnly()) {
      throw new Error("cannot record http traffic on a read-only database");
    }
    this.ensureSchema();
    return this.store.transaction(() => this.insertOneInTx(campaignId, entry).record);
  }

  search(campaignId: string, opts: TrafficSearchOpts = {}, workspaceHost?: string): TrafficSearchResult {
    this.syncFromWorkspace(campaignId, workspaceHost);
    const rawQuery = typeof opts.query === "string" ? opts.query.trim() : "";
    const limit = Math.max(
      1,
      Math.min(50, typeof opts.limit === "number" && Number.isFinite(opts.limit) ? Math.floor(opts.limit) : 20),
    );
    if (!this.ensureSchema()) {
      return { query: rawQuery, total_returned: 0, items: [] };
    }

    const filterClauses: string[] = ["t.campaign_id = ?"];
    const filterParams: (string | number)[] = [campaignId];

    if (typeof opts.method === "string" && opts.method.trim().length > 0) {
      filterClauses.push("UPPER(t.method) = ?");
      filterParams.push(opts.method.trim().toUpperCase());
    }
    if (typeof opts.status === "number" && Number.isFinite(opts.status)) {
      filterClauses.push("t.status = ?");
      filterParams.push(Math.floor(opts.status));
    }
    if (typeof opts.host === "string" && opts.host.trim().length > 0) {
      filterClauses.push("t.host LIKE ? ESCAPE '\\'");
      filterParams.push(`%${escapeLike(opts.host.trim())}%`);
    }
    if (typeof opts.path_prefix === "string" && opts.path_prefix.trim().length > 0) {
      filterClauses.push("t.path LIKE ? ESCAPE '\\'");
      filterParams.push(`${escapeLike(opts.path_prefix.trim())}%`);
    }
    if (typeof opts.source === "string" && opts.source.trim().length > 0) {
      filterClauses.push("t.source = ?");
      filterParams.push(opts.source.trim());
    }

    let rows: RawTrafficRow[] = [];

    if (rawQuery) {
      const tokens = rawQuery.split(/\s+/).filter(Boolean);
      const ftsQuery = tokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(" ");
      try {
        const where = ["http_traffic_fts MATCH ?", ...filterClauses];
        const params: (string | number)[] = [ftsQuery, ...filterParams, limit];
        rows = this.store.db
          .prepare(
            `SELECT t.*
             FROM http_traffic_fts
             JOIN http_traffic t ON t.id = http_traffic_fts.traffic_id
             WHERE ${where.join(" AND ")}
             ORDER BY bm25(http_traffic_fts), t.ts DESC, t.rowid DESC
             LIMIT ?`,
          )
          .all(...params) as unknown as RawTrafficRow[];
      } catch {
        rows = [];
      }

      if (rows.length === 0) {
        try {
          const where = [...filterClauses];
          const params: (string | number)[] = [...filterParams];
          for (const tok of tokens) {
            const pat = `%${escapeLike(tok)}%`;
            where.push(
              `(t.url LIKE ? ESCAPE '\\' OR t.host LIKE ? ESCAPE '\\' OR t.path LIKE ? ESCAPE '\\' OR t.req_headers_json LIKE ? ESCAPE '\\' OR t.req_body LIKE ? ESCAPE '\\' OR t.res_headers_json LIKE ? ESCAPE '\\' OR t.res_body LIKE ? ESCAPE '\\')`,
            );
            params.push(pat, pat, pat, pat, pat, pat, pat);
          }
          params.push(limit);
          rows = this.store.db
            .prepare(
              `SELECT t.*
               FROM http_traffic t
               WHERE ${where.join(" AND ")}
               ORDER BY t.ts DESC, t.rowid DESC
               LIMIT ?`,
            )
            .all(...params) as unknown as RawTrafficRow[];
        } catch {
          rows = [];
        }
      }
    } else {
      rows = this.store.db
        .prepare(
          `SELECT t.*
           FROM http_traffic t
           WHERE ${filterClauses.join(" AND ")}
           ORDER BY t.ts DESC, t.rowid DESC
           LIMIT ?`,
        )
        .all(...filterParams, limit) as unknown as RawTrafficRow[];
    }

    const items = rows.map(toSummaryItem);
    return {
      query: rawQuery,
      total_returned: items.length,
      items,
    };
  }

  get(campaignId: string, trafficId: string, workspaceHost?: string): HttpTrafficRecord | null {
    this.syncFromWorkspace(campaignId, workspaceHost);
    if (!trafficId || !this.ensureSchema()) return null;
    const row = this.store.db
      .prepare("SELECT * FROM http_traffic WHERE id = ? AND campaign_id = ?")
      .get(trafficId, campaignId) as unknown as RawTrafficRow | undefined;
    return row ? toRecord(row) : null;
  }
}
