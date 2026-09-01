// Anymouse gateway adapter for the vellum proxy.
//
// Routes generation through Anymouse's shared AiGatewayClient — the "one brain"
// path. Anymouse is a broader context-capture-and-answer tool (not only the
// defense use case), and reusing its gateway keeps model/provider/audit config
// in one place instead of forking it here.
//
// Imported dynamically (and run under tsx) only when VELLUM_PROVIDER=anymouse,
// so the default OpenRouter path never touches this TypeScript or the sibling
// repo. The gateway module itself is dependency-free plain Node, so we import
// it directly rather than the package index (which pulls in retrieval/adapters).
//
// TWO CURRENT CAVEATS, both from Anymouse's anonymity-first design today:
//   1. generate() is NON-STREAMING — we emit the whole reply as one chunk.
//   2. generate() FORCE-REDACTS identity (names, emails, …) from every message.
//      That's correct for Anymouse's mission but wrong for personal notes — it
//      will scrub the writer's own name and the people they mention. Use this
//      path once Anymouse grows a non-redacting "collaborate" purpose; until
//      then the OpenRouter backend is the right default for real writing.

// Gateway lives in the sibling repo; resolved relative to this file.
// @ts-expect-error — resolved at runtime by tsx from the sibling monorepo.
import { AiGatewayClient } from "../../anymouse/packages/ai/src/gateway.ts";

export function makeAnymouseBackend(env: NodeJS.ProcessEnv) {
  const endpoint = env.AI_GATEWAY_URL;
  const authToken = env.AI_GATEWAY_TOKEN;
  const model = env.VELLUM_MODEL || "anthropic/claude-haiku-4.5";
  const missing = !endpoint || !authToken;
  // vellum is an attributed, private-workspace tool — the writer's own
  // notes ARE the context, so we run the gateway under the attributed policy
  // (full context, no identity redaction). This is conversation/instance-scoped
  // and does not touch Anymouse's own routes, which stay redact-by-default per
  // ADR-0003. Set VELLUM_REDACT=1 to opt back into redaction.
  const skipRedaction = env.VELLUM_REDACT !== "1";

  const client = missing
    ? null
    : new AiGatewayClient({
        endpoint,
        authToken,
        provider: "openrouter",
        defaultModel: model,
        skipRedaction,
        embedModel: "@cf/baai/bge-large-en-v1.5",
        // Prototype audit sink; Anymouse writes its own to D1 in production.
        recordCall: async (entry: unknown) => {
          console.error("ai: anymouse call", JSON.stringify(entry));
        },
      });

  let correlation = 0;

  return {
    error: missing ? "AI_GATEWAY_URL / AI_GATEWAY_TOKEN not set (env or .env)" : null,
    async stream(
      { system, messages, maxTokens }: { system: string; messages: { role: "user" | "assistant"; content: string }[]; maxTokens: number },
      emit: (t: string) => void,
    ) {
      if (messages.some((message) => typeof message.content !== "string")) {
        throw new Error("the Anymouse backend does not yet support handwriting images");
      }
      const res = await client!.generate({
        purpose: "ask",
        system,
        messages,
        maxOutputTokens: maxTokens,
        correlationId: `wb-${Date.now()}-${correlation++}`,
      });
      if (res.finishReason === "error") throw new Error("anymouse gateway returned finishReason=error");
      if (res.finishReason === "refusal") throw new Error("anymouse gateway refused the request");
      // Non-streaming: deliver the whole reply as one chunk.
      if (res.text) emit(res.text);
    },
  };
}
