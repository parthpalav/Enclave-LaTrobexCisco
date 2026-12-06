import type { CrowdState } from '../hooks/useSocket';

/** Plain words for where a crowd number came from and how old it is. */
export function describeCrowd(crowd: CrowdState | null): string {
  if (!crowd) return 'Not connected';
  if (crowd.freshness === 'unavailable') return 'No camera data yet';
  const origin = crowd.source?.kind === 'simulated' ? 'Simulated demo data' : `Camera ${crowd.source?.cameraId ?? ''}`.trim();
  if (crowd.freshness === 'stale') return `Stale · ${origin} · last reading ${Math.round(crowd.ageSeconds ?? 0)}s ago`;
  return `${origin} · ${Math.round(crowd.ageSeconds ?? 0)}s ago`;
}
