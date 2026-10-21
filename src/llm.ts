import OpenAI from 'openai';
import { logger } from './logger.js';
import { RUNTIME_DEFAULTS } from './runtime-defaults.js';

export interface LlmConfig {
  apiKey: string;
  model: string;
  baseUrl?: string;
}

interface CompletionRequest {
  system: string;
  user: string;
  maxTokens: number;
}

export interface JsonCompletionRequest extends CompletionRequest {
  schemaName: string;
  schema: Record<string, unknown>;
  retryInstruction?: string;
  execution?: AiExecutionPolicy;
}

/** Opt-in bounds for assistant work; legacy transports keep their existing contract. */
export interface AiExecutionPolicy {
  signal?: AbortSignal;
  beforeAttempt?: (attempt: { kind: 'chat' | 'embedding'; inputBytes: number; maxOutputTokens: number }) => Promise<void>;
  afterAttempt?: (attempt: { kind: 'chat' | 'embedding'; outcome: 'success' | 'failed'; usage?: { inputTokens?: number; outputTokens?: number } }) => Promise<void>;
}

export function boundedSignal(policy: AiExecutionPolicy, timeoutMs: number): AbortSignal {
  return policy.signal ? AbortSignal.any([policy.signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
}

export function assertBoundedInput(input: unknown): number {
  const size = Buffer.byteLength(JSON.stringify(input), 'utf8');
  if (size > RUNTIME_DEFAULTS.assistant.maxInputBytes) throw new Error('assistant-ai-input-too-large');
  return size;
}

export class LlmSchemaError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'LlmSchemaError';
  }
}

function openAiClient(config: LlmConfig): OpenAI {
  return new OpenAI({
    apiKey: config.apiKey,
    ...(config.baseUrl ? { baseURL: config.baseUrl } : {}),
  });
}

const JSON_OBJECT_ONLY = new Set<string>();

function capabilityKey(config: LlmConfig): string {
  return `${config.baseUrl ?? ''}\u0000${config.model}`;
}

function messagesFor(request: JsonCompletionRequest, includeSchema: boolean) {
  const retrySuffix = request.retryInstruction ? `\n\n${request.retryInstruction}` : '';
  const system = includeSchema
    ? `${request.system}${retrySuffix}\n\nIMPORTANT: Output ONLY valid JSON matching this schema:\n${JSON.stringify(request.schema, null, 2)}`
    : `${request.system}${retrySuffix}`;
  return [
    { role: 'system' as const, content: system },
    { role: 'user' as const, content: request.user },
  ];
}

export function _resetLlmCapabilitiesForTests(): void {
  JSON_OBJECT_ONLY.clear();
}

export async function requestJson<T>(
  config: LlmConfig,
  request: JsonCompletionRequest,
): Promise<T> {
  if (request.execution) {
    const policy = request.execution;
    const body = {
      model: config.model,
      max_completion_tokens: Math.min(request.maxTokens, RUNTIME_DEFAULTS.assistant.maxOutputTokens),
      reasoning_effort: 'none' as const,
      messages: messagesFor(request, true),
      response_format: { type: 'json_object' as const },
    };
    const inputBytes = assertBoundedInput(body);
    const signal = boundedSignal(policy, 30_000);
    signal.throwIfAborted();
    await policy.beforeAttempt?.({ kind: 'chat', inputBytes, maxOutputTokens: body.max_completion_tokens });
    signal.throwIfAborted();
    const client = new OpenAI({ apiKey: config.apiKey, ...(config.baseUrl ? { baseURL: config.baseUrl } : {}), maxRetries: 0, timeout: 30_000 });
    let response: OpenAI.Chat.ChatCompletion;
    try {
      response = await client.chat.completions.create(body, { signal });
    } catch (error) {
      await policy.afterAttempt?.({ kind: 'chat', outcome: 'failed' });
      throw error;
    }
    await policy.afterAttempt?.({ kind: 'chat', outcome: 'success', ...(response.usage ? { usage: { inputTokens: response.usage.prompt_tokens, outputTokens: response.usage.completion_tokens } } : {}) });
    try {
      return JSON.parse(response.choices[0]?.message?.content ?? '') as T;
    } catch {
      throw new LlmSchemaError('Invalid bounded JSON response');
    }
  }
  const client = openAiClient(config);
  const cacheKey = capabilityKey(config);
  let response: OpenAI.Chat.ChatCompletion;
  const requestJsonObject = () => client.chat.completions.create({
    model: config.model,
    max_completion_tokens: request.maxTokens,
    reasoning_effort: 'none',
    messages: messagesFor(request, true),
    response_format: { type: 'json_object' },
  });
  if (JSON_OBJECT_ONLY.has(cacheKey)) {
    response = await requestJsonObject();
  } else {
    try {
      response = await client.chat.completions.create({
        model: config.model,
        max_completion_tokens: request.maxTokens,
        reasoning_effort: 'none',
        messages: messagesFor(request, false),
        response_format: {
          type: 'json_schema',
          json_schema: {
            name: request.schemaName,
            schema: request.schema,
            strict: true,
          },
        },
      });
    } catch (err: unknown) {
      if ((err as { status?: number }).status !== 400) throw err;
      JSON_OBJECT_ONLY.add(cacheKey);
      logger.warn('json_schema response_format rejected (400), falling back to json_object');
      response = await requestJsonObject();
    }
  }

  const content = response.choices[0]?.message?.content ?? '';
  if (content === '') {
    throw new Error('OpenAI-compatible response empty content');
  }
  try {
    return JSON.parse(content) as T;
  } catch {
    throw new LlmSchemaError(
      `OpenAI-compatible response is not valid JSON (responseLength=${String(content.length)})`,
    );
  }
}
