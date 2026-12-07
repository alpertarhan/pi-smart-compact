/** Package surfaces that can be installed together; each is registered by exactly one extension. */
export type Surface = "compact" | "session" | "memory";

/** Host event channel carrying surface claims between co-installed extensions. */
export const CLAIM_EVENT = "smart-compact.claim";

interface ClaimPayload {
  surface: Surface;
  taken: boolean;
}

/** The slice of the host event bus (pi.events) this module uses. */
interface ClaimHost {
  emit(channel: string, data: unknown): void;
  on(channel: string, handler: (data: unknown) => void): () => void;
}

/**
 * Claim a surface during the extension factory. Pi runs factories in load order on one
 * shared bus and delivers emit synchronously, so the first loader wins and every later
 * claim of that surface returns false: the caller must then register nothing for it.
 * Call once per surface per extension (a second call finds the first one's claim).
 */
export function claimSurface(pi: { events?: Partial<ClaimHost> }, surface: Surface): boolean {
  const events = pi.events;
  if (typeof events?.emit !== "function" || typeof events.on !== "function") return true;
  const request: ClaimPayload = { surface, taken: false };
  events.emit(CLAIM_EVENT, request);
  if (request.taken) return false;
  events.on(CLAIM_EVENT, data => {
    const other = data as ClaimPayload | null;
    if (other?.surface === surface) other.taken = true;
  });
  return true;
}
