export interface BreakerOptions {
  /** Consecutive unhealthy failures that open the circuit. */
  failureThreshold: number;
  /** How long the circuit stays open before one trial call is let through. */
  cooldownMs: number;
  now?: () => number;
}

type State = { kind: 'closed'; failures: number } | { kind: 'open'; until: number } | { kind: 'half_open' };

/**
 * Per-process circuit breakers, one per provider+model. Each app instance keeps its own,
 * so an outage is detected locally without a shared store and the map stays as small as the model list.
 */
export class CircuitBreakers {
  readonly #states = new Map<string, State>();
  readonly #opts: Required<BreakerOptions>;

  constructor(opts: BreakerOptions) {
    this.#opts = { now: Date.now, ...opts };
  }

  /** True when a call may go ahead. Moving from open to half-open lets exactly one trial call through. */
  tryAcquire(key: string): boolean {
    const state = this.#states.get(key);
    if (!state || state.kind === 'closed') return true;
    if (state.kind === 'half_open') return false;
    if (this.#opts.now() < state.until) return false;
    this.#states.set(key, { kind: 'half_open' });
    return true;
  }

  onSuccess(key: string): void {
    this.#states.delete(key);
  }

  onFailure(key: string): void {
    const state = this.#states.get(key) ?? { kind: 'closed', failures: 0 };
    const failures = state.kind === 'closed' ? state.failures + 1 : this.#opts.failureThreshold;
    if (failures >= this.#opts.failureThreshold) {
      this.#states.set(key, { kind: 'open', until: this.#opts.now() + this.#opts.cooldownMs });
    } else {
      this.#states.set(key, { kind: 'closed', failures });
    }
  }

  /** A trial call that ended without a health verdict (e.g. a bad request) must not leave the circuit stuck half-open. */
  onNeutral(key: string): void {
    if (this.#states.get(key)?.kind === 'half_open') this.#states.delete(key);
  }

  state(key: string): 'closed' | 'open' | 'half_open' {
    return this.#states.get(key)?.kind ?? 'closed';
  }
}
