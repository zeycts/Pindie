import { createHash } from "node:crypto";
import { lstat, mkdir } from "node:fs/promises";
import { join } from "node:path";

import type { ControlStoredExecution } from "./control-request-evidence.ts";

export const CONTROL_RECEIPT_DIRECTORY = ".pindie-control-receipts";
export const CONTROL_REQUEST_ID = /^[A-Za-z0-9_-]{16,80}$/;
const RECEIPT_LIMIT = 4096;

export type ControlRequestReceipt =
  | { requestId: string; state: "not_found" }
  | { requestId: string; state: "delivery_unknown" | "accepted" | "rejected"; reason?: string; dispatchId?: string; delivery?: "prompt" | "steer" | "followUp" };

export class ControlReceiptError extends Error {
  readonly code: "request_id_conflict" | "request_store_full" | "request_store_unavailable";
  constructor(code: ControlReceiptError["code"], message: string) {
    super(message);
    this.code = code;
  }
}

type ReceiptRow = {
  fingerprint: string;
  state: "delivery_unknown" | "accepted" | "rejected";
  reason: string | null;
  dispatch_id: string | null;
  delivery: "prompt" | "steer" | "followUp" | null;
};

function project(requestId: string, row: ReceiptRow): ControlRequestReceipt {
  return { requestId, state: row.state, ...(row.reason ? { reason: row.reason } : {}), ...(row.dispatch_id && row.delivery
    ? { dispatchId: row.dispatch_id, delivery: row.delivery } : {}) };
}

export function controlInputFingerprint(request: {
  lease: string; text: string; timing?: "now" | "after_current_run"; sessionName?: string;
}): string {
  return createHash("sha256").update(JSON.stringify([
    "input-v1", request.lease, request.text.trim(), request.timing ?? "now", request.sessionName ?? null,
  ])).digest("hex");
}

// Minimal durable submission receipts only: no prompt, approval text, lease, task
// state, or replay queue. A reserved row is unknown, never permission to resubmit.
export class ControlRequestStore {
  private readonly directory: string;
  constructor(root: string) { this.directory = join(root, CONTROL_RECEIPT_DIRECTORY); }

  private async open(create: boolean) {
    const file = join(this.directory, "requests.sqlite");
    try {
      if (create) await mkdir(this.directory, { recursive: true, mode: 0o700 });
      if (!(await lstat(this.directory)).isDirectory()) throw new Error("Invalid receipt directory");
      try {
        if (!(await lstat(file)).isFile()) throw new Error("Invalid receipt database");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT" || !create) throw error;
      }
    } catch (error) {
      if (!create && (error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(file, { readOnly: !create });
    try {
      db.exec("PRAGMA busy_timeout=3000");
      if (create) db.exec(`PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS receipts (
          request_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL,
          state TEXT NOT NULL CHECK(state IN ('delivery_unknown','accepted','rejected')),
          dispatch_id TEXT, delivery TEXT, reason TEXT
        );
        CREATE TABLE IF NOT EXISTS request_execution (
          request_id TEXT PRIMARY KEY REFERENCES receipts(request_id),
          epoch TEXT NOT NULL, revision INTEGER NOT NULL, observation TEXT NOT NULL
        );`);
      return db;
    } catch (error) { db.close(); throw error; }
  }

  private async access<T>(create: boolean, fn: (db: Awaited<ReturnType<ControlRequestStore["open"]>>) => T): Promise<T> {
    try {
      const db = await this.open(create);
      try { return fn(db); } finally { db?.close(); }
    } catch (error) {
      if (error instanceof ControlReceiptError) throw error;
      throw new ControlReceiptError("request_store_unavailable", "Control request receipt storage is unavailable. Do not replay an uncertain request.");
    }
  }

  lookup(requestId: string, fingerprint?: string): Promise<ControlRequestReceipt> {
    return this.access(false, (db) => {
      const row = db?.prepare("SELECT * FROM receipts WHERE request_id=?").get(requestId) as ReceiptRow | undefined;
      if (row && fingerprint !== undefined && row.fingerprint !== fingerprint)
        throw new ControlReceiptError("request_id_conflict", "This request ID belongs to a different dispatch.");
      return row ? project(requestId, row) : { requestId, state: "not_found" };
    });
  }

  reserve(requestId: string, fingerprint: string): Promise<{ created: boolean; receipt: ControlRequestReceipt }> {
    return this.access(true, (db) => {
      db!.exec("BEGIN IMMEDIATE");
      try {
        const row = db!.prepare("SELECT * FROM receipts WHERE request_id=?").get(requestId) as ReceiptRow | undefined;
        if (row) {
          if (row.fingerprint !== fingerprint)
            throw new ControlReceiptError("request_id_conflict", "This request ID belongs to a different dispatch.");
          db!.exec("COMMIT");
          return { created: false, receipt: project(requestId, row) };
        }
        const { n } = db!.prepare("SELECT COUNT(*) AS n FROM receipts").get() as { n: number };
        if (n >= RECEIPT_LIMIT)
          throw new ControlReceiptError("request_store_full", "The receipt store is full. No existing IDs are evicted automatically.");
        db!.prepare("INSERT INTO receipts VALUES (?,?,'delivery_unknown',NULL,NULL,NULL)").run(requestId, fingerprint);
        db!.exec("COMMIT");
        return { created: true, receipt: { requestId, state: "delivery_unknown" } };
      } catch (error) { db!.exec("ROLLBACK"); throw error; }
    });
  }

  lookupExecution(requestId: string): Promise<ControlStoredExecution | null> {
    return this.access(false, (db) => {
      if (!db?.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='request_execution'").get()) return null;
      const row = db.prepare("SELECT epoch, observation FROM request_execution WHERE request_id=?").get(requestId) as
        { epoch: string; observation: string } | undefined;
      return row ? { epoch: row.epoch, execution: JSON.parse(row.observation) } as ControlStoredExecution : null;
    });
  }

  advanceExecution(requestId: string, record: ControlStoredExecution): Promise<void> {
    return this.access(true, (db) => {
      db!.prepare(`UPDATE request_execution SET revision=?, observation=?
        WHERE request_id=? AND epoch=? AND revision<?`)
        .run(record.execution.observedRevision, JSON.stringify(record.execution), requestId, record.epoch, record.execution.observedRevision);
    });
  }

  finish(
    receipt: Exclude<ControlRequestReceipt, { state: "not_found" }>, evidence?: ControlStoredExecution,
  ): Promise<ControlRequestReceipt> {
    return this.access(true, (db) => {
      db!.exec("BEGIN IMMEDIATE");
      try {
        const result = db!.prepare("UPDATE receipts SET state=?,dispatch_id=?,delivery=?,reason=? WHERE request_id=?")
          .run(receipt.state, receipt.dispatchId ?? null, receipt.delivery ?? null, receipt.reason ?? null, receipt.requestId);
        if (result.changes !== 1) throw new Error("No reserved receipt");
        if (evidence) {
          if (evidence.execution.dispatchId !== receipt.dispatchId) throw new Error("Dispatch binding mismatch");
          db!.prepare("INSERT INTO request_execution VALUES (?,?,?,?)").run(
            receipt.requestId, evidence.epoch, evidence.execution.observedRevision, JSON.stringify(evidence.execution),
          );
        }
        db!.exec("COMMIT");
        return receipt;
      } catch (error) { db!.exec("ROLLBACK"); throw error; }
    });
  }
}
