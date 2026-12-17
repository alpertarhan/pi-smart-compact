import fs from "node:fs";
import path from "node:path";
import type { Api, AssistantMessage, Model, ToolCall } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";

export async function offlineModel(root: string, contextWindow = 200_000) {
  const authPath = path.join(root, "auth.json");
  fs.writeFileSync(authPath, JSON.stringify({ anthropic: { type: "api_key", key: "SYNTHETIC-NO-REQUEST" } }));
  const runtime = await ModelRuntime.create({ authPath, modelsPath: path.join(root, "models.json"),
    modelsStorePath: path.join(root, "models-cache.json"), allowModelNetwork: false, refreshOnCreate: false });
  // Any accidental provider request must fail locally.
  const model = { ...runtime.getModel("anthropic", "claude-opus-5-5")!, baseUrl: "http://127.0.0.1:1", contextWindow };
  return { model, runtime };
}

export function offlineTurn(model: Model<Api>, content: ToolCall[] | string, inputTokens = 500) {
  const reason = typeof content === "string" ? "stop" : "toolUse";
  const message: AssistantMessage = { role: "assistant", api: model.api, provider: model.provider, model: model.id,
    content: typeof content === "string" ? [{ type: "text", text: content }] : content,
    stopReason: reason, timestamp: Date.now(),
    usage: { input: inputTokens, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: inputTokens + 5,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
  const stream = createAssistantMessageEventStream();
  stream.push({ type: "done", reason, message });
  stream.end();
  return stream;
}
