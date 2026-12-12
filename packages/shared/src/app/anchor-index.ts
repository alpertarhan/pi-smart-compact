import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { atomicWriteFile } from "../infra/fs.ts";
import { anchorIndexFile } from "../infra/paths.ts";
import { isPlainObject } from "../utils/type-guards.ts";

export type LineRange = [start: number, end: number];
type Files = Record<string, LineRange[]>;
// Bump when the set of recognized anchor lines changes, including legacy forms.
const VERSION = 1;
const MAX_INDEX_BYTES = 2 * 1024 * 1024;
const MAX_LINE_BYTES = 4 * 1024 * 1024;

function digest(text: string): string {
 return createHash("sha256").update(text).digest("hex");
}

// A sync or restore can replace a file without changing its size or mtime.
export function fileStamp(file: string, stat: fs.BigIntStats): string {
 return digest([file, stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join("\0"));
}

function validRanges(ranges: unknown): ranges is LineRange[] {
 // [] means no anchors. Otherwise the first range is the header, then at least one anchor.
 if (!Array.isArray(ranges) || ranges.length === 1) return false;
 let previous = -1;
 for (const range of ranges) {
  if (!Array.isArray(range) || range.length !== 2) return false;
  const [start, end] = range;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start <= previous || end <= start || end - start > MAX_LINE_BYTES) return false;
  previous = end;
 }
 return ranges.length === 0 || ranges[0][0] === 0;
}

function validFiles(files: unknown): files is Files {
 return isPlainObject(files) && Object.values(files).every(validRanges);
}

async function readIndex(file: string): Promise<Files> {
 try {
  const stat = await fs.promises.lstat(file);
  if (!stat.isFile() || !stat.size || stat.size > MAX_INDEX_BYTES) return {};
  let text = "";
  for await (const chunk of fs.createReadStream(file, { encoding: "utf8", end: stat.size - 1 })) text += chunk;
  const data: unknown = JSON.parse(text);
  // A lost offset (even a valid empty list) must not silently hide an anchor.
  if (!isPlainObject(data) || data.version !== VERSION || !validFiles(data.files)) return {};
  return data.checksum === digest(JSON.stringify(data.files)) ? data.files : {};
 } catch {
  return {};
 }
}

// Reserve a quoted SHA-256 key with its delimiters, then two 16-digit offsets and punctuation per range.
function entryBytes(lines: number): number {
 return 70 + 36 * lines;
}

export async function openAnchorIndex(sessions: { stamp: string }[]) {
 const file = anchorIndexFile();
 const files = await readIndex(file);
 const current = new Set(sessions.map(session => session.stamp));
 let remaining = MAX_INDEX_BYTES - 128; // version, checksum and wrapper
 let changed = false;
 for (const [stamp, ranges] of Object.entries(files)) {
  const bytes = entryBytes(ranges.length);
  if (current.has(stamp) && bytes <= remaining) remaining -= bytes;
  else {
   delete files[stamp];
   changed = true;
  }
 }
 return {
  get(stamp: string): LineRange[] | undefined {
   return files[stamp];
  },
  beginScan(stamp: string) {
   if (files[stamp]) {
    remaining += entryBytes(files[stamp].length);
    delete files[stamp];
    changed = true;
   }
   let ranges: LineRange[] | undefined = [];
   return {
    add(start: number, end: number) {
     if (!ranges) return;
     // A partial list would hide anchors; drop this file, not the rest of the index.
     if (end - start > MAX_LINE_BYTES || entryBytes(ranges.length + 1) > remaining) ranges = undefined;
     else ranges.push([start, end]);
    },
    commit() {
     if (!ranges?.length) return;
     files[stamp] = ranges.length === 1 ? [] : ranges;
     remaining -= entryBytes(files[stamp].length);
     changed = true;
    },
   };
  },
  async save() {
   if (!changed) return;
   const text = JSON.stringify({ version: VERSION, checksum: digest(JSON.stringify(files)), files });
   if (Buffer.byteLength(text) <= MAX_INDEX_BYTES) await atomicWriteFile(file, text).catch(() => undefined);
  },
 };
}
