# email-ams-pipeline

Local Email → extract → normalize → reconcile → AMS submit/confirm pipeline (take-home).

- Assignment: [ASSIGNMENT.md](./ASSIGNMENT.md)
- Design notes: [NOTES.md](./NOTES.md)

## Requirements

- Node 18+
- `npm install`

## Run

Two terminals from the repo root:

```bash
# terminal 1 — AMS + extract stub
npm run stub

# terminal 2 — full pipeline (one-liner)
npm start
```

`npm start` is the same as `npm run pipeline` (`tsx pipeline.ts`).

Exit code `1` is expected when any email fails (email 4 is fail-closed: effective date unsupported). Use the console summary and `out/run-report.json` for per-email outcomes.

### Expected outcomes (current inbox)

| Email | Result |
|---|---|
| 1 | CONFIRMED |
| 2 | CONFIRMED (revenue corrected to `null`) |
| 3 | CONFIRMED (mailing corrected to PO Box) |
| 4 | FAILED — request `effectiveDate` from broker |

## Optional steps

```bash
npm run extract     # inbox/*.txt → out/extract/
npm run normalize   # out/extract/ → out/normalized/
```

All commands assume the stub is running on `http://localhost:8472`.
