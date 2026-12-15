import {
  type Analyzer,
  type AnalyzerTicketInput,
  type ClassifyResult,
  type ClassifySide,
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
      sharedEntity: string,
    ): Promise<ClassifyResult> {
      const raw = await inner.classify(sideA, sideB, sharedEntity);
      return validateClassifyResult(raw, sideA, sideB);
    },
  };
}

export function getAnalyzer(): Analyzer {
  return createValidatedAnalyzer(new ForgeLlmAnalyzer());
}
