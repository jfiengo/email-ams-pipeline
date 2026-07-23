import { readdir, readFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const BASE_URL = process.env.AMS_BASE_URL ?? "http://localhost:8472";
const ROOT = path.dirname(fileURLToPath(import.meta.url));
const INBOX_DIR = path.join(ROOT, "inbox");
const OUT_DIR = path.join(ROOT, "out", "extract");

type ExtractResponse = {
  model: string;
  output: string;
};

export async function extractEmail(email: string): Promise<ExtractResponse> {
  const res = await fetch(`${BASE_URL}/api/v1/extract`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email }),
  });

  const text = await res.text();
  if (!res.ok) {
    throw new Error(`extract failed (${res.status}): ${text}`);
  }

  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`extract returned non-JSON: ${text}`);
  }

  if (
    typeof data !== "object" ||
    data === null ||
    typeof (data as ExtractResponse).output !== "string"
  ) {
    throw new Error(`extract response missing output: ${text}`);
  }

  return data as ExtractResponse;
}

async function main() {
  const files = (await readdir(INBOX_DIR))
    .filter((f) => f.endsWith(".txt"))
    .sort();

  if (files.length === 0) {
    throw new Error(`No .txt emails found in ${INBOX_DIR}`);
  }

  await mkdir(OUT_DIR, { recursive: true });

  console.log(`Extracting ${files.length} emails via ${BASE_URL}\n`);

  for (const file of files) {
    const emailPath = path.join(INBOX_DIR, file);
    const email = await readFile(emailPath, "utf8");
    const stem = path.basename(file, ".txt");

    process.stdout.write(`${file} ... `);

    try {
      const { model, output } = await extractEmail(email);
      const outPath = path.join(OUT_DIR, `${stem}.json`);

      await writeFile(
        outPath,
        JSON.stringify({ source: file, model, output }, null, 2) + "\n",
        "utf8",
      );

      console.log(`ok (${model}) → ${path.relative(ROOT, outPath)}`);
      console.log("--- raw output ---");
      console.log(output);
      console.log("------------------\n");
    } catch (err) {
      console.log("FAILED");
      console.error(err instanceof Error ? err.message : err);
      console.log();
    }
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
