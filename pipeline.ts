import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  AttemptLog,
  idempotencyKeyForSource,
  listRecords,
  SubmitFailure,
  submitRecord,
} from "./ams.js";
import { extractEmail } from "./extract.js";
import { normalizeRecord, parseModelOutput } from "./normalize.js";
import { hasBlockingIssues, reconcileWithEmail } from "./reconcile.js";
import type { EmailOutcome, Issue, RunReport } from "./types.js";
import { isBlockingIssue } from "./types.js";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const INBOX_DIR = path.join(ROOT, "inbox");
const OUT_DIR = path.join(ROOT, "out");
const BASE_URL = process.env.AMS_BASE_URL ?? "http://localhost:8472";

function missingFieldsFrom(issues: Issue[]): string[] {
  return [
    ...new Set(issues.filter((i) => i.missing).map((i) => i.field)),
  ];
}

function primaryIssue(issues: Issue[]): Issue | undefined {
  return (
    issues.find((i) => i.missing) ??
    issues.find(isBlockingIssue) ??
    issues[0]
  );
}

function primarySummary(issue: Issue): string {
  if (issue.action === "request_from_broker") {
    return `request ${issue.field} from broker`;
  }
  if (issue.action === "fix_payload") {
    return `fix ${issue.field}`;
  }
  if (issue.action === "retry_or_inspect") {
    return `retry or inspect AMS (${issue.field})`;
  }
  return `${issue.field}: ${issue.code}`;
}

function sortIssuesForDisplay(issues: Issue[]): Issue[] {
  const corrections = issues.filter((i) => i.code === "corrected_from_source");
  const rest = issues.filter((i) => i.code !== "corrected_from_source");
  return [...corrections, ...rest];
}

function printIssues(issues: Issue[]): void {
  for (const issue of sortIssuesForDisplay(issues)) {
    const missingTag = issue.missing ? " missing" : "";
    console.log(`  ${issue.field} [${issue.code}]${missingTag}`);
    console.log(`    ${issue.message}`);
    if (issue.action) {
      console.log(`    action: ${issue.action}`);
    }
  }
}

function compactAttempts(attempts: AttemptLog[]): {
  attemptCount: number;
  recentAttempts: AttemptLog[];
} {
  return {
    attemptCount: attempts.length,
    recentAttempts: attempts.slice(-3),
  };
}

function issuesFromAmsFailure(failure: SubmitFailure): Issue[] {
  if (failure.lastStatus === 422) {
    const details = failure.details;
    if (Array.isArray(details)) {
      return details.map((d) => {
        const text = String(d);
        const field = text.split(":")[0]?.trim() || "record";
        return {
          field,
          code: "ams_validation" as const,
          message: text,
          action: "fix_payload" as const,
          missing: false,
        };
      });
    }
    return [
      {
        field: "record",
        code: "ams_validation",
        message: failure.reason,
        action: "fix_payload",
        missing: false,
      },
    ];
  }

  return [
    {
      field: "record",
      code: "ams_unconfirmed",
      message: failure.reason,
      action: "retry_or_inspect",
      missing: false,
    },
  ];
}

async function processEmail(file: string): Promise<EmailOutcome> {
  const emailPath = path.join(INBOX_DIR, file);
  const email = await readFile(emailPath, "utf8");
  const key = idempotencyKeyForSource(file);

  const { output } = await extractEmail(email);
  const parsed = parseModelOutput(output);
  const normalized = normalizeRecord(parsed);
  const { record, issues } = reconcileWithEmail(email, normalized);
  const missingFields = missingFieldsFrom(issues);

  if (hasBlockingIssues(issues)) {
    return {
      source: file,
      status: "failed",
      issues,
      missingFields,
    };
  }

  const result = await submitRecord(record, key);
  if (result.ok) {
    return {
      source: file,
      status: "confirmed",
      recordId: result.recordId,
      issues,
      missingFields,
    };
  }

  const amsIssues = issuesFromAmsFailure(result);
  const allIssues = [...issues, ...amsIssues];
  const compact = compactAttempts(result.attempts);

  return {
    source: file,
    status: "failed",
    issues: allIssues,
    missingFields: missingFieldsFrom(allIssues),
    ams: {
      reason: result.reason,
      lastStatus: result.lastStatus,
      attemptCount: compact.attemptCount,
      recentAttempts: compact.recentAttempts,
    },
  };
}

