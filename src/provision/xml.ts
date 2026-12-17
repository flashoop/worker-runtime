// A small, strict XML reader for the EC2 API's answers: elements and text only (attributes are
// skipped, no entities beyond the five predefined and numeric ones). Anything malformed throws.

export type XmlNode = { name: string; children: XmlNode[]; text: string };

const MAX_XML = 8 * 1024 * 1024;
const TOKEN =
  /<!\[CDATA\[([\s\S]*?)\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE[^>]*>|<(\/?)([A-Za-z_][\w.:-]*)((?:\s+[^\s=/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/gy;
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function decode(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-z]+);/g, (whole, body: string) => {
    if (body.startsWith("#x")) return String.fromCodePoint(Number.parseInt(body.slice(2), 16));
    if (body.startsWith("#")) return String.fromCodePoint(Number.parseInt(body.slice(1), 10));
    const named = ENTITIES[body];
    if (named === undefined) throw new Error(`XML: unknown entity ${whole}`);
    return named;
  });
}

/** Parses a document into a tree under a synthetic root named "#document". */
export function parseXml(xml: string): XmlNode {
  if (xml.length > MAX_XML) throw new Error("XML: document too large");
  const root: XmlNode = { name: "#document", children: [], text: "" };
  const stack: XmlNode[] = [root];
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < xml.length) {
    const at = TOKEN.lastIndex;
    const m = TOKEN.exec(xml);
    if (!m) throw new Error(`XML: unexpected input at ${at}`);
    const top = stack[stack.length - 1] as XmlNode;
    const [, cdata, closing, name, , selfClosing, text] = m;
    if (cdata !== undefined) top.text += cdata;
    else if (text !== undefined) top.text += decode(text);
    else if (name !== undefined) {
      if (closing) {
        if (top.name !== name || stack.length === 1) throw new Error(`XML: unexpected </${name}>`);
        stack.pop();
      } else {
        const node: XmlNode = { name, children: [], text: "" };
        top.children.push(node);
        if (!selfClosing) stack.push(node);
      }
    }
  }
  if (stack.length !== 1) throw new Error("XML: unclosed element");
  return root;
}

/** The first child element with this name. */
export const child = (node: XmlNode | undefined, name: string) =>
  node?.children.find((c) => c.name === name);

/** Follows a path of child element names. */
export const path = (node: XmlNode | undefined, ...names: string[]) =>
  names.reduce<XmlNode | undefined>((n, name) => child(n, name), node);

/** The trimmed text of the element at this path, or "" if there is none. */
export const textAt = (node: XmlNode | undefined, ...names: string[]) =>
  (path(node, ...names)?.text ?? "").trim();

/** The `<item>` children of the element at this path (EC2's way of writing lists). */
export const items = (node: XmlNode | undefined, ...names: string[]) =>
  (path(node, ...names)?.children ?? []).filter((c) => c.name === "item");
