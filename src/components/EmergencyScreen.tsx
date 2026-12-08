import React, { useEffect, useRef } from 'react';
import { AlertOctagon, Flame, Navigation, Cross, Loader2, AlertCircle, Activity } from 'lucide-react';
import type { Incident } from '../hooks/useSocket';
import { useHospitalNavigation } from '../hooks/useHospitalNavigation';

interface EmergencyScreenProps {
  incident: Incident;
  isConnected: boolean;
  onRendered?: (incident: Incident) => void;
}

export const EmergencyScreen: React.FC<EmergencyScreenProps> = ({ incident, isConnected, onRendered }) => {
  const audioCtxRef = useRef<AudioContext | null>(null);
  const {
    isLoading,
    statusText,
    errorMessage,
    fallbackUrl,
    navigateToNearestHospital,
  } = useHospitalNavigation();
  // Every revision (a phase change too) is reported once it is on screen.
  useEffect(() => {
    onRendered?.(incident);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [incident.revision]);

  useEffect(() => {
    // 1. Device Vibration
    if (typeof window !== 'undefined' && 'vibrate' in navigator) {
      try {
        navigator.vibrate([300, 100, 300, 100, 600]);
      } catch {
        // Fail gracefully if blocked by device permissions
      }
    }

    // 2. Web Audio Alarm Sound Synthesizer
    try {
      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (AudioCtx) {
        const ctx = new AudioCtx();
        audioCtxRef.current = ctx;

        const osc = ctx.createOscillator();
        const gain = ctx.createGain();

        osc.type = 'sawtooth';
        osc.frequency.setValueAtTime(880, ctx.currentTime); // A5 note
        osc.frequency.exponentialRampToValueAtTime(440, ctx.currentTime + 0.5);

        gain.gain.setValueAtTime(0.3, ctx.currentTime);

        osc.connect(gain);
        gain.connect(ctx.destination);

        osc.start();
        osc.stop(ctx.currentTime + 1.2);
      }
    } catch {
      // Fail gracefully if autoplay is restricted by browser policy
    }

    return () => {
      if (audioCtxRef.current) {
        audioCtxRef.current.close().catch(() => {});
      }
    };
  }, []);

  const { message, mode } = incident;
  const point = message.assemblyPoint;
  const isDrill = mode === 'drill';
  const isEarthquake = incident.hazard === 'EARTHQUAKE';
  const mapsUrl = point
    ? `https://www.google.com/maps/dir/?api=1&destination=${point.latitude},${point.longitude}`
    : null;
  const formattedTime = new Date(incident.raisedAt).toLocaleTimeString();
  // During an earthquake people stay put; routes appear only when an operator moves the incident on.
  const showRoutes = incident.phase !== 'shelter';
  // A drill must never ring real venue security or send people to hospital.
  const showHelpActions = !isDrill;
  const bannerTitle = `${isDrill ? 'DRILL · ' : ''}${message.title}`;
  const headline = message.headline;
  const bodyCopy = message.body;
  const detailCopy = message.detail;

  return (
    <div
      role="alert"
      className={`min-h-screen w-screen text-white flex flex-col justify-between p-5 overflow-y-auto font-sans border-4 ${
        isDrill ? 'bg-amber-950 border-amber-500' : 'bg-red-950 border-red-600 motion-safe:animate-pulse'
      }`}
    >
      {!isConnected && (
        <p role="status" className="mb-3 rounded-xl bg-slate-900 border border-slate-500 px-3 py-2 text-center text-sm font-bold text-white">
          Connection lost. This alert may be out of date. Follow staff directions.
        </p>
      )}
      {isDrill && (
        <p className="mb-3 rounded-xl bg-amber-500 px-3 py-2 text-center text-sm font-black uppercase tracking-widest text-amber-950">
          Drill · this is an exercise, not a real emergency
        </p>
      )}
      {/* Top Warning Banner */}
      <div className="flex items-center justify-center space-x-3 bg-red-900/90 border border-red-500/60 px-4 py-3 rounded-2xl shadow-2xl shrink-0">
        <AlertOctagon className="w-7 h-7 text-red-100 animate-bounce shrink-0" />
        <h1 className="text-xl font-black tracking-wider text-white uppercase">
          {bannerTitle}
        </h1>
      </div>

      {/* Center Evacuation Message */}
      <main className="flex-1 flex flex-col items-center justify-center text-center px-3 my-auto py-4 space-y-4">
        <div className="w-16 h-16 rounded-full bg-red-900/80 border-2 border-red-400 flex items-center justify-center shadow-2xl shadow-red-900 shrink-0">
          {isEarthquake ? (
            <Activity className="w-9 h-9 text-amber-200 animate-ping" />
          ) : (
            <Flame className="w-9 h-9 text-red-200 animate-ping" />
          )}
        </div>

        <div className="space-y-1.5">
          <h2 className="text-2xl font-black tracking-tight text-red-100 leading-tight">
            {headline}
          </h2>
          <p className="text-base font-bold text-white max-w-sm leading-snug">
            {bodyCopy}
          </p>
          <p className="text-xs text-red-200 font-medium max-w-xs">
            {detailCopy}
          </p>
        </div>

        {/* Safety Directives & Location */}
        <div className="bg-red-900/70 border border-red-500/50 p-2.5 rounded-2xl max-w-xs w-full shadow-inner space-y-0.5">
          <p className="text-xs font-black text-amber-200 uppercase tracking-widest flex items-center justify-center gap-1">
            <span aria-hidden="true">📍</span>
            <span>{message.venueName}</span>
          </p>
          <p className="text-xs font-bold text-red-100 uppercase tracking-widest mt-1">
            Do not run. Do not push.
          </p>
          <p className="text-[11px] text-red-200">
            {point ? `Assembly area: ${point.name}${point.note ? `. ${point.note}` : ''}` : 'Follow staff directions to a safe area.'}
          </p>
          {showRoutes && message.accessibleAlternative && (
            <p className="text-[11px] font-bold text-red-100">
              Step-free: {message.accessibleAlternative.name}
              {message.accessibleAlternative.note ? `. ${message.accessibleAlternative.note}` : ''}
            </p>
          )}
        </div>

        {/* Divider */}
        <div className="w-full max-w-xs border-t border-red-500/40 my-1" />

        {/* Evacuation & Medical Navigation Actions */}
        <div className="w-full max-w-xs flex flex-col items-center space-y-2.5">
          <div className="flex items-center space-x-1.5 text-white">
            <Navigation className="w-4 h-4 text-white" />
            <h3 className="text-sm font-bold tracking-wide">Safe Evacuation & Medical Help</h3>
          </div>

          {!showRoutes && (
            <p className="w-full py-3 px-4 bg-amber-200 text-slate-900 font-extrabold text-sm rounded-2xl border border-amber-400 text-center">
              Stay where you are. Directions will appear here when staff say it is safe to move.
            </p>
          )}

          {showRoutes && mapsUrl && (
            <a
              href={mapsUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="w-full py-3 px-4 bg-white hover:bg-slate-100 text-slate-900 font-extrabold text-sm rounded-2xl shadow-2xl border border-red-200 transition-all duration-150 active:scale-[0.98] flex items-center justify-center space-x-2"
            >
              <span aria-hidden="true">🗺️</span>
              <span>Directions to {point?.name}</span>
            </a>
          )}
          {showHelpActions && message.helpContact && (
            <a
              href={`tel:${message.helpContact.phone}`}
              className="w-full py-3 px-4 bg-red-900 hover:bg-red-800 text-white font-bold text-sm rounded-2xl border border-red-400 flex items-center justify-center"
            >
              Call {message.helpContact.label} ({message.helpContact.phone})
            </a>
          )}

          {/* Find Medical Help Button (Automated Hospital Locator) */}
          {showHelpActions && showRoutes && (
          <button
            onClick={navigateToNearestHospital}
            disabled={isLoading}
            className={`w-full py-3 px-4 bg-white hover:bg-slate-100 text-slate-900 font-extrabold text-sm rounded-2xl shadow-2xl border border-red-200 transition-all duration-150 active:scale-[0.98] cursor-pointer flex items-center justify-center space-x-2 ${
              isLoading ? 'opacity-90 cursor-wait' : ''
            }`}
            aria-label="Search for nearby hospitals and navigate to the nearest hospital automatically"
          >
            {isLoading ? (
              <Loader2 className="w-4 h-4 text-red-600 animate-spin shrink-0" />
            ) : (
              <Cross className="w-4 h-4 text-red-600 fill-red-600 shrink-0" />
            )}
            <span>{isLoading ? (statusText || 'Locating nearest hospital...') : 'Find Medical Help'}</span>
          </button>
          )}

          {/* Real-time Status / Error Messages */}
          {statusText && !errorMessage && (
            <div className="text-[11px] font-semibold text-amber-200 bg-red-900/60 border border-amber-500/30 px-3 py-1.5 rounded-xl w-full text-center animate-fadeIn">
              {statusText}
            </div>
          )}

          {errorMessage && (
            <div className="text-[11px] font-semibold text-red-200 bg-red-900/90 border border-red-400 px-3 py-1.5 rounded-xl w-full text-center flex items-center justify-center space-x-1.5 shadow-lg animate-fadeIn">
              <AlertCircle className="w-3.5 h-3.5 text-red-300 shrink-0" />
              <span>{errorMessage}</span>
            </div>
          )}
          {fallbackUrl && (
            <a
              href={fallbackUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="w-full py-2 px-4 bg-white text-slate-900 font-bold text-sm rounded-2xl text-center underline"
            >
              Open the map
            </a>
          )}
        </div>
      </main>

      {/* Footer Timestamp */}
      <footer className="text-center bg-red-900/50 py-2 rounded-xl border border-red-800 shrink-0">
        <p className="text-xs font-mono text-red-200">
          Raised at <span className="font-bold text-white">{formattedTime}</span>
        </p>
      </footer>
    </div>
  );
};
