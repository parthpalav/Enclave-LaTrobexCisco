import type { CrowdState } from '../hooks/useSocket';

/** Plain words for where a crowd number came from, what it covers and how old it is. */
export function describeCrowd(crowd: CrowdState | null): string {
  if (!crowd) return 'Not connected';
  if (crowd.freshness === 'unavailable') {
    const why = crowd.reason && crowd.reason !== 'no_reading' ? ` · ${crowd.reason.replace(/_/g, ' ')}` : '';
    return crowd.count === null ? `No camera data yet${why}` : `Camera data unavailable${why}`;
  }
  const age = `${Math.round(crowd.ageSeconds ?? 0)}s ago`;
  const area = crowd.scope === 'venue' ? 'whole venue' : crowd.scopeName;
  if (crowd.freshness === 'simulated') return `Simulated demo data · not live · ${age}`;
  if (crowd.freshness === 'recording') return `Recorded footage · not live · ${area} · ${age}`;
  const origin = `Camera ${crowd.source?.cameraId ?? ''}`.trim();
  if (crowd.freshness === 'stale') return `Stale · ${origin} · last reading ${age}`;
  return `${origin} · ${area} · ${age}${crowd.capacity ? '' : ' · no capacity set'}`;
}
