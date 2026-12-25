export const DEFAULT_DECISION_MAX_OUTPUT_TOKENS = 256;

export interface DecideYesNoParams {
  input: string;
  instructions: string;
  trueCriteria?: string;
  falseCriteria?: string;
}

export interface YesNoDecision {
  answer: boolean;
  confidence: number;
  yesProbability: number;
}

export interface DecideChoiceParams<K extends string> {
  input: string;
  instructions: string;
  options: Record<K, string>;
}

export interface ChoiceDecision<K extends string> {
  choice: K;
  confidence: number;
  probabilities: Record<K, number>;
}

export interface RerankResult {
  index: number;
  score: number;
}

export interface DecisionProvider {
  readonly providerName: string;
  readonly model: string;
  decideYesNo(params: DecideYesNoParams): Promise<YesNoDecision>;
  decideChoice<K extends string>(params: DecideChoiceParams<K>): Promise<ChoiceDecision<K>>;
  rerank?(query: string, documents: string[]): Promise<RerankResult[]>;
}

export interface DecisionProviderOptions {
  fetchImpl?: typeof fetch;
  allowlistedHosts?: Set<string>;
}
