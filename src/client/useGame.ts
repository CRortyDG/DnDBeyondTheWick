
import { useCallback, useEffect, useRef, useState } from "react";
import type { View } from "@/shared/projection";
import { api, ApiError, followMove, liveUrl, type Ident } from "./api";
import { swapGatedArt } from "./practiceArt";
import { setForcedLookStyle } from "./ui/PixelLook";

export type Phase = "loading" | "ok" | "taken" | "knocking" | "full" | "invalid" | "no-game" | "error";

export interface GameHook<V extends View = View> {
  phase: Phase;
  view: V | null;
  /** False while the live connection is down (the last view stays on screen). */
  online: boolean;
  error: string | null;
  send: (cmd: object) => Promise<string | null>;
  /** Like send, with the error code and any note from the server. */
  call: (cmd: object) => Promise<CallResult>;
  refresh: () => void;
  retryHello: () => void;
}

export interface CallResult {
  error: string | null;
  code?: string;
  info?: string;
}

/** The live connection asks for a fresh hello at most this often. */
export const HELLO_GAP_MS = 3000;

/**
 * Should an error pushed over the live connection send this screen back
 * through hello? Yes while playing (removed, renamed, lock reset) or waiting at
 * the door; no once it already shows an answer that only the person can change
 * (a taken name, a bad key, no game). Those screens move on when a view arrives
 * instead, e.g. after the DM resets the name lock.
 */
export function rehelloOnError(phase: Phase): boolean {
  return phase === "ok" || phase === "knocking" || phase === "full";
}

type HelloResult = { status: "ok"; view: View } | { status: "moved"; game: string } | { status: Exclude<Phase, "ok" | "loading" | "error"> };

/**
 * Keeps a live, filtered copy of the game for this page.
 * - hello once on load (creates ?player= names)
 * - a WebSocket to the campaign's room pushes our filtered view on every change
 * - coming back to the tab or back online refetches, in case we missed something
 * - if the network drops, the last view stays on screen and we reconnect quietly
 */
