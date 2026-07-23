import { readdir, readFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  AmsRecord,
  LineOfBusiness,
  LINES_OF_BUSINESS,
  MailingAddress,
  USPS_STATES,
} from "./types.js";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const EXTRACT_DIR = path.join(ROOT, "out", "extract");
const OUT_DIR = path.join(ROOT, "out", "normalized");

/** Common state name / abbreviation → USPS code */
const STATE_ALIASES: Record<string, string> = {
  alabama: "AL",
  alaska: "AK",
  arizona: "AZ",
  arkansas: "AR",
  california: "CA",
  colorado: "CO",
  connecticut: "CT",
  delaware: "DE",
  florida: "FL",
  georgia: "GA",
  hawaii: "HI",
  idaho: "ID",
  illinois: "IL",
  indiana: "IN",
  iowa: "IA",
  kansas: "KS",
  kentucky: "KY",
  louisiana: "LA",
  maine: "ME",
  maryland: "MD",
  massachusetts: "MA",
  michigan: "MI",
  minnesota: "MN",
  mississippi: "MS",
  missouri: "MO",
  montana: "MT",
  nebraska: "NE",
  nevada: "NV",
  "new hampshire": "NH",
  "new jersey": "NJ",
  "new mexico": "NM",
  "new york": "NY",
  "north carolina": "NC",
  "north dakota": "ND",
  ohio: "OH",
  oklahoma: "OK",
  oregon: "OR",
  pennsylvania: "PA",
  "rhode island": "RI",
  "south carolina": "SC",
  "south dakota": "SD",
  tennessee: "TN",
  texas: "TX",
  tex: "TX",
  utah: "UT",
  vermont: "VT",
  virginia: "VA",
  washington: "WA",
  "west virginia": "WV",
  wisconsin: "WI",
  wyoming: "WY",
  "district of columbia": "DC",
};

const LOB_ALIASES: Record<string, LineOfBusiness> = {
  general_liability: "general_liability",
  gl: "general_liability",
  commercial_property: "commercial_property",
  property: "commercial_property",
  workers_compensation: "workers_compensation",
  workers_comp: "workers_compensation",
  work_comp: "workers_compensation",
  wc: "workers_compensation",
  commercial_auto: "commercial_auto",
  auto: "commercial_auto",
  bop: "bop",
  business_owners: "bop",
  business_owners_policy: "bop",
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function trimString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** Recover JSON from model text (markdown fences or bare object). */
export function parseModelOutput(output: string): unknown {
  const text = output.trim();
  if (!text) {
    throw new Error("model output is empty");
  }

  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced?.[1]?.trim() ?? text;

  try {
    return JSON.parse(candidate);
  } catch {
    // fall through — try first {...} substring
  }

  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end <= start) {
    throw new Error("could not find JSON object in model output");
  }

  try {
    return JSON.parse(candidate.slice(start, end + 1));
  } catch (err) {
    throw new Error(
      `failed to parse JSON from model output: ${err instanceof Error ? err.message : err}`,
    );
  }
}

function normalizeState(value: unknown): string {
  const raw = trimString(value);
  if (!raw) return "";

  const cleaned = raw.replace(/[.,]/g, "").trim();
  if (cleaned.length === 2) {
    return cleaned.toUpperCase();
  }

  const key = cleaned.toLowerCase();
  return STATE_ALIASES[key] ?? cleaned.toUpperCase();
}

function normalizeLineOfBusiness(value: unknown): string {
  const raw = trimString(value);
  if (!raw) return "";

  const key = raw
    .toLowerCase()
    .replace(/[/\-]+/g, " ")
    .replace(/\s+/g, "_")
    .replace(/_+/g, "_");

  return LOB_ALIASES[key] ?? key;
}

function normalizeEffectiveDate(value: unknown): string {
  const raw = trimString(value);
  if (!raw) return "";

  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    return raw;
  }

  const mdy = raw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/);
  if (!mdy) return raw;

  const month = Number(mdy[1]);
  const day = Number(mdy[2]);
  let year = Number(mdy[3]);
  if (mdy[3].length === 2) {
    year += 2000;
  }

  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return raw;
  }

  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function normalizeAnnualRevenue(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }

  const raw = trimString(value);
  if (!raw) return null;

  const lower = raw.toLowerCase().replace(/[$,\s]/g, "");
  const match = lower.match(/^([\d.]+)([kmb])?$/i);
  if (!match) {
    const asNum = Number(lower);
    return Number.isFinite(asNum) ? asNum : null;
  }

  let amount = Number(match[1]);
  if (!Number.isFinite(amount)) return null;

  const suffix = match[2]?.toLowerCase();
  if (suffix === "k") amount *= 1_000;
  else if (suffix === "m") amount *= 1_000_000;
  else if (suffix === "b") amount *= 1_000_000_000;

  return amount;
}

function normalizeZip(value: unknown): string {
  const raw = trimString(value);
  if (!raw) return "";
  const digits = raw.replace(/\D/g, "");
  if (digits.length >= 5) return digits.slice(0, 5);
  return raw;
}

function normalizeMailingAddress(value: unknown): MailingAddress {
  const obj = asRecord(value) ?? {};
  return {
    street: trimString(obj.street) ?? "",
    city: trimString(obj.city) ?? "",
    state: normalizeState(obj.state),
    zip: normalizeZip(obj.zip),
  };
}

