/**
 * The `@path` mentions a prompt names, and the images among them as image input: shared by `lykos run`'s brief and
 * the interactive prompt, so a domain module never reaches into `cli/` for them.
 */
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { formatDimensionNote, resizeImage } from "@lykos/coding-agent";
import { resolvePathRulesAndContext } from "../gate/approval.js";
import type { ImageAttachment } from "./session.js";
import { resolveEditPath } from "../tools/edit.js";
import { confinedPathVerdict } from "../tools/workspace-confine.js";

/**
 * T268: the `@path` mentions written inside a prompt, in order, without the `@`. A mention starts the prompt or
 * follows whitespace, so `me@example.com` is not one; `@"a b.md"` names a path with a space.
 */
export function promptMentions(message: string): string[] {
  const out: string[] = [];
  for (const m of message.matchAll(/(?:^|\s)@("[^"]+"|'[^']+'|\S+)/g)) out.push(stripQuotes(m[1]!));
  return out;
}

export function stripQuotes(path: string): string {
  if (path.length > 1 && ((path.startsWith('"') && path.endsWith('"')) || (path.startsWith("'") && path.endsWith("'")))) {
    return path.slice(1, -1);
  }
  return path;
}

/**
 * The images an interactive prompt's `@path` mentions name, as image input: the prompt keeps its text, and a mention
 * that is not an image stays a path for the model to read. A mention the path rules refuse, or an image that cannot
 * be read, is a problem to show the person, never a silent drop.
 */
export async function mentionedImages(message: string, cwd: string): Promise<{ images: ImageAttachment[]; problems: string[] }> {
  const images: ImageAttachment[] = [];
  const problems: string[] = [];
  const mentions = promptMentions(message).map((m) => trimMention(m, cwd));
  if (mentions.length === 0) return { images, problems };
  const pathRules = await resolvePathRulesAndContext(cwd);
  const seen = new Set<string>();
  for (const rel of mentions) {
    const abs = resolveEditPath(rel, cwd);
    if (seen.has(abs) || !existsSync(abs)) continue;
    seen.add(abs);
    const { verdict } = confinedPathVerdict(rel, cwd, "read", pathRules.rules, pathRules.ctx);
    if (verdict.decision !== "allow") continue; // the model asks through a tool, where the person can answer
    let image: Awaited<ReturnType<typeof readImage>>;
    try {
      image = await readImage(abs);
    } catch (err) {
      problems.push(`@${rel} was not attached: ${readFailure(err)}`);
      continue;
    }
    if (image === undefined) continue;
    if ("error" in image) problems.push(`@${rel} was not attached: ${image.error}`);
    else images.push(image.image);
  }
  return { images, problems };
}

export function readFailure(err: unknown): string {
  return (err as NodeJS.ErrnoException).code === "ENOENT" ? "no such file" : String((err as Error).message ?? err);
}

/** A mention's path without the punctuation a sentence puts after it (`@a.ts,`), unless that is part of a real name. */
export function trimMention(mention: string, cwd: string): string {
  const trimmed = mention.replace(/[.,;:!?)\]}'"]+$/, "");
  return trimmed.length === 0 || trimmed === mention || existsSync(resolveEditPath(mention, cwd)) ? mention : trimmed;
}

/** The image formats a model takes inline, by their leading bytes: Engine's own set (`utils/mime.js`) without BMP. */
function imageMimeType(head: Uint8Array): string | undefined {
  const starts = (sig: readonly number[], at = 0): boolean => sig.every((b, i) => head[at + i] === b);
  const ascii = (text: string, at = 0): boolean => starts([...text].map((c) => c.charCodeAt(0)), at);
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (starts([0xff, 0xd8, 0xff])) return "image/jpeg";
  if (ascii("GIF8")) return "image/gif";
  if (ascii("RIFF") && ascii("WEBP", 8)) return "image/webp";
  return undefined;
}

/**
 * An image file as image input, resized to the inline limits by Engine's `resizeImage`, with Engine's dimension note when it
 * was resized. Undefined when the file is not an image.
 */
export async function readImage(abs: string): Promise<{ image: ImageAttachment; hints: string[] } | { error: string } | undefined> {
  const bytes = await readFile(abs);
  const mimeType = imageMimeType(bytes.subarray(0, 16));
  if (mimeType === undefined) return undefined;
  const resized = await resizeImage(bytes, mimeType);
  if (resized === null) return { error: "the image could not be resized below the inline image size limit" };
  const note = formatDimensionNote(resized);
  return { image: { path: abs, mimeType: resized.mimeType, data: resized.data }, hints: note !== undefined ? [note] : [] };
}

/**
 * Validates and resizes inline images pasted from the clipboard, using the same magic-byte check and inline size
 * limits as `readImage`.
 */
export async function prepareInlineImages(
  raw: readonly ImageAttachment[],
): Promise<{ images: ImageAttachment[]; problems: string[] }> {
  const images: ImageAttachment[] = [];
  const problems: string[] = [];
  for (const item of raw) {
    const label = item.path || "clipboard image";
    const bytes = Buffer.from(item.data, "base64");
    const mimeType = imageMimeType(bytes.subarray(0, 16));
    if (mimeType === undefined) {
      problems.push(`${label} was not attached: unsupported or invalid image data`);
      continue;
    }
    const resized = await resizeImage(bytes, mimeType);
    if (resized === null) {
      problems.push(`${label} was not attached: the image could not be resized below the inline image size limit`);
      continue;
    }
    images.push({ path: label, mimeType: resized.mimeType, data: resized.data });
  }
  return { images, problems };
}
