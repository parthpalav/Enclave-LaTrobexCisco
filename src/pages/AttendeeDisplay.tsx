import React from 'react';
import { useSearchParams } from 'react-router-dom';
import { useSocket } from '../hooks/useSocket';
import { AttendeeWaitingScreen } from '../components/AttendeeWaitingScreen';
import { EmergencyScreen } from '../components/EmergencyScreen';

export const AttendeeDisplay: React.FC = () => {
  const [params] = useSearchParams();
  const audience = params.get('audience') === 'drill' ? 'drill' : 'live';
  const { isConnected, venue, crowdCount, crowdStatus, activeIncident, reportRendered } = useSocket({
    clientType: 'attendee',
    audience,
  });

  if (activeIncident) {
    return <EmergencyScreen key={activeIncident.id} incident={activeIncident} onRendered={reportRendered} />;
  }

  return (
    <AttendeeWaitingScreen
      isConnected={isConnected}
      venueName={venue?.name}
      isDrillAudience={audience === 'drill'}
      crowdCount={crowdCount}
      crowdStatus={crowdStatus}
    />
  );
};
