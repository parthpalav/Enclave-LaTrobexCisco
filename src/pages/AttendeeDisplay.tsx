import React, { useEffect } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useSocket } from '../hooks/useSocket';
import { AttendeeWaitingScreen } from '../components/AttendeeWaitingScreen';
import { EmergencyScreen } from '../components/EmergencyScreen';

export const AttendeeDisplay: React.FC = () => {
  const [params] = useSearchParams();
  const audience = params.get('audience') === 'drill' ? 'drill' : 'live';
  const { isConnected, venue, crowd, ownIncident, activeIncident, reportRendered } = useSocket({
    clientType: 'attendee',
    audience,
  });

  // The all-clear is confirmed as shown too, once the waiting screen is back.
  const clearedRevision = ownIncident?.state === 'cleared' ? ownIncident : null;
  useEffect(() => {
    if (clearedRevision) reportRendered(clearedRevision);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clearedRevision?.id, clearedRevision?.revision]);

  if (activeIncident) {
    return (
      <EmergencyScreen key={activeIncident.id} incident={activeIncident} isConnected={isConnected} onRendered={reportRendered} />
    );
  }

  return (
    <AttendeeWaitingScreen
      isConnected={isConnected}
      venueName={venue?.name}
      isDrillAudience={audience === 'drill'}
      crowd={crowd}
    />
  );
};
