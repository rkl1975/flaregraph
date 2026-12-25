import type { z } from "zod";

export const DEFAULT_EXTRACTION_MAX_OUTPUT_TOKENS = 4096;
export const DEFAULT_TEXT_MAX_OUTPUT_TOKENS = 1024;

export interface ExtractStructuredParams<T> {
  system: string;
  prompt: string;
  schema: z.ZodType<T>;
  schemaName: string;
  maxTokens?: number;
}

export interface GenerateTextParams {
  system: string;
  prompt: string;
  maxTokens?: number;
}

export interface ExtractionProvider {
  readonly providerName: string;
  readonly model: string;
  extractStructured<T>(params: ExtractStructuredParams<T>): Promise<T>;
  generateText(params: GenerateTextParams): Promise<string>;
}

export interface ExtractionProviderOptions {
  fetchImpl?: typeof fetch;
  allowlistedHosts?: Set<string>;
}
