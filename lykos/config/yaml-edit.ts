// The one writer of a key in a `config.yaml` a person keeps: comments, alignment and every line it does not have to
// touch stay as they are. Apart from `yaml-file.ts` because it loads `yaml` at once, which a start must not pay for.

import { isAlias, isMap, isScalar, parseDocument, stringify, type Document } from "yaml";
import { isRecord } from "../is-record.js";

export interface YamlPatchOp {
  path: readonly string[];
  value: unknown;
}

function isSimpleInlineScalar(value: unknown): value is string | number | boolean {
  if (typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value === "string") {
    return (
      value.length > 0 &&
      /^[A-Za-z0-9_./:-]+$/.test(value) &&
      !/^(true|false|null|yes|no|on|off|~)$/i.test(value)
    );
  }
  return false;
}

/** The key's own line, put before the first key of a block map, in that map's indentation. */
function insertBeforeFirstKey(text: string, at: number, line: string, lineEnding: string): string | undefined {
  const indent = text.slice(text.lastIndexOf("\n", at - 1) + 1, at);
  if (indent.trim() !== "") return undefined;
  return `${text.slice(0, at)}${line}${lineEnding}${indent}${text.slice(at)}`;
}

/**
 * `op` as an edit of the text alone, or undefined where only a rewrite of the document can say it. The caller checks
 * what comes back: YAML has more ways to write a map than the cases here.
 */
function editText(text: string, doc: Document.Parsed, op: YamlPatchOp, lineEnding: string): string | undefined {
  if (!isSimpleInlineScalar(op.value)) return undefined;
  const scalar = stringify(op.value, { schema: doc.schema }).trimEnd();
  const node = doc.getIn(op.path, true);
  if (node !== undefined) {
    if (!isScalar(node) || !node.range) return undefined;
    const [from, to] = node.range;
    if (text.slice(from, to).includes("\n")) return undefined;
    // `key:` with nothing after it: the value needs a space of its own.
    const gap = from > 0 && !/\s/.test(text[from - 1]!) && from === to ? " " : "";
    return text.slice(0, from) + gap + scalar + text.slice(to);
  }
  const line = `${stringify(op.path.at(-1)).trimEnd()}: ${scalar}`;
  const parent = op.path.length === 1 ? doc.contents : doc.getIn(op.path.slice(0, -1), true);
  if (isMap(parent) && !parent.flow) {
    const first = parent.items[0]?.key;
    return isScalar(first) && first.range ? insertBeforeFirstKey(text, first.range[0], line, lineEnding) : undefined;
  }
  if (op.path.length !== 2) return undefined;
  if (isScalar(parent) && parent.range && parent.range[0] === parent.range[1]) {
    // `section:` with nothing under it. A comment may follow on its line.
    const end = text.indexOf("\n", parent.range[0]);
    const head = (end === -1 ? text : text.slice(0, end)).replace(/\r$/, "");
    return `${head}${lineEnding}  ${line}${end === -1 ? lineEnding : `${lineEnding}${text.slice(end + 1)}`}`;
  }
  if (parent === undefined && (doc.contents === null || (isMap(doc.contents) && !doc.contents.flow))) {
    const gap = text.length === 0 ? "" : text.endsWith("\n") ? lineEnding : lineEnding + lineEnding;
    return `${text}${gap}${stringify(op.path[0]).trimEnd()}:${lineEnding}  ${line}${lineEnding}`;
  }
  return undefined;
}

/** The edit through the document. It lays the whole file out again. */
function editDocument(doc: Document.Parsed, op: YamlPatchOp, lineEnding: string): string {
  // Editing through an alias must not change its anchor or other references.
  for (let depth = 1; depth < op.path.length; depth++) {
    const parentPath = op.path.slice(0, depth);
    const parent = doc.getIn(parentPath, true);
    if (isAlias(parent)) {
      const resolved = parentPath.reduce<unknown>((value, key) => isRecord(value) ? value[key] : undefined, doc.toJS());
      doc.setIn(parentPath, doc.createNode(isRecord(resolved) ? resolved : {}));
    } else if (isScalar(parent) && parent.value === null && op.value !== undefined) {
      doc.setIn(parentPath, doc.createNode({}));
    }
  }
  if (op.value === undefined) doc.deleteIn(op.path);
  else doc.setIn(op.path, op.value);
  return doc.toString().replace(/\n/g, lineEnding);
}

/**
 * Set or delete (`value: undefined`) each path in raw `config.yaml` text, keeping comments and untouched lines.
 * Throws when the text is not YAML to begin with.
 */
export function applyConfigYamlOps(rawText: string, ops: readonly YamlPatchOp[]): string {
  let text = rawText;
  const lineEnding = rawText.includes("\r\n") ? "\r\n" : "\n";
  for (const op of ops) {
    const doc = parseDocument(text);
    if (doc.errors.length > 0) throw doc.errors[0];
    const edited = editText(text, doc, op, lineEnding);
    const check = edited === undefined ? undefined : parseDocument(edited);
    text = check !== undefined && check.errors.length === 0 && check.getIn(op.path) === op.value
      ? edited!
      : editDocument(doc, op, lineEnding);
  }
  return text;
}
