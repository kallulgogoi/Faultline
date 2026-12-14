import { invoke } from '@forge/bridge';

export async function invokeFn<T>(
  functionKey: string,
  payload?: Record<string, unknown>,
): Promise<T> {
  const res = await invoke<T>(functionKey, payload);
  if (typeof res === 'object' && res !== null && 'body' in res && 'metadata' in res) {
    return (res as { body: T }).body;
  }
  return res as T;
}

export function extractInputValue(event: unknown): string {
  if (typeof event === 'object' && event !== null && 'target' in event) {
    const target = (event as { target?: unknown }).target;
    if (typeof target === 'object' && target !== null && 'value' in target) {
      const val = (target as { value?: unknown }).value;
      if (typeof val === 'string') {
        return val;
      }
    }
  }
  return '';
}

export function extractSelectValue(option: unknown, fallback: string): string {
  if (typeof option === 'object' && option !== null && 'value' in option) {
    const val = (option as { value?: unknown }).value;
    if (typeof val === 'string' && val.length > 0) {
      return val;
    }
  }
  return fallback;
}
