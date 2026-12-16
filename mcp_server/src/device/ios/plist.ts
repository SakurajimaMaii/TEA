export type PlistValue =
  | string
  | number
  | boolean
  | Date
  | Buffer
  | PlistValue[]
  | { [key: string]: PlistValue };

export function normalizeIosUdid(raw: string): string {
  return raw.trim().replace(/-/g, "").toLowerCase();
}

export function isPlistDict(val: PlistValue | undefined): val is { [key: string]: PlistValue } {
  return (
    val !== null &&
    val !== undefined &&
    typeof val === "object" &&
    !Array.isArray(val) &&
    !(val instanceof Date) &&
    !Buffer.isBuffer(val)
  );
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) =>
      String.fromCodePoint(parseInt(hex, 16)),
    )
    .replace(/&#(\d+);/g, (_m, dec: string) =>
      String.fromCodePoint(parseInt(dec, 10)),
    )
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function encodeXmlEntities(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

class PlistXmlScanner {
  private pos = 0;

  constructor(private readonly src: string) {}

  parseDocument(): PlistValue {
    this.skipPrologAndTrivia();
    const open = this.readTag();
    if (!open || open.kind !== "open" || open.name !== "plist") {
      throw new Error("Invalid plist XML: expected <plist> root element.");
    }
    this.skipTrivia();
    const value = this.parseValue();
    this.skipTrivia();
    const close = this.readTag();
    if (!close || close.kind !== "close" || close.name !== "plist") {
      throw new Error("Invalid plist XML: expected closing </plist> tag.");
    }
    return value;
  }

  private skipPrologAndTrivia(): void {
    while (this.pos < this.src.length) {
      this.skipWhitespace();
      if (this.src.startsWith("<?", this.pos)) {
        const end = this.src.indexOf("?>", this.pos + 2);
        if (end < 0) throw new Error("Invalid plist XML: unterminated processing instruction.");
        this.pos = end + 2;
        continue;
      }
      if (this.src.startsWith("<!--", this.pos)) {
        const end = this.src.indexOf("-->", this.pos + 4);
        if (end < 0) throw new Error("Invalid plist XML: unterminated comment.");
        this.pos = end + 3;
        continue;
      }
      if (this.src.startsWith("<!DOCTYPE", this.pos)) {
        let depth = 0;
        let i = this.pos + 9;
        while (i < this.src.length) {
          const ch = this.src[i]!;
          if (ch === "[") depth++;
          else if (ch === "]") depth = Math.max(0, depth - 1);
          else if (ch === ">" && depth === 0) {
            this.pos = i + 1;
            break;
          }
          i++;
        }
        if (i >= this.src.length) {
          throw new Error("Invalid plist XML: unterminated DOCTYPE declaration.");
        }
        continue;
      }
      break;
    }
  }

  private skipTrivia(): void {
    while (this.pos < this.src.length) {
      this.skipWhitespace();
      if (this.src.startsWith("<!--", this.pos)) {
        const end = this.src.indexOf("-->", this.pos + 4);
        if (end < 0) throw new Error("Invalid plist XML: unterminated comment.");
        this.pos = end + 3;
        continue;
      }
      break;
    }
  }

  private skipWhitespace(): void {
    while (this.pos < this.src.length && /\s/.test(this.src[this.pos]!)) {
      this.pos++;
    }
  }

  private peekTag(): { kind: "open" | "close" | "self"; name: string; endPos: number } | null {
    this.skipTrivia();
    if (this.pos >= this.src.length || this.src[this.pos] !== "<") return null;
    const gt = this.src.indexOf(">", this.pos + 1);
    if (gt < 0) throw new Error("Invalid plist XML: unclosed tag.");
    const raw = this.src.slice(this.pos + 1, gt).trim();
    if (raw.startsWith("/")) {
      return { kind: "close", name: raw.slice(1).trim(), endPos: gt + 1 };
    }
    if (raw.endsWith("/")) {
      return { kind: "self", name: raw.slice(0, -1).trim().split(/\s+/)[0] ?? "", endPos: gt + 1 };
    }
    return { kind: "open", name: raw.split(/\s+/)[0] ?? "", endPos: gt + 1 };
  }

  private readTag(): { kind: "open" | "close" | "self"; name: string } | null {
    const tag = this.peekTag();
    if (!tag) return null;
    this.pos = tag.endPos;
    return { kind: tag.kind, name: tag.name };
  }

  private readTextUntilClose(tagName: string): string {
    const closeToken = `</${tagName}>`;
    const idx = this.src.indexOf(closeToken, this.pos);
    if (idx < 0) {
      throw new Error(`Invalid plist XML: expected closing </${tagName}> tag.`);
    }
    const raw = this.src.slice(this.pos, idx);
    this.pos = idx + closeToken.length;
    return raw;
  }

  private parseValue(): PlistValue {
    const tag = this.readTag();
    if (!tag || tag.kind === "close") {
      throw new Error("Invalid plist XML: unexpected end or closing tag where value expected.");
    }
    switch (tag.name) {
      case "dict": {
        if (tag.kind === "self") return {};
        const result: Record<string, PlistValue> = {};
        while (true) {
          const next = this.peekTag();
          if (!next) throw new Error("Invalid plist XML: unterminated <dict>.");
          if (next.kind === "close" && next.name === "dict") {
            this.pos = next.endPos;
            return result;
          }
          const keyTag = this.readTag();
          if (!keyTag || keyTag.name !== "key") {
            throw new Error(
              `Invalid plist XML: expected <key> inside <dict>, got <${keyTag?.name ?? "eof"}>.`,
            );
          }
          const keyName =
            keyTag.kind === "self" ? "" : decodeXmlEntities(this.readTextUntilClose("key"));
          result[keyName] = this.parseValue();
        }
      }
      case "array": {
        if (tag.kind === "self") return [];
        const items: PlistValue[] = [];
        while (true) {
          const next = this.peekTag();
          if (!next) throw new Error("Invalid plist XML: unterminated <array>.");
          if (next.kind === "close" && next.name === "array") {
            this.pos = next.endPos;
            return items;
          }
          items.push(this.parseValue());
        }
      }
      case "string":
        return tag.kind === "self" ? "" : decodeXmlEntities(this.readTextUntilClose("string"));
      case "integer": {
        if (tag.kind === "self") throw new Error("Invalid plist XML: empty <integer/>.");
        const raw = this.readTextUntilClose("integer").trim();
        if (!/^[+-]?\d+$/.test(raw)) {
          throw new Error(`Invalid plist XML: malformed <integer> value "${raw}".`);
        }
        const n = Number(raw);
        if (!Number.isFinite(n)) {
          throw new Error(`Invalid plist XML: non-finite <integer> value "${raw}".`);
        }
        return n;
      }
      case "real": {
        if (tag.kind === "self") throw new Error("Invalid plist XML: empty <real/>.");
        const raw = this.readTextUntilClose("real").trim();
        const n = Number(raw);
        if (!Number.isFinite(n)) {
          throw new Error(`Invalid plist XML: malformed <real> value "${raw}".`);
        }
        return n;
      }
      case "true":
        if (tag.kind === "open") this.readTextUntilClose("true");
        return true;
      case "false":
        if (tag.kind === "open") this.readTextUntilClose("false");
        return false;
      case "date": {
        if (tag.kind === "self") throw new Error("Invalid plist XML: empty <date/>.");
        const raw = this.readTextUntilClose("date").trim();
        const date = new Date(raw);
        if (Number.isNaN(date.getTime())) {
          throw new Error(`Invalid plist XML: malformed <date> value "${raw}".`);
        }
        return date;
      }
      case "data": {
        if (tag.kind === "self") return Buffer.alloc(0);
        return Buffer.from(this.readTextUntilClose("data").replace(/\s+/g, ""), "base64");
      }
      default:
        throw new Error(`Invalid plist XML: unsupported element <${tag.name}>.`);
    }
  }
}

export function parsePlistXml(xml: string): PlistValue {
  const cleaned = xml.charCodeAt(0) === 0xfeff ? xml.slice(1) : xml;
  return new PlistXmlScanner(cleaned).parseDocument();
}

function serializePlistNode(value: PlistValue, indent: string): string {
  if (typeof value === "string") {
    return `${indent}<string>${encodeXmlEntities(value)}</string>`;
  }
  if (typeof value === "boolean") {
    return `${indent}${value ? "<true/>" : "<false/>"}`;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error(`Cannot serialize non-finite number to plist: ${value}`);
    }
    return Number.isInteger(value)
      ? `${indent}<integer>${value}</integer>`
      : `${indent}<real>${value}</real>`;
  }
  if (value instanceof Date) {
    return `${indent}<date>${value.toISOString().replace(/\.\d{3}Z$/, "Z")}</date>`;
  }
  if (Buffer.isBuffer(value)) {
    return `${indent}<data>${value.toString("base64")}</data>`;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return `${indent}<array/>`;
    const inner = value.map((item) => serializePlistNode(item, `${indent}  `)).join("\n");
    return `${indent}<array>\n${inner}\n${indent}</array>`;
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value);
    if (entries.length === 0) return `${indent}<dict/>`;
    const inner = entries
      .map(
        ([k, v]) =>
          `${indent}  <key>${encodeXmlEntities(k)}</key>\n${serializePlistNode(v, `${indent}  `)}`,
      )
      .join("\n");
    return `${indent}<dict>\n${inner}\n${indent}</dict>`;
  }
  throw new Error(`Unsupported plist value type: ${typeof value}`);
}

export function serializePlistXml(value: PlistValue): string {
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">`,
    `<plist version="1.0">`,
    serializePlistNode(value, ""),
    `</plist>`,
    "",
  ].join("\n");
}
