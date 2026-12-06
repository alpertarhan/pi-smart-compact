// Control characters and line breaks (incl. NEL/LS/PS) become spaces: remote text
// must never start its own Provenance:/Ref: line inside the evidence block.
export function clean(value: string): string {
 return value
  .replace(/<\s*\/?\s*(?:smart_recall|untrusted)[^>]*>/gi, "[unsafe tag removed]")
  .replace(/[\u0000-\u001F\u007F-\u009F\u2028\u2029]/g, " ");
}

export function attr(value: string): string {
 return clean(value).replace(/["<>&]/g, "_").slice(0, 120);
}