export function useGame<V extends View = View>(ident: Ident | null): GameHook<V> {
  const [phase, setPhase] = useState<Phase>("loading");
  const [view, setView] = useState<V | null>(null);
  const [online, setOnline] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const versionRef = useRef(-1);
  const phaseRef = useRef<Phase>("loading");
  const inflight = useRef<Promise<void> | null>(null);
  const again = useRef(false);
  const [helloTick, setHelloTick] = useState(0);

  phaseRef.current = phase;

  const lastRaw = useRef<View | null>(null);
  const accept = useCallback(
    (raw: View) => {
      if (raw.version < versionRef.current) return;
      versionRef.current = raw.version;
      lastRaw.current = raw;
      // The DM's table-wide character art style, read by every character picture on this screen.
      setForcedLookStyle(raw.role === "dm" ? raw.state.lookStyle : "lookStyle" in raw ? raw.lookStyle : undefined);
      // Practice screens can't send the key with an <img>: gated art comes as blobs fetched with it.
      const v = ident?.practice ? swapGatedArt(raw, ident, () => lastRaw.current && setView(swapGatedArt(lastRaw.current, ident, () => {}) as V)) : raw;
      setView(v as V);
    },
    [ident],
  );

  const refresh = useCallback(() => {
    if (!ident) return;
    if (inflight.current) {
      again.current = true;
      return;
    }
    inflight.current = (async () => {
      try {
        accept(await api<View>("/api/view", ident));
        setOnline(true);
      } catch (e) {
        if (e instanceof ApiError && e.status < 500 && e.status !== 429) {
          // We were removed, renamed or locked out: go back through hello.
          setHelloTick((t) => t + 1);
        } else {
          setOnline(false);
        }
      } finally {
        inflight.current = null;
        if (again.current) {
          again.current = false;
          refresh();
        }
      }
    })();
  }, [ident, accept]);

  // hello
  useEffect(() => {
    if (!ident) return;
    let cancelled = false;
    (async () => {
      try {
        const r = await api<HelloResult>("/api/hello", ident, { method: "POST" });
        if (cancelled) return;
        if (r.status === "ok") {
          accept(r.view);
          setPhase("ok");
        } else if (r.status === "moved") {
          // The DM moved the campaign to a new code; this screen's key played here, so follow it.
          followMove(ident, r.game);
          return;
        } else setPhase(r.status);
        setOnline(true);
      } catch (e) {
        if (cancelled) return;
        setError(e instanceof Error ? e.message : String(e));
        setOnline(false);
        // Keep the old view if we had one; otherwise show an error and retry.
        if (phaseRef.current === "loading") setPhase("error");
        // Told to slow down: wait out the minute instead of adding to it.
        const wait = e instanceof ApiError && e.status === 429 ? 20_000 + Math.random() * 10_000 : 4000;
        setTimeout(() => !cancelled && setHelloTick((t) => t + 1), wait);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [ident, accept, helloTick]);

  // live connection
  useEffect(() => {
    if (!ident) return;
    let ws: WebSocket | null = null;
    let closed = false;
    let attempt = 0;
    let lastHeard = Date.now();
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let downTimer: ReturnType<typeof setTimeout> | null = null;
    // Hellos asked for by the live connection, at most one per HELLO_GAP_MS.
    let lastRehello = 0;
    let rehelloTimer: ReturnType<typeof setTimeout> | null = null;
    const rehello = () => {
      if (rehelloTimer) return;
      const wait = Math.max(0, lastRehello + HELLO_GAP_MS - Date.now());
      rehelloTimer = setTimeout(() => {
        rehelloTimer = null;
        if (closed) return;
        lastRehello = Date.now();
        setHelloTick((t) => t + 1);
      }, wait);
    };

    // One WebSocket to the campaign's room. The room pushes this screen its own
    // filtered view whenever the game changes, so there is nothing to refetch.
    // A sleeping campaign costs nothing with the socket open, so it stays open.
    const open = () => {
      if (closed || ws) return;
      const sock = new WebSocket(liveUrl(ident.game, { ...(ident.player ? { player: ident.player } : {}), ...(ident.practice ? { practice: "1" } : {}) }));
      ws = sock;
      sock.onopen = () => {
        attempt = 0;
        lastHeard = Date.now();
        sock.send(JSON.stringify({ t: "auth", key: ident.key }));
      };
      sock.onmessage = (ev) => {
        lastHeard = Date.now();
        if (downTimer) clearTimeout(downTimer);
        downTimer = null;
        setOnline(true);
        if (ev.data === "pong") return;
        let msg: { t?: string; view?: View; status?: number };
        try {
          msg = JSON.parse(String(ev.data)) as typeof msg;
        } catch {
          return;
        }
        if (msg.t === "view" && msg.view) {
          if (phaseRef.current === "ok") accept(msg.view);
          else if (phaseRef.current !== "loading") rehello();
        } else if (msg.t === "error" && (msg.status ?? 500) < 500) {
          // We were removed, renamed or locked out, or we're knocking and the
          // table changed: go back through hello. A screen already showing
          // "taken", "invalid" or "no game" hears this error on every change at
          // the table; asking again would only repeat the answer, and each one
          // counts as a wrong guess, so a busy table locked that address out.
          if (rehelloOnError(phaseRef.current)) rehello();
        }
      };
      sock.onclose = () => {
        if (ws === sock) ws = null;
        if (closed) return;
        if (!downTimer) downTimer = setTimeout(() => setOnline(false), 3000);
        const wait = Math.min(15_000, 1000 * 2 ** attempt++) + Math.random() * 500;
        retryTimer = setTimeout(open, wait);
      };
    };
    open();

    // Keep-alive: the room answers "ping" without waking up. A socket that
    // stops answering (a phone that slept, a dropped Wi-Fi) is replaced.
    const tick = setInterval(() => {
      if (!ws) return;
      if (ws.readyState === WebSocket.OPEN) {
        if (Date.now() - lastHeard > 75_000) {
          ws.close();
          ws = null;
          open();
          return;
        }
        try {
          ws.send("ping");
        } catch {}
      }
    }, 25_000);

    const wake = () => {
      if (document.visibilityState !== "visible") return;
      if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
        if (retryTimer) clearTimeout(retryTimer);
        ws = null;
        attempt = 0;
        open();
      }
      refresh();
    };
    window.addEventListener("online", wake);
    document.addEventListener("visibilitychange", wake);

    return () => {
      closed = true;
      ws?.close();
      clearInterval(tick);
      if (retryTimer) clearTimeout(retryTimer);
      if (downTimer) clearTimeout(downTimer);
      if (rehelloTimer) clearTimeout(rehelloTimer);
      window.removeEventListener("online", wake);
      document.removeEventListener("visibilitychange", wake);
    };
  }, [ident, accept, refresh]);

  const call = useCallback(
    async (cmd: object): Promise<CallResult> => {
      if (!ident) return { error: "Not ready." };
      try {
        const r = await api<{ version: number; info?: string }>("/api/command", ident, { method: "POST", body: JSON.stringify(cmd) });
        // The room pushes the new view over the live connection; fetch it ourselves only if it doesn't arrive.
        if (r.version > versionRef.current) setTimeout(() => r.version > versionRef.current && refresh(), 1500);
        return { error: null, ...(r.info ? { info: r.info } : {}) };
      } catch (e) {
        return { error: e instanceof Error ? e.message : String(e), ...(e instanceof ApiError && e.code ? { code: e.code } : {}) };
      }
    },
    [ident, refresh],
  );
  const send = useCallback(async (cmd: object) => (await call(cmd)).error, [call]);

  const retryHello = useCallback(() => setHelloTick((t) => t + 1), []);

  return { phase, view, online, error, send, call, refresh, retryHello };
}
