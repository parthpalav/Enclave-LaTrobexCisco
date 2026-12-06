import { useState, useCallback } from 'react';
import { getUserLocation, fetchNearestHospital, HospitalInfo } from '../services/hospitalLocator';

export interface UseHospitalNavigationReturn {
  isLoading: boolean;
  statusText: string | null;
  hospitalName: string | null;
  errorMessage: string | null;
  /** Set when the browser blocked the new tab, so the screen can offer a plain link instead. */
  fallbackUrl: string | null;
  navigateToNearestHospital: () => Promise<void>;
  clearError: () => void;
}

export function useHospitalNavigation(): UseHospitalNavigationReturn {
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [statusText, setStatusText] = useState<string | null>(null);
  const [hospitalName, setHospitalName] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [fallbackUrl, setFallbackUrl] = useState<string | null>(null);

  const clearError = useCallback(() => {
    setErrorMessage(null);
  }, []);

  const navigateToNearestHospital = useCallback(async () => {
    // Open the tab inside the click: browsers block window.open after an await.
    const tab = window.open('about:blank', '_blank');
    if (tab) tab.opener = null;
    const go = (url: string) => {
      if (tab && !tab.closed) tab.location.href = url;
      else {
        setErrorMessage('Your browser blocked the map tab.');
        setFallbackUrl(url);
      }
    };

    setIsLoading(true);
    setErrorMessage(null);
    setFallbackUrl(null);
    setHospitalName(null);

    try {
      setStatusText('Locating you...');
      const coords = await getUserLocation();

      setStatusText('Finding nearest hospital...');
      const nearestHospital: HospitalInfo | null = await fetchNearestHospital(coords).catch(() => null);

      if (nearestHospital) {
        setHospitalName(nearestHospital.name);
        setStatusText(`Nearest hospital found: ${nearestHospital.name}`);
        go(
          `https://www.google.com/maps/dir/?api=1&origin=${coords.latitude},${coords.longitude}` +
            `&destination=${nearestHospital.latitude},${nearestHospital.longitude}&travelmode=driving`,
        );
      } else {
        // Lookup failed or nothing within range: let the map search around the user.
        setStatusText('Opening nearby medical search...');
        go(`https://www.google.com/maps/search/hospital/@${coords.latitude},${coords.longitude},14z`);
      }
    } catch (err) {
      // No location (denied or unsupported): a plain map search still finds help nearby.
      setErrorMessage(err instanceof Error ? err.message : 'Could not get your location.');
      go('https://www.google.com/maps/search/hospital+near+me');
    } finally {
      setIsLoading(false);
      setTimeout(() => setStatusText(null), 2000);
    }
  }, []);

  return {
    isLoading,
    statusText,
    hospitalName,
    errorMessage,
    fallbackUrl,
    navigateToNearestHospital,
    clearError,
  };
}
