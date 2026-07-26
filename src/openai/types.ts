/**
 * OpenAI / OpenRouter wire types.
 *
 * Only the fields we actually read or emit. Inbound parsing is deliberately
 * permissive — an unknown field is ignored rather than rejected, because
 * clients routinely send provider-specific extras (OpenRouter's `provider`,
 * `transforms`, `plugins`; Cline's `metadata`) and 400ing on those would break
 * apps for no benefit.
 */

export interface OpenAIRequestMessage {
  role: "system" | "developer" | "user" | "assistant" | "tool";
  content?: string | Array<{ type: string; text?: string; image_url?: { url: string } }> | null;
  tool_calls?: Array<{
    id: string;
    type?: string;
    function: { name: string; arguments: string };
  }>;
  tool_call_id?: string;
  name?: string;
}

export interface OpenAIToolDefinition {
  type: "function";
  function: {
    name: string;
    description?: string;
    parameters?: Record<string, unknown>;
    strict?: boolean;
  };
}

/** OpenRouter's `reasoning` block, which several clients now send. */
export interface ReasoningRequest {
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
  max_tokens?: number;
  exclude?: boolean;
  enabled?: boolean;
}

export interface OpenAIChatRequest {
  model?: unknown;
  messages?: unknown;
  max_tokens?: unknown;
  /** OpenAI's newer name for max_tokens; accepted as a synonym. */
  max_completion_tokens?: unknown;
  temperature?: unknown;
  top_p?: unknown;
  top_k?: unknown;
  stop?: unknown;
  seed?: unknown;
  stream?: unknown;
  stream_options?: { include_usage?: boolean } | null;
  response_format?: unknown;
  tools?: unknown;
  tool_choice?: unknown;
  reasoning?: ReasoningRequest | null;
  /** OpenRouter flat alias for reasoning.effort. */
  reasoning_effort?: unknown;
  usage?: { include?: boolean } | null;
  user?: unknown;
  /**
   * OpenRouter's provider-routing block. We honour `order` / `only` /
   * `allow_fallbacks` to pick which backend serves the request.
   */
  provider?: { order?: unknown; only?: unknown; allow_fallbacks?: unknown } | null;
}

export interface OpenAIUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  prompt_tokens_details: { cached_tokens: number };
  completion_tokens_details: { reasoning_tokens: number };
  /** OpenRouter extension. Real clients read this for spend tracking. */
  cost: number;
}

export interface OpenAIChatResponse {
  id: string;
  object: "chat.completion";
  created: number;
  model: string;
  choices: Array<{
    index: number;
    message: {
      role: "assistant";
      content: string | null;
      tool_calls?: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }>;
    };
    finish_reason: string;
    native_finish_reason?: string;
  }>;
  usage: OpenAIUsage;
  /** Namespaced proxy extension; strict clients ignore unknown top-level keys. */
  sublet?: Record<string, unknown>;
}

export interface OpenAIChatChunk {
  id: string;
  object: "chat.completion.chunk";
  created: number;
  model: string;
  choices: Array<{
    index: number;
    delta: {
      role?: "assistant";
      content?: string;
      tool_calls?: Array<{
        index: number;
        id?: string;
        type?: "function";
        function?: { name?: string; arguments?: string };
      }>;
    };
    finish_reason: string | null;
  }>;
  usage?: OpenAIUsage;
}
