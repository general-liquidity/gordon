import { createHash } from "node:crypto";
import { z } from "zod";
import { usageRecord } from "./modelUsage.ts";

const MAX_CAPTURE_BYTES = 16 * 1024 * 1024;

/** Hash the ordered JSON representation without retaining any prompt or schema text. */
export function digestRequestPart(data: unknown): string | null {
  try {
    const text = JSON.stringify(data);
    return text && Buffer.byteLength(text) <= MAX_CAPTURE_BYTES
      ? createHash("sha256").update(text).digest("hex") : null;
  } catch { return null; }
}

// Some adapter model identifiers are final; others still point to a provider router.
export function profileLabel(value: unknown): string | null {
  return typeof value === "string" && /^[A-Za-z0-9._:/-]{1,160}$/.test(value) && !value.includes("://")
    ? value : null;
}

function safeBytes(value: unknown): number | null {
  try {
    const json = JSON.stringify(value);
    const length = json === undefined ? 0 : Buffer.byteLength(json);
    return length <= MAX_CAPTURE_BYTES ? length : null;
  } catch { return null; }
}

function asSchema(value: unknown) {
  if (value instanceof z.ZodType) return z.toJSONSchema(value, { io: "input" });
  const record = usageRecord(value);
  if (!record) return undefined;
  if (record.jsonSchema && !usageRecord(record.jsonSchema)) return undefined;
  return record.jsonSchema ?? (record.type || record.properties || record.$ref || record.anyOf ? record : undefined);
}

export interface StepProfile {
  orderedTools: Array<string> | null;
  catalogDigest: string | null;
  settingsDigest: string | null;
  toolBytes: number | null;
  maxOutputTokens: number | null;
}

const settingsFields = [
  "maxOutputTokens", "temperature", "topP", "topK", "presencePenalty", "frequencyPenalty", "stopSequences",
  "seed", "reasoning", "timeout", "maxRetries",
] as const;

export function describeModelStep(input: {
  tools?: Record<string, unknown>;
  activeTools?: ReadonlyArray<string>;
  providerOptions?: unknown;
  modelSettings?: unknown;
  toolChoice?: unknown;
}): StepProfile {
  const active = input.activeTools ? new Set(input.activeTools) : null;
  const names = Object.keys(input.tools ?? {}).filter((key) => !active || active.has(key));
  const descriptors = names.map((name) => {
    const tool = usageRecord(input.tools?.[name]);
    let schema: unknown;
    try { schema = asSchema(tool?.inputSchema ?? tool?.parameters); } catch { /* unknown schema */ }
    return { name, description: typeof tool?.description === "string" ? tool.description : undefined, schema };
  });
  const settings = usageRecord(input.modelSettings);
  const configured = Object.fromEntries(settingsFields.map((field) => [field, settings?.[field]]));
  const knownSchema = descriptors.every(({ schema }) => schema !== undefined);
  const orderedTools = names.every((name) => profileLabel(name) === name) ? names : null;
  return {
    orderedTools,
    catalogDigest: orderedTools && knownSchema ? digestRequestPart(descriptors) : null,
    settingsDigest: digestRequestPart({ settings: configured, providerOptions: input.providerOptions, toolChoice: input.toolChoice }),
    toolBytes: knownSchema ? safeBytes(descriptors) : null,
    maxOutputTokens: typeof configured.maxOutputTokens === "number" && Number.isSafeInteger(configured.maxOutputTokens) &&
      configured.maxOutputTokens > 0 ? configured.maxOutputTokens : null,
  };
}

export function describeModelPrompt(prompt: ReadonlyArray<{ role: string; content: unknown }>) {
  const prefix = [];
  for (const message of prompt) {
    if (message.role !== "system") break;
    prefix.push(message);
  }
  // Token estimates do not cover image/audio/file input, including a URL a provider may load.
  const supportsTextEstimate = prompt.every(({ content }) => typeof content === "string" ||
    (Array.isArray(content) && content.every((part) => {
      const type = usageRecord(part)?.type;
      return type === "text" || type === "reasoning" || type === "tool-call" || type === "tool-result";
    })));
  return {
    prefixDigest: digestRequestPart(prefix),
    promptDigest: digestRequestPart(prompt),
    promptBytes: supportsTextEstimate ? safeBytes(prompt) : null,
  };
}

/** Prefer the final serialized tool catalog when the adapter supplies its request body. */
export function describeProviderWire(request: unknown, rawResponse: unknown) {
  const envelope = usageRecord(request);
  let body: unknown = envelope?.body;
  if (typeof body === "string") {
    if (Buffer.byteLength(body) > MAX_CAPTURE_BYTES) body = null;
    else try { body = JSON.parse(body); } catch { body = null; }
  }
  const parsed = usageRecord(body);
  const wire = parsed && ("messages" in parsed || "input" in parsed || "contents" in parsed) ? parsed : undefined;
  const tools = wire?.tools;
  const toolNames = Array.isArray(tools) ? tools.map((item) => {
    const tool = usageRecord(item);
    return profileLabel(tool?.name ?? usageRecord(tool?.function)?.name ?? tool?.type);
  }) : null;
  const response = usageRecord(rawResponse);
  const responseBody = usageRecord(response?.body) ?? response;
  return {
    wireCatalogDigest: Array.isArray(tools) || (wire && tools === undefined) ? digestRequestPart(tools ?? []) : null,
    wireTools: toolNames?.every((name): name is string => name !== null) ? toolNames : null,
    wireSettingsDigest: wire ? digestRequestPart({
      maxTokens: wire.max_tokens ?? wire.max_output_tokens ?? wire.max_completion_tokens,
      temperature: wire.temperature, topP: wire.top_p, reasoning: wire.reasoning ?? wire.thinking,
      toolChoice: wire.tool_choice, cacheRetention: wire.prompt_cache_retention,
    }) : null,
    wireModel: profileLabel(wire?.model),
    responseModel: profileLabel(responseBody?.model ?? responseBody?.modelVersion ?? responseBody?.modelId),
    providerBodyObserved: wire !== undefined,
  };
}
