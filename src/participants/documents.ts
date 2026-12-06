/** Rules for files attached to a participant record: what may be stored, how it is named and how it is handed back. */

/** Hard ceiling per file. Enforced while the upload streams in, so a larger file is never held in memory. */
export const MAX_DOCUMENT_BYTES = 10 * 1024 * 1024;
export const MAX_DOCUMENT_NAME_LENGTH = 120;

type Kind = "pdf" | "png" | "jpeg" | "webp" | "ole" | "docx" | "xlsx" | "text";
interface AllowedType { contentType: string; kind: Kind; aliases: string[] }

/** Keyed by file extension. The stored content type always comes from this table, never from what the browser declared. */
const allowedTypes: Record<string, AllowedType> = {
  pdf: { contentType: "application/pdf", kind: "pdf", aliases: ["application/x-pdf"] },
  png: { contentType: "image/png", kind: "png", aliases: [] },
  jpg: { contentType: "image/jpeg", kind: "jpeg", aliases: ["image/jpg", "image/pjpeg"] },
  jpeg: { contentType: "image/jpeg", kind: "jpeg", aliases: ["image/jpg", "image/pjpeg"] },
  webp: { contentType: "image/webp", kind: "webp", aliases: [] },
  txt: { contentType: "text/plain", kind: "text", aliases: [] },
  csv: { contentType: "text/csv", kind: "text", aliases: ["text/plain", "application/csv", "application/vnd.ms-excel"] },
  doc: { contentType: "application/msword", kind: "ole", aliases: [] },
  docx: { contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", kind: "docx", aliases: [] },
  xls: { contentType: "application/vnd.ms-excel", kind: "ole", aliases: [] },
  xlsx: { contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", kind: "xlsx", aliases: [] },
};
export const allowedDocumentExtensions = Object.keys(allowedTypes);
/** Browsers that do not recognise a file send one of these; the extension and the bytes then decide. */
const unknownDeclared = new Set(["", "application/octet-stream", "binary/octet-stream"]);

const startsWith = (content: Buffer, bytes: number[], offset = 0) => content.length >= offset + bytes.length && bytes.every((byte, index) => content[offset + index] === byte);

/** Plain text has no signature, so it is accepted only when nothing in it looks binary. UTF-16 with a byte-order mark (Excel "Unicode text") is allowed. */
function looksLikeText(content: Buffer) {
  if (startsWith(content, [0xff, 0xfe]) || startsWith(content, [0xfe, 0xff])) return content.length % 2 === 0;
  for (const byte of content) if (byte < 0x09 || (byte > 0x0d && byte < 0x20 && byte !== 0x1b)) return false;
  return true;
}

function matchesSignature(kind: Kind, content: Buffer) {
  switch (kind) {
    case "pdf": return startsWith(content, [0x25, 0x50, 0x44, 0x46, 0x2d]); // %PDF-
    case "png": return startsWith(content, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    case "jpeg": return startsWith(content, [0xff, 0xd8, 0xff]);
    case "webp": return startsWith(content, [0x52, 0x49, 0x46, 0x46]) && startsWith(content, [0x57, 0x45, 0x42, 0x50], 8); // RIFF....WEBP
    case "ole": return startsWith(content, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]); // legacy Word / Excel container
    // Office Open XML is a zip whose entry names are stored uncompressed: require the package manifest and the right part folder.
    case "docx": return startsWith(content, [0x50, 0x4b, 0x03, 0x04]) && content.includes("[Content_Types].xml") && content.includes("word/");
    case "xlsx": return startsWith(content, [0x50, 0x4b, 0x03, 0x04]) && content.includes("[Content_Types].xml") && content.includes("xl/");
    case "text": return looksLikeText(content);
  }
}

export type DocumentTypeResult = { ok: true; contentType: string } | { ok: false; reason: "unsupported_type" | "content_mismatch" };

/**
 * Decides whether a file may be stored and under which content type.
 * The extension picks the type, the declared type must agree with it (or be unknown), and the bytes must carry that format's signature.
 */
export function resolveDocumentType(fileName: string, declared: string | undefined, content: Buffer): DocumentTypeResult {
  const extension = /\.([A-Za-z0-9]{1,5})$/.exec(fileName)?.[1]?.toLowerCase();
  const allowed = extension ? allowedTypes[extension] : undefined;
  if (!allowed) return { ok: false, reason: "unsupported_type" };
  const claimed = (declared ?? "").split(";")[0]!.trim().toLowerCase();
  if (!unknownDeclared.has(claimed) && claimed !== allowed.contentType && !allowed.aliases.includes(claimed)) return { ok: false, reason: "unsupported_type" };
  if (!matchesSignature(allowed.kind, content)) return { ok: false, reason: "content_mismatch" };
  return { ok: true, contentType: allowed.contentType };
}

/**
 * A safe display and download name: no path, no control or reserved characters, no leading dots, bounded length (the extension is kept).
 * Returns `undefined` when nothing usable is left.
 */
export function sanitiseFileName(raw: string): string | undefined {
  const base = raw.normalize("NFC").split(/[\\/]/).pop() ?? "";
  const cleaned = base.replace(/[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/g, "").replace(/[<>:"|?*]/g, "_").replace(/\s+/g, " ").trim().replace(/^\.+/, "").replace(/[. ]+$/, "");
  if (!cleaned) return undefined;
  if (cleaned.length <= MAX_DOCUMENT_NAME_LENGTH) return cleaned;
  const extension = /\.[A-Za-z0-9]{1,5}$/.exec(cleaned)?.[0] ?? "";
  return `${cleaned.slice(0, MAX_DOCUMENT_NAME_LENGTH - extension.length).trimEnd()}${extension}`;
}

/** `Content-Disposition` for a download: always an attachment, with an ASCII fallback and an RFC 5987 encoded UTF-8 name. Nothing from the stored name reaches the header unescaped. */
export function attachmentDisposition(name: string) {
  const fallback = name.replace(/[^A-Za-z0-9._ -]/g, "_").replace(/^[. ]+/, "") || "document";
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}