function printOutcome(outcome: EmailOutcome): void {
  const corrections = outcome.issues.filter(
    (i) => i.code === "corrected_from_source",
  );
  const missingCount = outcome.missingFields.length;

  if (outcome.status === "confirmed") {
    const corrNote =
      corrections.length > 0
        ? ` (${corrections.length} correction${corrections.length === 1 ? "" : "s"})`
        : "";
    console.log(`CONFIRMED recordId=${outcome.recordId}${corrNote}`);
    if (outcome.issues.length > 0) {
      printIssues(outcome.issues);
    }
    return;
  }

  console.log(
    `FAILED ${outcome.source} (${outcome.issues.length} issue${outcome.issues.length === 1 ? "" : "s"}${missingCount ? `, ${missingCount} missing` : ""})`,
  );
  printIssues(outcome.issues);

  if (outcome.ams) {
    console.log(
      `  AMS: ${outcome.ams.reason}` +
        (outcome.ams.lastStatus !== undefined
          ? ` (lastStatus=${outcome.ams.lastStatus})`
          : ""),
    );
    console.log(
      `  attempts: showing last ${outcome.ams.recentAttempts.length} of ${outcome.ams.attemptCount}`,
    );
    for (const a of outcome.ams.recentAttempts) {
      console.log(
        `    #${a.attempt} ${a.outcome}` +
          (a.status !== undefined ? ` status=${a.status}` : "") +
          (a.detail ? ` — ${a.detail}` : ""),
      );
    }
  }
}

function summaryLine(outcome: EmailOutcome): string {
  if (outcome.status === "confirmed") {
    const n = outcome.issues.filter(
      (i) => i.code === "corrected_from_source",
    ).length;
    const corr =
      n > 0 ? ` (${n} correction${n === 1 ? "" : "s"})` : "";
    return `${outcome.source}: CONFIRMED ${outcome.recordId}${corr}`;
  }

  const primary = primaryIssue(outcome.issues);
  const primaryText = primary ? primarySummary(primary) : "unknown";
  return `${outcome.source}: FAILED — ${outcome.issues.length} issue${outcome.issues.length === 1 ? "" : "s"}; primary: ${primaryText}`;
}

async function main() {
  const files = (await readdir(INBOX_DIR))
    .filter((f) => f.endsWith(".txt"))
    .sort();

  if (files.length === 0) {
    throw new Error(`No .txt emails found in ${INBOX_DIR}`);
  }

  console.log(`Pipeline: ${files.length} emails via ${BASE_URL}\n`);

  const outcomes: EmailOutcome[] = [];

  for (const file of files) {
    console.log(`=== ${file} ===`);
    try {
      const outcome = await processEmail(file);
      outcomes.push(outcome);
      printOutcome(outcome);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const issues: Issue[] = [
        {
          field: "pipeline",
          code: "pipeline_error",
          message,
          action: "retry_or_inspect",
          missing: false,
        },
      ];
      const outcome: EmailOutcome = {
        source: file,
        status: "failed",
        issues,
        missingFields: [],
      };
      outcomes.push(outcome);
      printOutcome(outcome);
    }
    console.log();
  }

  console.log("=== AMS inventory ===");
  try {
    const records = await listRecords();
    console.log(`count=${records.length}`);
    for (const r of records) {
      console.log(
        `  ${r.recordId}  ${r.insuredName}  ${r.contactEmail}  ${r.effectiveDate}`,
      );
    }
  } catch (err) {
    console.log(
      `list failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  console.log("\n=== summary ===");
  for (const o of outcomes) {
    console.log(summaryLine(o));
  }

  const report: RunReport = {
    ranAt: new Date().toISOString(),
    baseUrl: BASE_URL,
    outcomes,
  };
  await mkdir(OUT_DIR, { recursive: true });
  const reportPath = path.join(OUT_DIR, "run-report.json");
  await writeFile(reportPath, JSON.stringify(report, null, 2) + "\n", "utf8");
  console.log(`\nWrote ${path.relative(ROOT, reportPath)}`);

  if (outcomes.some((o) => o.status === "failed")) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
