import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

/** Both owned anchors and previously recorded Toolkit anchors use this data. */
export interface AnchorState {
  name: string;
  targetId: string;
  summary: string;
  /** Set on compaction-generated anchors; lists keep only the newest few visible. */
  synthetic?: boolean;
}

export interface AnchorRecord {
  id: string;
  data: AnchorState;
  onBranch: boolean;
  timestamp: string;
}

export interface AnchorQuery {
  keyword?: string;
  limit?: number;
  offset?: number;
}

export interface AnchorPage<T = AnchorRecord> {
  anchors: T[];
  total: number;
  nextOffset: number | null;
}

export interface AnchorRecallHit extends AnchorRecord {
  sessionId: string;
  sessionFile: string;
  cwd: string;
}

export type AnchorRecallPage = AnchorPage<AnchorRecallHit>;

export interface AnchorRecallQuery extends AnchorQuery {
  scope?: "cwd" | "all";
  signal?: AbortSignal;
}

/** What navigation needs from context-pressure policy; the host supplies it. */
interface ContextPressure {
  percent: number | null;
  cleanup: boolean;
  compaction: boolean;
}

export type ContextPressureProvider = (ctx: ExtensionContext) => ContextPressure | undefined;

export type NavigationSession = ExtensionContext["sessionManager"];

/** Human UI operations. Agent pivots use a separate, origin-checked queue. */
export interface NavigationPanelActions {
  availability(): {
    enabled: boolean;
    recall: boolean;
    pivot: boolean;
    mutationBlocked?: string;
  };
  list(query?: AnchorQuery): AnchorPage;
  recall(query?: AnchorRecallQuery): Promise<AnchorRecallPage>;
  create(name: string, summary: string): Promise<{ ok: boolean; message: string }>;
  pivot(target: string, carryover: string, message?: string): Promise<{ ok: boolean; message: string }>;
  guide(): Promise<string>;
}

/** Memory search supplied by the composition root; handoff does not know where memory lives. */
export type HandoffRecall = (query: string) => Promise<string>;
