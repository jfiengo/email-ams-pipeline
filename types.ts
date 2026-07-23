export type MailingAddress = {
  street: string;
  city: string;
  state: string;
  zip: string;
};

export type LineOfBusiness =
  | "general_liability"
  | "commercial_property"
  | "workers_compensation"
  | "commercial_auto"
  | "bop";

export type AmsRecord = {
  insuredName: string;
  dba: string | null;
  mailingAddress: MailingAddress;
  lineOfBusiness: LineOfBusiness;
  effectiveDate: string;
  annualRevenue: number | null;
  contactEmail: string;
};

export const LINES_OF_BUSINESS: readonly LineOfBusiness[] = [
  "general_liability",
  "commercial_property",
  "workers_compensation",
  "commercial_auto",
  "bop",
] as const;

export const USPS_STATES = new Set(
  "AL AK AZ AR CA CO CT DE FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY DC".split(
    " ",
  ),
);

export type IssueCode =
  | "corrected_from_source"
  | "unsupported_by_source"
  | "local_validation"
  | "ams_validation"
  | "ams_unconfirmed"
  | "pipeline_error";

export type IssueAction =
  | "none"
  | "request_from_broker"
  | "fix_payload"
  | "retry_or_inspect";

export type Issue = {
  field: string;
  code: IssueCode;
  message: string;
  action?: IssueAction;
  /** True when AMS-required info isn't supported by the source email. */
  missing?: boolean;
};

export const BLOCKING_ISSUE_CODES: ReadonlySet<IssueCode> = new Set([
  "unsupported_by_source",
  "local_validation",
  "ams_validation",
  "ams_unconfirmed",
  "pipeline_error",
]);

export function isBlockingIssue(issue: Issue): boolean {
  return issue.missing === true || BLOCKING_ISSUE_CODES.has(issue.code);
}

export type EmailOutcome = {
  source: string;
  status: "confirmed" | "failed";
  recordId?: string;
  issues: Issue[];
  missingFields: string[];
  ams?: {
    reason: string;
    lastStatus?: number;
    attemptCount: number;
    recentAttempts: Array<{
      attempt: number;
      status?: number;
      outcome: string;
      detail?: string;
    }>;
  };
};

export type RunReport = {
  ranAt: string;
  baseUrl: string;
  outcomes: EmailOutcome[];
};
