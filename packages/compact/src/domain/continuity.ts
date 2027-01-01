import type { BlockOrigin } from "../../../shared/src/types.ts";
import { directiveKey, RESPONSE_SEPARATOR } from "./summary-parse.ts";

/** Only standalone grants. A ban, a recurring limit or an answer with conditions must survive. */
function isOneTimeApproval(text: string): boolean {
 const line = directiveKey(text).replace(/^(?:(?:ok|okay|yes|please|tamam(?:d[ıi]r)?|kanka|lütfen)[,!.]? )+/, "");
 if (/^(?:kodu )?main['’]?e (?:al|merge et)(?: kodu)?$/.test(line)) return true;
 if (/^(?:(?:bir (?:defaya|kereye) mahsus|bu seferlik|tek seferlik),? )?(?:(?:yaln[ıi]zca|sadece) )?pr #\d+ için (?:merge izni veriyorum|merge onay[ıi] veriyorum)$/.test(line)) return true;
 const action = line.replace(/^(?:you (?:may|can)|i approve) /, "");
 const once = action.replace(/ (?:(?:only|just) (?:this )?once|(?:this )?once|this time only)(?:,? (?:only )?to (?:staging|production|main))?(?: for phase [\w-]+)?$/, "");
 if (/^merge (?:this (?:pr|pull request)|(?:pr )?#\d+|it)(?: (?:in)?to main)?$/.test(once)) return true;
 return action !== line && once !== action && /^(?:deploy|publish|merge|push)(?: to (?:staging|production|main))?$/.test(once);
}

export function observation(text: string) {
 const state = directiveKey(text).replace(/^(?:the |last observed: )/, "");
 if (state === "nothing to commit, working tree clean") return "worktree";
 if (/^(?:git )?(?:worktree|working (?:tree|directory)|repo(?:sitory)?)(?: is| was|:)? (?:currently )?(?:clean|dirty|modified|temiz|kirli)$/.test(state)) return "worktree";
 if (/^(?:on branch|(?:current |git )?branch(?: is| was|:)|checked out branch) [\w./-]+$/.test(state)) return "branch";
 if (/^(?:process|server|worker|pid)(?: [\w.-]+)?(?: is| was|:)? (?:still )?(?:running|stopped|alive|dead|listening|exited)(?: on (?:port )?\d+)?$/.test(state)) return "process";
}

function reportedApproval(text: string) {
 const line = directiveKey(text);
 if (/^user approved merging pr #\d+(?: (?:in)?to [\w./-]+)?$/.test(line)) return true;
 // A rollout order can use the same arrows as a legacy question and answer.
 const report = /^kullanıcı onayı verildi: pr #\d+ merge edilecek(.*)$/.exec(line);
 if (!report) return false;
 const [release, order, extra] = report[1].split(";");
 if (extra !== undefined || (order !== undefined &&
  !/^ yayın [\w.-]+(?: → [\w.-]+)+ sırasıyla(?:, her paket [\w'’.-]+ doğrulanmadan sonrakine geçilmeden)? yapılacak$/.test(order))) return false;
 return !release || /^ ve [\p{L}\d]+ paket(?: \([\w.-]+ \d[\w.-]*(?:, [\w.-]+ \d[\w.-]*)*\))?(?: doğrudan)?(?: stable)? yayınlanacak$/u.test(release);
}

/** Shown when no goal is stored, unless the renderer can point to a user request. */
export const NO_GOAL = "Continue the current task.";
/** The model can copy either line back from an earlier summary. Neither is a goal. */
const goalFiller = (text: string) => text.trim() === NO_GOAL || /^Follow [cd]\d+ below\.$/.test(text.trim());

export const transient = (text: string) => goalFiller(text) || !!observation(text) || isOneTimeApproval(text) || reportedApproval(text);

// A rationale earns display priority only. It cannot keep a model choice in storage ahead of a user quote.
export const decisionPriority = (origin?: BlockOrigin, rejected?: string) => !origin ? 0 : origin === "user" || rejected ? 2 : 1;

export function legacyGoal(state: { goal: string | null; constraints: { text: string }[]; decisions: { summary: string }[] }) {
 if (!state.goal || transient(state.goal)) return null;
 const key = directiveKey(state.goal);
 if (state.constraints.some(({ text }) => directiveKey(text).startsWith(key) && transient(text))
   || state.decisions.some(({ summary }) => directiveKey(summary).startsWith(key) && transient(summary))) return null;
 return state.goal;
}

export function pastDecision(text: string, response?: string): boolean {
 if (!response && transient(text)) return true;
 const [question, answer, extra] = response ? [text, response] : text.split(RESPONSE_SEPARATOR);
 if (!answer) return false;
 return extra === undefined && /^(?:(?:can|may|should) (?:i|we) )?(?:merge|deploy|publish|push)\b[^.!?;]*\?$/i.test(question) && isOneTimeApproval(answer);
}
