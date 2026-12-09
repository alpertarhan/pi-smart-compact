/** Conservative flat image cost when no dimension rule is verified for the API. */
export const IMAGE_BLOCK_TOKENS = 1_200;
/**
 * Claude vision (documented, platform.claude.com vision docs): visual tokens are
 * ⌈w/28⌉·⌈h/28⌉ patches after an aspect-preserving provider resize that must fit
 * BOTH the tier's edge limit and its visual-token budget. Two verified tiers:
 * - High resolution ("Claude 4.7 and later", incl. Opus 5.5): 2576px, 4784 tokens.
 * - Standard (all other patch-grid Claude): 1568px, 1568 tokens.
 * Pre-3 Claude and non-Claude models on Anthropic-compatible endpoints have
 * different, unverified rules and take the flat estimate instead.
 */
const CLAUDE_IMAGE_PATCH_PX = 28;
interface ClaudeImageTier { maxEdge: number; maxVisualTokens: number }

const CLAUDE_IMAGE_TIERS = {
  standard: { maxEdge: 1_568, maxVisualTokens: 1_568 },
  high: { maxEdge: 2_576, maxVisualTokens: 4_784 },
} as const;

/** Claude model version: [major, minor], date suffixes stripped, major-only reads as X.0. Null when unparseable. */
export function parseClaudeVersion(model: string): [number, number] | null {
  const undated = model.toLowerCase().replace(/\d{8}/g, ""); // dated snapshots (20251101) are not minors
  const version = /(\d+)(?:[.-](\d+))?/.exec(undated);
  if (!version) return null;
  return [Number(version[1]), Number(version[2] ?? 0)];
}

/** "Claude 4.7 and later" is the documented high-resolution membership. */
function claudeImageTier(model: string | undefined): ClaudeImageTier | null {
  if (!model?.toLowerCase().startsWith("claude")) return null;
  if (/^claude-(?:2|instant)/i.test(model)) return null; // pre-patch-grid billing
  const version = parseClaudeVersion(model);
  if (!version) return CLAUDE_IMAGE_TIERS.high; // unknown current name: price high, never under-count
  const [major, minor] = version;
  return major > 4 || (major === 4 && minor >= 7) ? CLAUDE_IMAGE_TIERS.high : CLAUDE_IMAGE_TIERS.standard;
}

/** Round half to even (banker's rounding), matching the documented reference implementation. */
function roundTiesToEven(value: number): number {
  const floor = Math.floor(value);
  if (value - floor !== 0.5) return Math.round(value);
  return floor % 2 === 0 ? floor : floor + 1;
}

function fitsClaudeImageLimits(width: number, height: number, tier: ClaudeImageTier): boolean {
  return (
    Math.ceil(width / CLAUDE_IMAGE_PATCH_PX) * CLAUDE_IMAGE_PATCH_PX <= tier.maxEdge &&
    Math.ceil(height / CLAUDE_IMAGE_PATCH_PX) * CLAUDE_IMAGE_PATCH_PX <= tier.maxEdge &&
    Math.ceil(width / CLAUDE_IMAGE_PATCH_PX) * Math.ceil(height / CLAUDE_IMAGE_PATCH_PX) <= tier.maxVisualTokens
  );
}

/**
 * The provider's resize rule: largest aspect-preserving size whose patch grid
 * fits both tier limits (binary search along the long edge, short edge rounded
 * half-to-even — the documented reference algorithm).
 */
function claudeResizedSize(width: number, height: number, tier: ClaudeImageTier): { width: number; height: number } {
  if (fitsClaudeImageLimits(width, height, tier)) return { width, height };
  const rotated = height > width;
  const [long0, short0] = rotated ? [height, width] : [width, height];
  const aspect = long0 / short0;
  let lo = 1; // fits
  let hi = long0; // does not fit
  while (lo + 1 < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (fitsClaudeImageLimits(mid, roundTiesToEven(mid / aspect), tier)) lo = mid;
    else hi = mid;
  }
  const long = lo;
  const short = roundTiesToEven(long / aspect);
  return rotated ? { width: short, height: long } : { width: long, height: short };
}

/** Bounded image header scan: PNG IHDR / JPEG SOF only, never a full multi-MB decode. */
const IMAGE_HEADER_BASE64_CAP = 262_144;

function parseImageDimensions(source: unknown): { width: number; height: number } | null {
  const data = typeof source === "string" ? source : undefined;
  if (!data || data.length < 64) return null;
  let buf: Buffer;
  try {
    const b64 = data.replace(/^data:[^,]+,/, "");
    buf = Buffer.from(b64.length > IMAGE_HEADER_BASE64_CAP ? b64.slice(0, IMAGE_HEADER_BASE64_CAP) : b64, "base64");
  } catch {
    return null;
  }
  try {
    if (buf.length > 24 && buf[0] === 0x89 && buf.subarray(1, 4).toString() === "PNG") {
      const width = buf.readUInt32BE(16), height = buf.readUInt32BE(20);
      if (width > 0 && height > 0 && width <= 30_000 && height <= 30_000) return { width, height };
      return null;
    }
    if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
      let offset = 2;
      while (offset + 9 < buf.length) {
        if (buf[offset] !== 0xff) return null;
        const marker = buf[offset + 1]!;
        const length = buf.readUInt16BE(offset + 2);
        // SOF0..SOF15 except DHT/JPG/DAC carry the frame dimensions.
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          const height = buf.readUInt16BE(offset + 5), width = buf.readUInt16BE(offset + 7);
          if (width > 0 && height > 0 && width <= 30_000 && height <= 30_000) return { width, height };
          return null;
        }
        offset += 2 + length;
      }
    }
  } catch {
    // Malformed headers fall back to the flat estimate.
  }
  return null;
}

/** A content block whose shape is only known at runtime. */
export type LooseBlock = Record<string, unknown>;

export function isLooseBlock(block: unknown): block is LooseBlock {
  return block !== null && typeof block === "object";
}

/** The block has this content type, such as "image" or "thinking". */
export function isBlock(block: unknown, type: string): block is LooseBlock {
  return isLooseBlock(block) && block.type === type;
}

export function isThinkingBlock(block: unknown): block is LooseBlock {
  return isBlock(block, "thinking");
}

/** The payload of an inline image source that the host stored as a data object. */
function sourceData(source: unknown): string | undefined {
  return typeof source === "object" && source !== null && "data" in source && typeof source.data === "string" ? source.data : undefined;
}

/**
 * Visual-token estimate for one image block: the documented patch rule only
 * where the reader's API AND model family are verified (current Claude);
 * otherwise a bounded flat estimate. The flat rate is an estimate with real
 * uncertainty, not a guaranteed upper bound — an unverified model may bill a
 * large image above it.
 */
export function imageBlockTokens(image: LooseBlock, api: string | undefined, model: string | undefined): number {
  const raw = typeof image.data === "string" ? image.data : sourceData(image.source);
  const dims = parseImageDimensions(raw);
  const tier = api === "anthropic-messages" ? claudeImageTier(model) : null;
  if (!tier || !dims) {
    return IMAGE_BLOCK_TOKENS;
  }
  // Both tier limits bind (edge AND visual-token budget), so a huge source
  // never prices as unbounded patches.
  const size = claudeResizedSize(dims.width, dims.height, tier);
  return Math.ceil(size.width / CLAUDE_IMAGE_PATCH_PX) * Math.ceil(size.height / CLAUDE_IMAGE_PATCH_PX);
}
