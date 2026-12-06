import { useEffect, useRef, useState } from "react";
import type { Analytics, CameraStatus, LiveFrame } from "../types/heatmap";
import { heatmapWsUrl } from "../services/heatmapApi";

interface HeatmapStreamState {
  connected: boolean;
  image?: string;
  rawImage?: string;
  analytics?: Analytics;
  status?: CameraStatus;
}

export function useHeatmapStream(cameraId: string | null): HeatmapStreamState {
  const [state, setState] = useState<HeatmapStreamState>({ connected: false });
  const wsRef = useRef<WebSocket | null>(null);
  const retryRef = useRef<number>(1000);

  useEffect(() => {
    // Never carry a previous camera's picture or count over to a new selection.
    setState({ connected: false });
    if (!cameraId) return;

    let closed = false;
    let timer: ReturnType<typeof setTimeout>;
    // The server sends a frame or a status at least once a second. Silence means the transport is
    // stuck even if the socket still looks open, so close it and reconnect.
    let heardAt = Date.now();
    const watchdog = setInterval(() => {
      if (wsRef.current?.readyState === WebSocket.OPEN && Date.now() - heardAt > 5000) wsRef.current.close();
    }, 1000);

    const connect = () => {
      try {
        const ws = new WebSocket(heatmapWsUrl(cameraId));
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
              // The camera was removed: drop its picture and numbers; the reconnect finds out if it returns.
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
          setState((s) => ({ ...s, connected: false }));
          if (!closed) {
            timer = setTimeout(connect, retryRef.current);
            retryRef.current = Math.min(retryRef.current * 1.5, 8000);
          }
        };

        ws.onerror = () => ws.close();
      } catch {
        setState((s) => ({ ...s, connected: false }));
        if (!closed) {
          timer = setTimeout(connect, retryRef.current);
          retryRef.current = Math.min(retryRef.current * 1.5, 8000);
        }
      }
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
