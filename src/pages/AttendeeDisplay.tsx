import React, { useEffect } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useSocket } from '../hooks/useSocket';
import { AttendeeWaitingScreen } from '../components/AttendeeWaitingScreen';
import { EmergencyScreen } from '../components/EmergencyScreen';
import { AllClearScreen } from '../components/AllClearScreen';

export const AttendeeDisplay: React.FC = () => {
  const [params] = useSearchParams();
  const audience = params.get('audience') === 'drill' ? 'drill' : 'live';
  const { isConnected, venue, crowd, activeIncident, allClear, reportRendered } = useSocket({
    clientType: 'attendee',
    audience,
  });

  // The clear is reported as rendered only while the all-clear itself is on screen.
  useEffect(() => {
    if (allClear) reportRendered(allClear);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allClear?.id, allClear?.revision]);

  if (activeIncident) {
    return (
      <EmergencyScreen key={activeIncident.id} incident={activeIncident} isConnected={isConnected} onRendered={reportRendered} />
    );
  }

  if (allClear) return <AllClearScreen incident={allClear} />;

  return (
    <AttendeeWaitingScreen
      isConnected={isConnected}
      venueName={venue?.name}
      isDrillAudience={audience === 'drill'}
      crowd={crowd}
    />
  );
};