export function normalizeRecord(raw: unknown): AmsRecord {
  const obj = asRecord(raw);
  if (!obj) {
    throw new Error("normalized payload must be a JSON object");
  }

  const dbaRaw = obj.dba;
  let dba: string | null;
  if (dbaRaw === null || dbaRaw === undefined) {
    dba = null;
  } else if (typeof dbaRaw === "string") {
    const trimmed = dbaRaw.trim();
    dba = trimmed.length > 0 ? trimmed : null;
  } else {
    dba = String(dbaRaw);
  }

  return {
    insuredName: trimString(obj.insuredName) ?? "",
    dba,
    mailingAddress: normalizeMailingAddress(obj.mailingAddress),
    lineOfBusiness: normalizeLineOfBusiness(
      obj.lineOfBusiness,
    ) as LineOfBusiness,
    effectiveDate: normalizeEffectiveDate(obj.effectiveDate),
    annualRevenue: normalizeAnnualRevenue(obj.annualRevenue),
    contactEmail: trimString(obj.contactEmail) ?? "",
  };
}

export function validateRecord(record: AmsRecord): string[] {
  const errors: string[] = [];
  const nonEmpty = (v: string) => v.trim().length > 0;

  if (!nonEmpty(record.insuredName)) {
    errors.push("insuredName: required non-empty string");
  }
  if (record.dba !== null && typeof record.dba !== "string") {
    errors.push("dba: must be string or null");
  }

  const addr = record.mailingAddress;
  if (!addr || typeof addr !== "object") {
    errors.push("mailingAddress: required object {street, city, state, zip}");
  } else {
    if (!nonEmpty(addr.street)) {
      errors.push("mailingAddress.street: required non-empty string");
    }
    if (!nonEmpty(addr.city)) {
      errors.push("mailingAddress.city: required non-empty string");
    }
    if (!nonEmpty(addr.state) || !USPS_STATES.has(addr.state)) {
      errors.push('mailingAddress.state: required 2-letter USPS code (e.g. "TX")');
    }
    if (!nonEmpty(addr.zip) || !/^\d{5}$/.test(addr.zip)) {
      errors.push("mailingAddress.zip: required 5-digit string");
    }
  }

  if (
    !nonEmpty(record.lineOfBusiness) ||
    !LINES_OF_BUSINESS.includes(record.lineOfBusiness)
  ) {
    errors.push(
      `lineOfBusiness: must be one of ${LINES_OF_BUSINESS.join(", ")}`,
    );
  }

  if (
    !nonEmpty(record.effectiveDate) ||
    !/^\d{4}-\d{2}-\d{2}$/.test(record.effectiveDate)
  ) {
    errors.push("effectiveDate: required ISO date string YYYY-MM-DD");
  }

  if (record.annualRevenue !== null && typeof record.annualRevenue !== "number") {
    errors.push("annualRevenue: must be a number (USD) or null if unknown");
  }

  if (
    !nonEmpty(record.contactEmail) ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(record.contactEmail)
  ) {
    errors.push("contactEmail: required valid email address");
  }

  return errors;
}

type ExtractArtifact = {
  source: string;
  model?: string;
  output: string;
};

async function main() {
  let files: string[];
  try {
    files = (await readdir(EXTRACT_DIR))
      .filter((f) => f.endsWith(".json"))
      .sort();
  } catch {
    throw new Error(
      `No extract outputs found in ${EXTRACT_DIR}. Run npm run extract first.`,
    );
  }

  if (files.length === 0) {
    throw new Error(
      `No extract outputs found in ${EXTRACT_DIR}. Run npm run extract first.`,
    );
  }

  await mkdir(OUT_DIR, { recursive: true });

  console.log(`Normalizing ${files.length} extract outputs\n`);

  let hardFailures = 0;

  for (const file of files) {
    const extractPath = path.join(EXTRACT_DIR, file);
    const stem = path.basename(file, ".json");
    process.stdout.write(`${file} ... `);

    try {
      const artifact = JSON.parse(
        await readFile(extractPath, "utf8"),
      ) as ExtractArtifact;

      if (typeof artifact.output !== "string") {
        throw new Error("extract artifact missing string output");
      }

      const parsed = parseModelOutput(artifact.output);
      const record = normalizeRecord(parsed);
      const errors = validateRecord(record);

      const outPath = path.join(OUT_DIR, `${stem}.json`);
      const payload: {
        source: string;
        record: AmsRecord;
        errors?: string[];
      } = {
        source: artifact.source ?? file,
        record,
      };
      if (errors.length > 0) {
        payload.errors = errors;
      }

      await writeFile(outPath, JSON.stringify(payload, null, 2) + "\n", "utf8");

      if (errors.length > 0) {
        console.log(`INVALID → ${path.relative(ROOT, outPath)}`);
        for (const err of errors) {
          console.log(`  - ${err}`);
        }
      } else {
        console.log(`ok → ${path.relative(ROOT, outPath)}`);
      }
      console.log(JSON.stringify(record, null, 2));
      console.log();
    } catch (err) {
      hardFailures += 1;
      console.log("FAILED");
      console.error(err instanceof Error ? err.message : err);
      console.log();
    }
  }

  if (hardFailures > 0) {
    process.exit(1);
  }
}

const isMain =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
