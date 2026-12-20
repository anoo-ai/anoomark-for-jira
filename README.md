# AnooMark Label Control for Jira

Preview, check and approve printer labels inside Jira. A Forge app built on
the open-source [AnooMark](https://github.com/anoo-ai/anoomark) label engine,
compiled to WebAssembly so it runs inside the Forge function: label data never
leaves Atlassian.

Built for Atlassian Codegeist 2026, Apps for Specialized Industries ([Devpost entry](https://devpost.com/software/anoomark-label-control)). The engine itself is [anoo-ai/anoomark](https://github.com/anoo-ai/anoomark).

## What it does

- **Label review panel** on every Jira work item. Attach a label as ZPL
  (`.zpl`), or as an AnooMark template (`.json`) with its field values
  (`.data.json`). The panel shows a true-to-scale preview next to the approved
  version, and runs AnooMark's preflight check: every barcode is read back
  from the rendered dots by an independent decoder, and quiet zones, label
  edges, bar widths and GS1 data are checked.
- **Date rules**: the dates people read on the label are compared with the
  dates in the barcodes (GS1 AIs 11 to 17, GS1-128, Data Matrix and GS1
  Digital Link QR). `06/05/2027` next to a barcode holding 6 May is flagged,
  because a US reader sees 5 June.
- **What changed**: barcode data by GS1 AI, printed text and size, against
  the approved version. A use-by date that moves while the lot stays the
  same is an error.
- **Four-eyes approval**: the person who attached a version cannot approve
  it. Approving despite errors needs an explicit override and a note.
  Approvals are bound to the SHA-256 of the exact label.
- **Workflow validator** "AnooMark labels approved": blocks a transition
  (for example *Approve for print*) until every label on the work item is
  approved in its current version.
- **Label registry** project page: the approved version of every label,
  and a hash-chained audit log that shows when a record was changed or
  removed.
- **Rovo agent "AnooMark Label Engineer"**: explains findings in plain
  language, ranks them by risk and gives the fix. It never approves.
  Its actions (`review-labels`, `check-zpl`, `decode-gs1`) are also exposed
  as MCP tools.

## Try it

1. Open any work item, find the **Label review** panel (or add it from the
   apps button) and click **Try it with a sample label change**.
2. The sample is a change to an infant formula case label. It comes back
   **Blocked**: the GS1-128 is too wide for the label and will not scan,
   the use-by date reads 06/05/2027, the barcode's expiry moved from
   5 June to 6 May for the same lot, and the GS1 Digital Link QR the
   approved version has is missing.
3. Ask Rovo: *"@AnooMark Label Engineer review the labels on this work item"*.
4. Click **Fix it for me**. AnooMark attaches a corrected version (date back
   to 05 JUN 2027, barcode narrowed, QR put back) and checks it again. You
   asked for the fix, so you cannot approve it (four-eyes rule).
5. Sign in as a second user who can transition the work item (a private
   window works), add a note and click **Approve**.
6. Open **Label registry** in the project sidebar to see version 2 and the
   audit log; **Check the audit chain now** recomputes every record's hash.

To gate a workflow: Project settings > Workflows > edit a transition >
Validators > Add > **AnooMark labels approved**.

## Build

```bash
npm install
npm run build      # Custom UI pages
npm test           # end-to-end test with in-memory Jira and storage
forge deploy
forge install
```

The engine is `src/engine/wasm-b64.js`, built from
[`engine/`](engine/) (a small Rust crate over AnooMark's public crates):

```bash
cd engine && cargo build --release --target wasm32-wasip1
node ../scripts/embed-wasm.mjs
```

## License

AGPL-3.0-only, like AnooMark's engine. Copyright (c) 2026 ANOO Intelligence, LLC.
