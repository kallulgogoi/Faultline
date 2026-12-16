import {
  type Analyzer,
  type AnalyzerTicketInput,
  type ClassifyResult,
  type ClassifySide,
  type SharedEntityMatch,
  type ExtractResult,
  validateClassifyResult,
  validateExtractResult,
} from '../core/contracts';
import { ForgeLlmAnalyzer } from './forge-llm';

export function createValidatedAnalyzer(inner: Analyzer): Analyzer {
  return {
    version: inner.version,
    isDemo: inner.isDemo,
    label: inner.label,
    async extract(
      ticket: AnalyzerTicketInput,
      knownEntities: readonly string[],
    ): Promise<ExtractResult> {
      const raw = await inner.extract(ticket, knownEntities);
      return validateExtractResult(raw, ticket);
    },
    async classify(
      sideA: ClassifySide,
      sideB: ClassifySide,
      sharedEntities: readonly SharedEntityMatch[],
    ): Promise<ClassifyResult> {
      const raw = await inner.classify(sideA, sideB, sharedEntities);
      return validateClassifyResult(raw, sideA, sideB, sharedEntities);
    },
  };
}

export function getAnalyzer(): Analyzer {
  return createValidatedAnalyzer(new ForgeLlmAnalyzer());
}
