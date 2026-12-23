// What the probe of a paid API sent, so the paid request repeats it. Kept in
// memory only: headers can hold the agent's own API keys, which are never
// written to disk. After a restart the agent passes them again.

export interface Probe {
  headers: Record<string, string>;
  body?: string;
  /** How long the API says a paid answer takes; undefined when its offer doesn't say. */
  maxTimeoutSeconds?: number;
}

/** More open probes than an agent has; the oldest go first. */
const MAX_PROBES = 200;

const probes = new Map<string, Probe>();

export function rememberProbe(fetchId: string, probe: Probe): void {
  probes.set(fetchId, probe);
  for (const id of probes.keys()) {
    if (probes.size <= MAX_PROBES) break;
    probes.delete(id);
  }
}

export function probeOf(fetchId: string): Probe | undefined {
  return probes.get(fetchId);
}

export function forgetProbe(fetchId: string): void {
  probes.delete(fetchId);
}
