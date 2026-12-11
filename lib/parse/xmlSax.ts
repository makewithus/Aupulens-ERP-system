/**
 * Streaming SAX XML parser (§65.4, MIG-04). Pure, no dependencies: feed decoded text in chunks of any size with
 * `write`, then `end`. Decodes the five XML entities and numeric character references (`&amp;` → `&`), passes
 * CDATA through as text, skips comments, processing instructions and DOCTYPE, and refuses mismatched or unclosed
 * tags. Memory is bounded by the largest single token, never the document.
 * shortcut: a DOCTYPE with an internal subset (`[...]`) is not supported; Tally and the other sources never send one.
 */

export interface SaxHandler {
  open(name: string, attrs: Record<string, string>): void;
  close(name: string): void;
  text(text: string): void;
}

export class XmlParseError extends Error {
  constructor(message: string) {
    super(`Invalid XML: ${message}`);
    this.name = "XmlParseError";
  }
}

const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const ENTITY_RE = /&(#[xX][0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g;
const ATTR_RE = /([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

export function decodeXmlEntities(text: string): string {
  if (!text.includes("&")) return text;
  return text.replace(ENTITY_RE, (_, e: string) => {
    if (e[0] !== "#") return NAMED[e];
    const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return code <= 0x10ffff ? String.fromCodePoint(code) : _;
  });
}

// The longest token opener we must see whole before deciding what follows "<".
const OPENER_LEN = "<![CDATA[".length;

export class SaxParser {
  private buf = "";
  private readonly stack: string[] = [];

  constructor(private readonly h: SaxHandler) {}

  write(chunk: string): void {
    this.buf += chunk;
    this.drain(false);
  }

  end(): void {
    this.drain(true);
    if (this.buf.trim()) throw new XmlParseError("unexpected end of document");
    if (this.stack.length) throw new XmlParseError(`<${this.stack[this.stack.length - 1]}> is not closed`);
  }

  private drain(final: boolean): void {
    const s = this.buf;
    let i = 0;
    while (i < s.length) {
      const lt = s.indexOf("<", i);
      if (lt === -1) {
        if (final) { this.emitText(s.slice(i)); i = s.length; }
        break;
      }
      if (!final && s.length - lt < OPENER_LEN) break;
      let end: number;
      if (s.startsWith("<!--", lt)) {
        end = s.indexOf("-->", lt + 4);
        if (end === -1) break;
        this.emitText(s.slice(i, lt));
        i = end + 3;
      } else if (s.startsWith("<![CDATA[", lt)) {
        end = s.indexOf("]]>", lt + 9);
        if (end === -1) break;
        this.emitText(s.slice(i, lt));
        if (this.stack.length) this.h.text(s.slice(lt + 9, end));
        i = end + 3;
      } else if (s.startsWith("<?", lt)) {
        end = s.indexOf("?>", lt + 2);
        if (end === -1) break;
        this.emitText(s.slice(i, lt));
        i = end + 2;
      } else if (s.startsWith("<!", lt)) {
        end = s.indexOf(">", lt + 2);
        if (end === -1) break;
        this.emitText(s.slice(i, lt));
        i = end + 1;
      } else {
        end = tagEnd(s, lt + 1);
        if (end === -1) break;
        this.emitText(s.slice(i, lt));
        this.tag(s.slice(lt + 1, end));
        i = end + 1;
      }
    }
    this.buf = s.slice(i);
  }

  private emitText(raw: string): void {
    if (!raw) return;
    if (!this.stack.length) {
      if (raw.trim()) throw new XmlParseError("text outside the root element");
      return;
    }
    this.h.text(decodeXmlEntities(raw));
  }

  private tag(body: string): void {
    if (body[0] === "/") {
      const name = body.slice(1).trim();
      const open = this.stack.pop();
      if (open !== name) throw new XmlParseError(`</${name}> closes <${open ?? "nothing"}>`);
      this.h.close(name);
      return;
    }
    const selfClosing = body.endsWith("/");
    const inner = selfClosing ? body.slice(0, -1) : body;
    const nameMatch = inner.match(/^\s*([^\s/>]+)/);
    if (!nameMatch) throw new XmlParseError(`empty tag <${body}>`);
    const name = nameMatch[1];
    const attrs: Record<string, string> = {};
    ATTR_RE.lastIndex = nameMatch[0].length;
    for (let m = ATTR_RE.exec(inner); m; m = ATTR_RE.exec(inner)) attrs[m[1]] = decodeXmlEntities(m[2] ?? m[3] ?? "");
    this.stack.push(name);
    this.h.open(name, attrs);
    if (selfClosing) {
      this.stack.pop();
      this.h.close(name);
    }
  }
}

/** Index of the ">" that ends a tag starting at `from`, skipping quoted attribute values; -1 if not yet read. */
function tagEnd(s: string, from: number): number {
  let quote = "";
  for (let i = from; i < s.length; i++) {
    const ch = s[i];
    if (quote) { if (ch === quote) quote = ""; }
    else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === ">") return i;
  }
  return -1;
}
