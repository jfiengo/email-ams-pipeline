import { createHash } from "node:crypto";
import type { AmsRecord } from "./types.js";

const BASE_URL = process.env.AMS_BASE_URL ?? "http://localhost:8472";
const REQUEST_TIMEOUT_MS = Number(process.env.AMS_TIMEOUT_MS ?? 35_000);
const MAX_ATTEMPTS = Number(process.env.AMS_MAX_ATTEMPTS ?? 8);

export type TimedResponse = {
  ok: boolean;
  status: number;
  headers: Headers;
  bodyText: string;
  json?: unknown;
};

export type AttemptLog = {
  attempt: number;
  status?: number;
  outcome: string;
  detail?: string;
};

export type SubmitSuccess = {
  ok: true;
  recordId: string;
  attempts: AttemptLog[];
};

export type SubmitFailure = {
  ok: false;
  reason: string;
  attempts: AttemptLog[];
  lastStatus?: number;
  details?: unknown;
};

export type SubmitResult = SubmitSuccess | SubmitFailure;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Stable per logical source file (e.g. email_1.txt → submission:email_1). */
export function idempotencyKeyForSource(sourceFile: string): string {
  const stem = sourceFile.replace(/\.txt$/i, "");
  return `submission:${stem}`;
}

export async function timedFetch(
  path: string,
  init: RequestInit = {},
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<TimedResponse> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(`${BASE_URL}${path}`, {
      ...init,
      signal: controller.signal,
    });
    const bodyText = await res.text();
    let json: unknown;
    try {
      json = JSON.parse(bodyText);
    } catch {
      // malformed / truncated bodies are expected from the AMS
    }
    return {
      ok: res.ok,
      status: res.status,
      headers: res.headers,
      bodyText,
      json,
    };
  } catch (err) {
    const message =
      err instanceof Error && err.name === "AbortError"
        ? `request timed out after ${timeoutMs}ms`
        : err instanceof Error
          ? err.message
          : String(err);
    throw new Error(message);
  } finally {
    clearTimeout(timer);
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function acceptedRecordId(json: unknown): string | null {
  const obj = asRecord(json);
  if (!obj) return null;
  if (obj.status !== "accepted") return null;
  return typeof obj.recordId === "string" && obj.recordId.length > 0
    ? obj.recordId
    : null;
}

export async function getRecord(
  recordId: string,
): Promise<AmsRecord & { recordId: string; receivedAt?: string } | null> {
  const res = await timedFetch(`/api/v1/records/${encodeURIComponent(recordId)}`);
  if (res.status === 404) return null;
  if (!res.ok || !asRecord(res.json)) {
    throw new Error(`GET record failed (${res.status}): ${res.bodyText}`);
  }
  return res.json as AmsRecord & { recordId: string; receivedAt?: string };
}

export async function listRecords(): Promise<
  Array<AmsRecord & { recordId: string; receivedAt?: string }>
> {
  const res = await timedFetch("/api/v1/records");
  const obj = asRecord(res.json);
  if (!res.ok || !obj || !Array.isArray(obj.records)) {
    throw new Error(`GET records failed (${res.status}): ${res.bodyText}`);
  }
  return obj.records as Array<
    AmsRecord & { recordId: string; receivedAt?: string }
  >;
}

function recordsMatch(
  saved: AmsRecord & { recordId: string },
  submitted: AmsRecord,
): boolean {
  return (
    saved.insuredName === submitted.insuredName &&
    saved.contactEmail === submitted.contactEmail &&
    saved.effectiveDate === submitted.effectiveDate &&
    saved.lineOfBusiness === submitted.lineOfBusiness
  );
}

/** Recover a persisted record when POST left us uncertain. */
export async function reconcileViaList(
  record: AmsRecord,
): Promise<string | null> {
  const records = await listRecords();
  const match = records.find((r) => recordsMatch(r, record));
  return match?.recordId ?? null;
}

async function confirmRecordId(
  recordId: string,
  submitted: AmsRecord,
  attempts: AttemptLog[],
  attempt: number,
): Promise<SubmitSuccess | null> {
  try {
    const saved = await getRecord(recordId);
    if (!saved) {
      attempts.push({
        attempt,
        outcome: "confirm_404",
        detail: recordId,
      });
      return null;
    }
    // A 200 isn't enough: verify the saved record is the one we submitted,
    // not a stale/duplicate/other record served under this id.
    if (!recordsMatch(saved, submitted)) {
      attempts.push({
        attempt,
        outcome: "confirm_mismatch",
        detail: `${recordId}: saved record does not match submitted fields`,
      });
      return null;
    }
    attempts.push({
      attempt,
      outcome: "confirmed",
      detail: recordId,
    });
    return { ok: true, recordId, attempts };
  } catch (err) {
    attempts.push({
      attempt,
      outcome: "confirm_error",
      detail: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/**
 * Submit with Idempotency-Key, retries, and GET confirmation.
 * Same body + key on every retry so AMS won't create duplicates.
 */
export async function submitRecord(
  record: AmsRecord,
  idempotencyKey: string,
): Promise<SubmitResult> {
  const attempts: AttemptLog[] = [];
  let lastStatus: number | undefined;
  let lastDetails: unknown;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    let res: TimedResponse;
    try {
      res = await timedFetch("/api/v1/records", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": idempotencyKey,
        },
        body: JSON.stringify(record),
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      attempts.push({ attempt, outcome: "transport_error", detail });
      await sleep(500 * attempt);
      continue;
    }

    lastStatus = res.status;

    if (res.status === 201) {
      const recordId = acceptedRecordId(res.json);
      if (!recordId) {
        attempts.push({
          attempt,
          status: 201,
          outcome: "malformed_201",
          detail: res.bodyText.slice(0, 200),
        });
        await sleep(500 * attempt);
        continue;
      }
      attempts.push({ attempt, status: 201, outcome: "accepted", detail: recordId });
      const confirmed = await confirmRecordId(recordId, record, attempts, attempt);
      if (confirmed) return confirmed;
      // persisted but GET flaked — retry same key
      await sleep(500 * attempt);
      continue;
    }

    if (res.status === 429) {
      const retryAfterHeader = res.headers.get("Retry-After");
      const retryAfterSec = Number(retryAfterHeader ?? "1");
      const waitMs =
        (Number.isFinite(retryAfterSec) && retryAfterSec > 0
          ? retryAfterSec
          : 1) * 1000;
      attempts.push({
        attempt,
        status: 429,
        outcome: "rate_limited",
        detail: `Retry-After=${waitMs}ms`,
      });
      await sleep(waitMs);
      continue;
    }

    if (res.status === 422) {
      const obj = asRecord(res.json);
      lastDetails = obj?.details ?? res.bodyText;
      attempts.push({
        attempt,
        status: 422,
        outcome: "validation_failed",
        detail: JSON.stringify(lastDetails),
      });
      return {
        ok: false,
        reason: "AMS validation failed",
        attempts,
        lastStatus,
        details: lastDetails,
      };
    }

    if (res.status === 400) {
      lastDetails = res.json ?? res.bodyText;
      attempts.push({
        attempt,
        status: 400,
        outcome: "bad_request",
        detail: res.bodyText.slice(0, 200),
      });
      return {
        ok: false,
        reason: "AMS rejected request (400)",
        attempts,
        lastStatus,
        details: lastDetails,
      };
    }

    // Malformed / misleading 2xx (truncated JSON, missing recordId, etc.)
    if (res.status >= 200 && res.status < 300) {
      const recordId = acceptedRecordId(res.json);
      if (recordId) {
        attempts.push({
          attempt,
          status: res.status,
          outcome: "accepted_non_201",
          detail: recordId,
        });
        const confirmed = await confirmRecordId(recordId, record, attempts, attempt);
        if (confirmed) return confirmed;
      } else {
        attempts.push({
          attempt,
          status: res.status,
          outcome: "uncertain_2xx",
          detail: res.bodyText.slice(0, 200),
        });
      }
      await sleep(500 * attempt);
      continue;
    }

    // 503 / other 5xx — write may have persisted; retry same key
    if (res.status >= 500) {
      attempts.push({
        attempt,
        status: res.status,
        outcome: "upstream_error",
        detail: res.bodyText.slice(0, 200),
      });
      await sleep(500 * attempt);
      continue;
    }

    attempts.push({
      attempt,
      status: res.status,
      outcome: "unexpected_status",
      detail: res.bodyText.slice(0, 200),
    });
    await sleep(500 * attempt);
  }

  // Exhausted POST attempts — see if a record already landed
  try {
    const recoveredId = await reconcileViaList(record);
    if (recoveredId) {
      const confirmed = await confirmRecordId(
        recoveredId,
        record,
        attempts,
        MAX_ATTEMPTS + 1,
      );
      if (confirmed) return confirmed;
    }
  } catch (err) {
    attempts.push({
      attempt: MAX_ATTEMPTS + 1,
      outcome: "list_reconcile_error",
      detail: err instanceof Error ? err.message : String(err),
    });
  }

  return {
    ok: false,
    reason: `exhausted ${MAX_ATTEMPTS} submit attempts without confirmation`,
    attempts,
    lastStatus,
    details: lastDetails,
  };
}

/** Fingerprint for logging only (not used as idempotency key). */
export function recordFingerprint(record: AmsRecord): string {
  return createHash("sha256")
    .update(JSON.stringify(record))
    .digest("hex")
    .slice(0, 12);
}
