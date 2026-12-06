import { useEffect, useRef, useState } from "react";
import type { Analytics, CameraStatus, LiveFrame } from "../types";
import { wsUrl } from "../services/api";

interface LiveState {
  connected: boolean;
  image?: string;
  rawImage?: string;
  analytics?: Analytics;
  status?: CameraStatus;
}

/**
 * Subscribe to the backend WebSocket for a camera and expose the latest
 * heatmap image + analytics. Auto-reconnects with backoff.
 *
 * Follows the same contract as the main dashboard: a `status` message updates
 * the camera state, `closed` means the camera was removed, and five seconds of
 * silence counts as a stuck transport. In each of those cases the old picture
 * and numbers are dropped rather than left on screen as if current.
 */
export function useLiveStream(cameraId: string | null): LiveState {
  const [state, setState] = useState<LiveState>({ connected: false });
  const wsRef = useRef<WebSocket | null>(null);
  const retryRef = useRef<number>(1000);

  useEffect(() => {
    setState({ connected: false });
    if (!cameraId) return;

    let closed = false;
    let timer: ReturnType<typeof setTimeout>;
    let heardAt = Date.now();
    const watchdog = setInterval(() => {
      if (wsRef.current?.readyState === WebSocket.OPEN && Date.now() - heardAt > 5000) wsRef.current.close();
    }, 1000);

    const connect = () => {
      const ws = new WebSocket(wsUrl(cameraId));
      wsRef.current = ws;

      ws.onopen = () => {
        heardAt = Date.now();
        retryRef.current = 1000;
        setState((s) => ({ ...s, connected: true }));
      };

      ws.onmessage = (ev) => {
        heardAt = Date.now();
        try {
          const msg = JSON.parse(ev.data) as
            | LiveFrame
            | { error: string }
            | { type: "status"; status: CameraStatus }
            | { type: "closed"; reason: string };
          if ("error" in msg) return;
          if ("type" in msg && msg.type === "closed") {
            setState({ connected: false });
            return;
          }
          if ("type" in msg && msg.type === "status") {
            setState((s) => ({ ...s, connected: true, status: msg.status }));
            return;
          }
          const frame = msg as LiveFrame;
          setState({
            connected: true,
            image: frame.image,
            rawImage: frame.raw_image,
            analytics: frame.analytics,
            status: frame.status,
          });
        } catch {
          /* ignore malformed frames */
        }
      };

      ws.onclose = () => {
        setState({ connected: false });
        if (!closed) {
          timer = setTimeout(connect, retryRef.current);
          retryRef.current = Math.min(retryRef.current * 1.5, 8000);
        }
      };

      ws.onerror = () => ws.close();
    };

    connect();

    return () => {
      closed = true;
      clearTimeout(timer);
      clearInterval(watchdog);
      wsRef.current?.close();
    };
  }, [cameraId]);

  return state;
}
