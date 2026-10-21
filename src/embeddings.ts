import OpenAI from 'openai';
import type { EmbeddingProvider } from './members.js';
import { assertBoundedInput, boundedSignal, type AiExecutionPolicy } from './llm.js';

interface EmbeddingClient {
  embeddings: {
    create(input: {
      model: string;
      input: string[];
      encoding_format: 'float';
      dimensions: number;
    }, options?: { signal: AbortSignal; maxRetries: number; timeout: number }): Promise<{
      model: string;
      data: Array<{ index: number; embedding: number[] }>;
    }>;
  };
}

export class OpenAiEmbeddingProvider implements EmbeddingProvider {
  readonly model: string;
  private readonly dimensions: number;
  private readonly client: EmbeddingClient;

  constructor(options: {
    apiKey: string;
    baseUrl: string;
    model: string;
    dimensions: number;
    client?: EmbeddingClient;
  }) {
    this.model = options.model;
    this.dimensions = options.dimensions;
    this.client = options.client ?? new OpenAI({
      apiKey: options.apiKey,
      baseURL: options.baseUrl,
      maxRetries: 1,
    });
  }

  async embed(texts: readonly string[], execution?: AiExecutionPolicy): Promise<readonly number[][]> {
    if (texts.length === 0) return [];

    const body = {
      model: this.model,
      input: [...texts],
      encoding_format: 'float' as const,
      dimensions: this.dimensions,
    };
    const options = execution ? { signal: boundedSignal(execution, 15_000), maxRetries: 0, timeout: 15_000 } : undefined;
    if (execution) {
      const inputBytes = assertBoundedInput(body);
      options!.signal.throwIfAborted();
      await execution.beforeAttempt?.({ kind: 'embedding', inputBytes, maxOutputTokens: 0 });
      options!.signal.throwIfAborted();
    }
    let response: Awaited<ReturnType<EmbeddingClient['embeddings']['create']>>;
    try {
      response = options ? await this.client.embeddings.create(body, options) : await this.client.embeddings.create(body);
    } catch (error) {
      await execution?.afterAttempt?.({ kind: 'embedding', outcome: 'failed' });
      throw error;
    }
    await execution?.afterAttempt?.({ kind: 'embedding', outcome: 'success' });
    const ordered = [...response.data].sort((left, right) => left.index - right.index);
    if (ordered.length !== texts.length) {
      throw new Error('OpenAI returned invalid embedding count');
    }

    return ordered.map((row, index) => {
      if (
        row.index !== index ||
        row.embedding.some((value) => !Number.isFinite(value))
      ) {
        throw new Error(`OpenAI returned invalid embedding at index=${String(index)}`);
      }
      if (row.embedding.length !== this.dimensions) {
        throw new Error(
          `OpenAI returned invalid embedding at index=${String(index)}: expected ${String(this.dimensions)} dimensions, received ${String(row.embedding.length)}`,
        );
      }
      return row.embedding;
    });
  }
}
