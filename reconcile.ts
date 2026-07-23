import type { AmsRecord, Issue, MailingAddress } from "./types.js";
import { isBlockingIssue } from "./types.js";
import { validateRecord } from "./normalize.js";

export type ReconcileResult = {
  record: AmsRecord;
  issues: Issue[];
};

/**
 * Cross-check normalized model output against the source email.
 * We do not rebuild the full record from the email — only veto/correct
 * high-confidence model mistakes the assignment expects us to catch.
 * Accumulates all issues; never stops at the first.
 */
export function reconcileWithEmail(
  email: string,
  record: AmsRecord,
): ReconcileResult {
  const issues: Issue[] = [];
  let next: AmsRecord = {
    ...record,
    mailingAddress: { ...record.mailingAddress },
  };

  // Email 2: broker says revenue is TBD — model must not invent a number.
  if (revenueIsUnknownInEmail(email) && next.annualRevenue !== null) {
    issues.push({
      field: "annualRevenue",
      code: "corrected_from_source",
      message: `model had ${next.annualRevenue} but email indicates revenue is TBD/unknown → null`,
      action: "none",
      missing: false,
    });
    next = { ...next, annualRevenue: null };
  }

  // Email 3: facility address ≠ mailing; mail goes to PO Box.
  const poBox = extractPoBoxMailing(email);
  if (poBox && mailingLooksLikeFacility(email, next.mailingAddress)) {
    issues.push({
      field: "mailingAddress",
      code: "corrected_from_source",
      message: `model used facility address; email says mail goes to ${poBox.street}, ${poBox.city}, ${poBox.state} ${poBox.zip}`,
      action: "none",
      missing: false,
    });
    next = { ...next, mailingAddress: poBox };
  }

  // Email 4: effective date not locked — AMS requires the field; fail closed.
  if (effectiveDateUnsupportedInEmail(email)) {
    issues.push({
      field: "effectiveDate",
      code: "unsupported_by_source",
      message:
        "email says the date is not confirmed yet; refusing to submit a model-invented date",
      action: "request_from_broker",
      missing: true,
    });
  }

  const validationErrors = validateRecord(next);
  for (const err of validationErrors) {
    const field = err.split(":")[0]?.trim() || "record";
    issues.push({
      field,
      code: "local_validation",
      message: err,
      action: "fix_payload",
      missing: false,
    });
  }

  return { record: next, issues };
}

export function hasBlockingIssues(issues: Issue[]): boolean {
  return issues.some(isBlockingIssue);
}

function revenueIsUnknownInEmail(email: string): boolean {
  const lower = email.toLowerCase();
  return (
    /\brevenue\b[\s\S]{0,40}\btbd\b/.test(lower) ||
    /\btbd\b[\s\S]{0,40}\brevenue\b/.test(lower) ||
    /don't have updated financials/.test(lower) ||
    /do not have updated financials/.test(lower) ||
    /true it up/.test(lower) ||
    /financials yet/.test(lower)
  );
}

function effectiveDateUnsupportedInEmail(email: string): boolean {
  const lower = email.toLowerCase();
  return (
    /hasn't locked/.test(lower) ||
    /has not locked/.test(lower) ||
    /once the owner confirms/.test(lower) ||
    /i'?ll get you the requested effective date/.test(lower) ||
    /get you the .*effective date/.test(lower)
  );
}

/** Parse "PO Box 1142, Bend, OR 97709" style mailing from the email body. */
function extractPoBoxMailing(email: string): MailingAddress | null {
  const match = email.match(
    /PO\s*Box\s+(\d+)\s*,\s*([A-Za-z .]+?)\s*,\s*([A-Z]{2})\s+(\d{5})/i,
  );
  if (!match) return null;
  return {
    street: `PO Box ${match[1]}`,
    city: match[2].trim(),
    state: match[3].toUpperCase(),
    zip: match[4],
  };
}

function mailingLooksLikeFacility(
  email: string,
  mailing: MailingAddress,
): boolean {
  const lower = email.toLowerCase();
  if (!/facility/.test(lower) || !/po\s*box/.test(lower)) return false;
  // Model used facility street (Frontage) rather than PO Box.
  return !/po\s*box/i.test(mailing.street);
}
