import { describe, expect, it } from "vitest";
import { decodeCleanAttachmentAsync, decodeOfficeEvidence, normalizeEmailMessage, normalizeEmailMessageAsync, parseMimeMessage, SAFE_PDF_DOCUMENT_OPTIONS, validateAttachmentForStorage } from "./email-normalize.js";

const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

describe("bounded MIME normalization", () => {
  it("prefers authored text, strips quoted history/HTML, and bounds attachments", () => {
    const raw = Buffer.from([
      "From: sender@example.com",
      "To: support@example.com",
      "Subject: =?UTF-8?B?QnJva2VuIGxvZ2lu?=",
      "Content-Type: multipart/mixed; boundary=boundary1",
      "",
      "--boundary1",
      "Content-Type: text/html",
      "",
      "<p>Login fails</p><blockquote>old quoted issue</blockquote>",
      "--boundary1",
      "Content-Type: text/plain; name=notes.txt",
      "Content-Disposition: attachment; filename=notes.txt",
      "",
      "details",
      "--boundary1--",
      "",
    ].join("\r\n"));
    const parsed = parseMimeMessage(raw);
    expect(parsed.headers.subject).toContain("=?UTF-8?");
    expect(parsed.body).toContain("Login fails");
    expect(parsed.attachments[0]?.filename).toBe("notes.txt");
    const normalized = normalizeEmailMessage({ sender: "", recipients: [], subject: "", body: undefined, raw }, undefined, false);
    expect(normalized.subject).toContain("Broken login");
    expect(normalized.authoredContribution).toContain("Login fails");
    expect(normalized.authoredContribution).not.toContain("old quoted issue");
  });

  it("removes signatures and quoted reply lines from authored contribution", () => {
    const normalized = normalizeEmailMessage({ sender: "sender@example.com", recipients: ["support@example.com"], subject: "Update", body: "New evidence\n\n-- \nSignature\n> quoted history" });
    expect(normalized.authoredContribution).toBe("New evidence");
  });

  it("splits large provider recipient headers into bounded email addresses", () => {
    const recipients = Array.from({ length: 25 }, (_, index) =>
      `Person ${index} <person${index}@example.com>`).join(", ");
    const normalized = normalizeEmailMessage({
      sender: "sender@example.com",
      recipients: [recipients],
      subject: "Update",
      body: "Body",
    });
    expect(normalized.recipients).toHaveLength(25);
    expect(normalized.recipients).toContain("person24@example.com");
    expect(normalized.recipients.every((recipient) => recipient.length <= 320))
      .toBe(true);
  });

  it("retains delivery metadata recipients from production raw MIME", async () => {
    const normalized = await normalizeEmailMessageAsync({
      sender: "sender@example.com",
      recipients: [],
      subject: "Delivery",
      raw: Buffer.from("From: sender@example.com\r\nDelivered-To: support@example.com\r\n\r\nBody"),
    }, undefined, false);
    expect(normalized.recipients).toContain("support@example.com");
    expect(normalized.recipientRole).toBe("delivery-metadata");
  });

  it("normalizes real multipart mailparser address objects and attachments", async () => {
    const raw = Buffer.from([
      "From: sender@example.com",
      "To: other@example.com",
      "Cc: support@example.com",
      "Subject: Broken login",
      "Message-ID: <mime-fixture@example.com>",
      "Content-Type: multipart/mixed; boundary=fixture",
      "",
      "--fixture",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "Login fails for support users.",
      "--fixture",
      "Content-Type: text/plain; name=details.txt",
      "Content-Disposition: attachment; filename=details.txt",
      "",
      "Failure details",
      "--fixture",
      "Content-Type: application/json; name=payload.json",
      "Content-Disposition: attachment; filename=payload.json",
      "",
      "{\"error\":\"login\"}",
      "--fixture--",
      "",
    ].join("\r\n"));
    const normalized = await normalizeEmailMessageAsync({
      sender: "",
      recipients: [],
      subject: "",
      monitoredMailbox: "support@example.com",
      raw,
    }, undefined, false);
    expect(normalized.sender).toContain("sender@example.com");
    expect(normalized.recipients).toEqual(expect.arrayContaining([
      "other@example.com",
      "support@example.com",
    ]));
    expect(normalized.recipientRole).toBe("cc");
    expect(normalized.attachments.map((attachment) => attachment.filename)).toEqual([
      "details.txt",
      "payload.json",
    ]);
  });

  it("keeps PDF JavaScript evaluation disabled", () => {
    expect(SAFE_PDF_DOCUMENT_OPTIONS.isEvalSupported).toBe(false);
  });

  it("ignores inert Office relationships and content while rejecting macros, traversal, and encryption", async () => {
    const limits = officeLimits();
    const base = [
      ["[Content_Types].xml", "<Types/>"],
      ["word/document.xml", "<document>safe</document>"],
    ] as const;
    await expect(decodeOfficeEvidence(storedZip([
      ...base,
      ["word/_rels/document.xml.rels", '<Relationship TargetMode="External"/>'] as const,
    ]), "application/vnd.openxmlformats-officedocument.wordprocessingml.document", limits)).resolves.toContain("safe");
    await expect(decodeOfficeEvidence(storedZip([
      ["[Content_Types].xml", "<Types/>"] as const,
      ["word/document.xml", "<document><f>1+1</f></document>"] as const,
    ]), "application/vnd.openxmlformats-officedocument.wordprocessingml.document", limits)).resolves.toContain("1+1");
    const hostile = [
      [...base, ["word/vbaProject.bin", "macro"] as const],
      [...base, ["../escape.xml", "escape"] as const],
    ];
    for (const entries of hostile)
      await expect(decodeOfficeEvidence(storedZip(entries), "application/vnd.openxmlformats-officedocument.wordprocessingml.document", limits)).resolves.toBeUndefined();
    await expect(decodeOfficeEvidence(storedZip(base, new Set(["word/document.xml"])), "application/vnd.openxmlformats-officedocument.wordprocessingml.document", limits)).resolves.toBeUndefined();
  });

  it("does not spend the text budget on inert Office relationships", async () => {
    const entries = [
      ["[Content_Types].xml", "<Types/>"],
      ["word/document.xml", "<document>safe</document>"],
      ["word/_rels/document.xml.rels", "x".repeat(70)],
      ["word/other.rels", "y".repeat(70)],
    ] as const;
    await expect(decodeOfficeEvidence(storedZip(entries), "application/vnd.openxmlformats-officedocument.wordprocessingml.document", officeLimits())).resolves.toContain("safe");
  });

  it("validates Office structure from the ZIP directory instead of raw-byte text heuristics", async () => {
    const limits = officeLimits();
    const bytes = storedZip([
      ["[Content_Types].xml", "<Types/>"] as const,
      ["word/document.xml", "<document>Product requirements</document>"] as const,
      ["customXml/item1.xml", "<f>legitimate custom field</f>"] as const,
    ]);
    const attachment = normalizeEmailMessage({
      sender: "",
      recipients: [],
      subject: "",
      attachments: [{
        filename: "requirements.docx",
        mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        bytes,
      }],
    }, limits, false).attachments[0]!;

    await expect(validateAttachmentForStorage(attachment, limits)).resolves.toEqual({ supported: true });
  });

  it("extracts bounded inert text from valid PDF, DOCX, and formula-containing XLSX evidence", async () => {
    const limits = { ...officeLimits(), maxDecodedTextBytes: 512 };
    const pdf = await decodeCleanAttachmentAsync(
      normalizeEmailMessage({ sender: "", recipients: [], subject: "", body: "", attachments: [{ filename: "report.pdf", mimeType: "application/pdf", bytes: simplePdf() }] }, limits, true).attachments[0]!,
      limits,
    );
    expect(pdf.text).toContain("Hello PDF");
    await expect(decodeOfficeEvidence(storedZip([
      ["[Content_Types].xml", "<Types/>"] as const,
      ["word/document.xml", "<document><p>Safe DOCX text</p></document>"] as const,
    ]), "application/vnd.openxmlformats-officedocument.wordprocessingml.document", limits)).resolves.toContain("Safe DOCX text");
    const xlsx = await decodeOfficeEvidence(storedZip([
      ["[Content_Types].xml", "<Types/>"] as const,
      ["xl/workbook.xml", "<workbook/>"] as const,
      ["xl/sharedStrings.xml", "<sst><si><t>Shared value</t></si></sst>"] as const,
      ["xl/worksheets/sheet1.xml", "<worksheet><sheetData><row><c r=\"A1\" t=\"s\"><v>0</v></c><c r=\"B1\"><f>SUM(1,1)</f><v>2</v></c></row></sheetData></worksheet>"] as const,
    ]), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", limits);
    expect(xlsx).toContain("Shared value");
    expect(xlsx).toContain("2");
    expect(xlsx).not.toContain("SUM(1,1)");
  });
});

describe("pdf and xlsx structured extraction", () => {
  it("preserves PDF line breaks instead of flattening each page", async () => {
    const limits = { ...officeLimits(), maxDecodedTextBytes: 4_096 };
    const pdf = await decodeCleanAttachmentAsync(
      normalizeEmailMessage({ sender: "", recipients: [], subject: "", body: "", attachments: [{ filename: "report.pdf", mimeType: "application/pdf", bytes: simplePdf("BT /F1 12 Tf 72 720 Td (Line one) Tj 0 -20 Td (Line two) Tj 0 -20 Td (Line three) Tj ET") }] }, limits, true).attachments[0]!,
      limits,
    );
    expect(pdf.text).toContain("Line one\nLine two\nLine three");
  });

  it("renders worksheets as markdown tables with shared, inline, and cached formula values", async () => {
    const limits = { ...officeLimits(), maxDecodedTextBytes: 4_096 };
    const xlsx = await decodeOfficeEvidence(storedZip([
      ["[Content_Types].xml", "<Types/>"] as const,
      ["xl/workbook.xml", "<workbook/>"] as const,
      ["xl/sharedStrings.xml", "<sst><si><t>Product</t></si><si><r><t>Unit </t></r><r><t>Price</t></r></si><si><t>Sample | Express</t></si></sst>"] as const,
      ["xl/worksheets/sheet1.xml", [
        "<worksheet><sheetData>",
        "<row r=\"1\"><c r=\"A1\" t=\"s\"><v>0</v></c><c r=\"B1\" t=\"s\"><v>1</v></c><c r=\"C1\" t=\"inlineStr\"><is><t>Total</t></is></c></row>",
        "<row r=\"2\"><c r=\"A2\" t=\"s\"><v>2</v></c><c r=\"C2\"><f>B2*2</f><v>790</v></c></row>",
        "</sheetData></worksheet>",
      ].join("")] as const,
    ]), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", limits);
    expect(xlsx).toBeDefined();
    expect(xlsx).toContain("| Product | Unit Price | Total |");
    expect(xlsx).toContain("| --- | --- | --- |");
    // The gap in row 2 keeps an empty cell so columns stay aligned, the
    // formula contributes only its cached value, and pipes are escaped.
    expect(xlsx).toContain("| Sample \\| Express |  | 790 |");
    expect(xlsx).not.toContain("B2*2");
  });

  it("renders date-styled serial cells as ISO dates and times via styles.xml", async () => {
    const limits = { ...officeLimits(), maxDecodedTextBytes: 8_192 };
    const xlsx = await decodeOfficeEvidence(storedZip([
      ["[Content_Types].xml", "<Types/>"] as const,
      ["xl/workbook.xml", "<workbook/>"] as const,
      ["xl/styles.xml", [
        "<styleSheet>",
        '<numFmts count="1"><numFmt numFmtId="164" formatCode="yyyy&quot;-&quot;mm&quot;-&quot;dd"/></numFmts>',
        '<cellXfs count="5"><xf numFmtId="0"/><xf numFmtId="14" applyNumberFormat="1"/><xf numFmtId="164" applyNumberFormat="1"/><xf numFmtId="22" applyNumberFormat="1"/><xf numFmtId="20" applyNumberFormat="1"/></cellXfs>',
        "</styleSheet>",
      ].join("")] as const,
      ["xl/sharedStrings.xml", "<sst><si><t>46082</t></si></sst>"] as const,
      ["xl/worksheets/sheet1.xml", [
        "<worksheet><sheetData>",
        '<row r="1"><c r="A1" s="1"><v>46082</v></c><c r="B1" s="2"><v>45900</v></c><c r="C1" s="3"><v>46082.5</v></c><c r="D1" s="4"><v>0.75</v></c><c r="E1" s="0"><v>1234</v></c><c r="F1" s="1" t="s"><v>0</v></c></row>',
        "</sheetData></worksheet>",
      ].join("")] as const,
    ]), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", limits);
    // Builtin date (14), custom date (164), builtin datetime (22), builtin
    // time (20), unstyled number, and a shared string that must stay verbatim
    // even though its cell carries a date style.
    expect(xlsx).toContain("| 2026-03-01 | 2025-08-31 | 2026-03-01 12:00 | 18:00 | 1234 | 46082 |");
  });
});

describe("docx basic markdown extraction", () => {
  it("preserves paragraphs, headings, bold, lists, tables, and entities in a large Word document", async () => {
    const limits = { ...officeLimits(), maxDecodedTextBytes: 2 * 1024 * 1024 };
    const row = (cells: string[], bold = false) => "<w:tr>" + cells.map((value) =>
      `<w:tc><w:p><w:r>${bold ? "<w:rPr><w:b/></w:rPr>" : ""}<w:t>${value}</w:t></w:r></w:p></w:tc>`,
    ).join("") + "</w:tr>";
    const documentXml = [
      "<w:document><w:body>",
      '<w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:t>Sample™ Guide</w:t></w:r></w:p>',
      '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>1. File imports</w:t></w:r></w:p>',
      "<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Technical questions</w:t></w:r></w:p>",
      ...Array.from({ length: 230 }, (_, i) =>
        `<w:p><w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>Import &amp; validate file ${i}</w:t></w:r></w:p>`),
      "<w:tbl>",
      row(["Priority", "Area", "Question"], true),
      row(["P0", "Import", "Can users import &amp; validate?"]),
      "</w:tbl></w:body></w:document>",
    ].join("");
    const text = await decodeOfficeEvidence(storedZip([
      ["[Content_Types].xml", "<Types/>"] as const,
      ["word/document.xml", documentXml] as const,
    ]), DOCX_MIME, limits);
    expect(text).toBeDefined();
    expect(text!.split("\n").length).toBeGreaterThan(230);
    expect(text).toMatch(/^# Sample™ Guide$/mu);
    expect(text).toMatch(/^## 1\. File imports$/mu);
    expect(text).toContain("**Technical questions**");
    expect(text).toMatch(/^- Import & validate file 229$/mu);
    expect(text).toMatch(/^\| \*\*Priority\*\* \| \*\*Area\*\* \| \*\*Question\*\* \|$/mu);
    expect(text).toMatch(/^\| --- \| --- \| --- \|$/mu);
    expect(text).toMatch(/^\| P0 \| Import \| Can users import & validate\? \|$/mu);
  });

  it("honors line breaks, italics, underline, and numeric entities in WordprocessingML runs", async () => {
    const limits = { ...officeLimits(), maxDecodedTextBytes: 4_096 };
    const documentXml = [
      "<w:document><w:body>",
      '<w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>Scope</w:t></w:r></w:p>',
      '<w:p><w:r><w:rPr><w:i/></w:rPr><w:t>emphasis</w:t></w:r><w:r><w:t xml:space="preserve"> then </w:t></w:r><w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t>underlined</w:t></w:r></w:p>',
      "<w:p><w:r><w:t>AT&amp;T &#8212; carrier</w:t></w:r><w:r><w:br/><w:t>second line</w:t></w:r></w:p>",
      "</w:body></w:document>",
    ].join("");
    const text = await decodeOfficeEvidence(storedZip([
      ["[Content_Types].xml", "<Types/>"] as const,
      ["word/document.xml", documentXml] as const,
    ]), DOCX_MIME, limits);
    expect(text).toBeDefined();
    expect(text).toMatch(/^#+ Scope$/mu);
    expect(text).toContain("*emphasis* then <u>underlined</u>");
    expect(text).toContain("AT&T — carrier");
    expect(text).toMatch(/carrier\nsecond line/u);
  });
});

function officeLimits() {
  return {
    maxAttachmentBytes: 20 * 1024 * 1024,
    maxMessageBytes: 50 * 1024 * 1024,
    maxMimeParts: 50,
    maxPdfPages: 100,
    maxSpreadsheetCells: 50_000,
    maxDecodedTextBytes: 100,
  };
}

function storedZip(
  entries: ReadonlyArray<readonly [string, string]>,
  encrypted = new Set<string>(),
): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [path, value] of entries) {
    const name = Buffer.from(path, "utf8");
    const data = Buffer.from(value, "utf8");
    const crc = crc32(data);
    const flags = encrypted.has(path) ? 0x1 : 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.length + name.length + data.length;
  }
  const centralBytes = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBytes.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBytes, end]);
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1)
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function simplePdf(contentStream = "BT /F1 12 Tf 72 720 Td (Hello PDF) Tj ET"): Buffer {
  const stream = `${contentStream}\n`;
  const objects = [
    "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n",
    "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n",
    "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >> endobj\n",
    `4 0 obj << /Length ${Buffer.byteLength(stream, "latin1")} >> stream\n${stream}endstream\nendobj\n`,
    "5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\n",
  ];
  let output = "%PDF-1.4\n";
  const offsets = [0];
  for (const object of objects) {
    offsets.push(Buffer.byteLength(output, "latin1"));
    output += object;
  }
  const xrefOffset = Buffer.byteLength(output, "latin1");
  output += `xref\n0 ${offsets.length}\n0000000000 65535 f \n`;
  output += offsets.slice(1).map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("");
  output += `trailer << /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`;
  return Buffer.from(output, "latin1");
}
