export type ProviderErrorCode =
  | 'no_key' | 'auth' | 'forbidden' | 'rate_limit' | 'model_unavailable' | 'bad_request'
  | 'timeout' | 'cancelled' | 'unreachable' | 'upstream' | 'empty' | 'malformed';

/** Safe, user-readable provider error. Never contains headers, keys or request bodies. */
export class ProviderError extends Error {
  constructor(public code: ProviderErrorCode, message: string, public status = 502) { super(message); this.name = 'ProviderError'; }
}

const LABEL: Record<string, string> = { nvidia: 'NVIDIA', ollama: 'Ollama' };

/** Map an upstream HTTP status to a normalised error. `detail` is only used for the non-secret hint. */
export function fromHttp(provider: string, status: number, detail = ''): ProviderError {
  const p = LABEL[provider] ?? provider;
  const hint = detail.replace(/nvapi-[A-Za-z0-9_-]+/g, '[key]').slice(0, 160);
  if (status === 401) return new ProviderError('auth', `${p} rejected the API key (401). Check that the key is correct, active and not expired.`, 401);
  if (status === 403) return new ProviderError('forbidden', `${p} refused access (403). Your account may not have access to this model.`, 403);
  if (status === 404) return new ProviderError('model_unavailable', `${p} could not find this model (404). Pick another model in AI Settings.`, 404);
  if (status === 408 || status === 504) return new ProviderError('timeout', `${p} timed out (${status}). Try again.`, 504);
  if (status === 429) return new ProviderError('rate_limit', `${p} rate limit or quota reached (429). Wait a moment and retry. Free API credits are limited.`, 429);
  if (status === 400 || status === 422) return new ProviderError('bad_request', `${p} rejected the request (${status})${hint ? ': ' + hint : ''}`, 400);
  return new ProviderError('upstream', `${p} returned an error (${status}).`, 502);
}

export function fromNetwork(provider: string, e: unknown, cancelled: boolean): ProviderError {
  const p = LABEL[provider] ?? provider;
  const n = (e as Error)?.name;
  if (cancelled) return new ProviderError('cancelled', 'Stopped.', 499);
  if (n === 'TimeoutError' || n === 'AbortError') return new ProviderError('timeout', `${p} did not answer in time.`, 504);
  if (provider === 'ollama') return new ProviderError('unreachable', 'Cannot reach Ollama. Make sure Ollama is running, or switch to NVIDIA in AI Settings.', 503);
  return new ProviderError('unreachable', `Cannot reach ${p}. Check your internet connection.`, 503);
}
