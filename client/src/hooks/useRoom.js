import { useCallback, useEffect, useRef, useState } from "react";
import { socket } from "../socket";
import { SERVER_URL, FORCE_RELAY } from "../config";

const RTC_CONFIG = {
  iceServers: [{ urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"] }],
};

// AbortSignal.timeout() is missing on older phone browsers, so the timeout is built by hand
async function fetchRtcConfig() {
  let timer;
  try {
    const ctrl = new AbortController();
    timer = setTimeout(() => ctrl.abort(), 6000);
    const r = await fetch(`${SERVER_URL}/api/ice`, { signal: ctrl.signal });
    const { iceServers } = await r.json();
    return iceServers?.length ? { iceServers } : RTC_CONFIG;
  } catch {
    return RTC_CONFIG;
  } finally {
    clearTimeout(timer);
  }
}

async function getMedia() {
  try {
    return await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } },
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
  } catch (err) {
    try {
      return await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      throw err;
    }
  }
}

// One brand-new mic or camera track
async function getFresh(kind, extra = {}) {
  const constraints =
    kind === "audio"
      ? { audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } }
      : { video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 }, ...extra } };
  const s = await navigator.mediaDevices.getUserMedia(constraints);
  return s.getTracks()[0];
}

export function useRoom(code, name) {
  const [status, setStatus] = useState("joining"); // joining | joined | reconnecting | error
  const [error, setError] = useState("");
  const [localStream, setLocalStream] = useState(null);
  const [peers, setPeers] = useState({}); // id -> { id, name, stream, conn }
  const [hostId, setHostId] = useState(null);
  const [selfId, setSelfId] = useState(null);
  const [micOn, setMicOn] = useState(true);
  const [camOn, setCamOn] = useState(true);
  const [facing, setFacing] = useState("user"); // "user" = front camera, "environment" = back
  const [watch, setWatch] = useState(null);
  const [controllers, setControllers] = useState([]);
  const [talking, setTalking] = useState(false);
  const [openMic, setOpenMic] = useState(false); // keep mic open during a movie (no holding)

  const localRef = useRef(null);
  const applyQualityRef = useRef(null);
  const reacquireRef = useRef(null);
  const flipRef = useRef(null);
  const watchingRef = useRef(false);
  const prevWatchingRef = useRef(null);
  const micBeforeRef = useRef(true);
  const openMicRef = useRef(false);
  const facingRef = useRef("user");
  const releaseTimer = useRef(null);

  useEffect(() => {
    let cancelled = false;
    let local = null;
    let rtcConfig = RTC_CONFIG;
    let busy = false;
    const pcs = new Map();
    const queues = new Map();
    const callers = new Set(); // peers that I called (I'm the one who restarts a failed connection)
    const lastHeal = { audio: 0, video: 0 };

    // While a movie plays, send smaller camera video so CPU + upload stay free for audio
    const applyQuality = () => {
      const watching = watchingRef.current;
      pcs.forEach((pc) => {
        pc.getSenders().forEach((sender) => {
          if (!sender.track) return;
          try {
            const params = sender.getParameters();
            if (!params.encodings?.length) params.encodings = [{}];
            const enc = params.encodings[0];
            if (sender.track.kind === "video") {
              enc.maxBitrate = watching ? 150_000 : 1_200_000;
              enc.maxFramerate = watching ? 15 : 30;
              enc.scaleResolutionDownBy = watching ? 2 : 1;
              enc.priority = watching ? "low" : "medium";
              enc.networkPriority = watching ? "low" : "medium";
            } else {
              enc.priority = "high";
              enc.networkPriority = "high";
            }
            sender.setParameters(params).catch(() => {});
          } catch {
            /* unsupported, ignore */
          }
        });
      });
    };
    applyQualityRef.current = applyQuality;

    /* ----- mic / camera self-healing ----- */
    // Put a fresh track into the local stream AND into every live call (no renegotiation needed)
    const swapTrack = async (kind, fresh, old) => {
      fresh.enabled = old ? old.enabled : true;
      if (kind === "audio") fresh.contentHint = "speech";
      await Promise.all(
        [...pcs.values()].map((pc) => {
          const tr = pc.getTransceivers().find((t) => t.receiver.track?.kind === kind);
          return tr ? tr.sender.replaceTrack(fresh).catch(() => {}) : null;
        })
      );
      const current = local.getTracks().find((t) => t.kind === kind);
      if (current) {
        local.removeTrack(current);
        current.stop();
      }
      local.addTrack(fresh);
      watchTrack(fresh);
      applyQuality();
    };

    const reacquire = async (kind, { stopFirst = false } = {}) => {
      if (busy || cancelled || !local) return false;
      busy = true;
      try {
        const old = local.getTracks().find((t) => t.kind === kind);
        if (stopFirst) old?.stop(); // release a stuck device before asking again
        const fresh = await getFresh(kind);
        if (cancelled) {
          fresh.stop();
          return false;
        }
        await swapTrack(kind, fresh, old);
        if (kind === "audio") setMicOn(fresh.enabled);
        return true;
      } catch (e) {
        console.warn("reacquire failed", kind, e);
        return false;
      } finally {
        busy = false;
      }
    };
    reacquireRef.current = reacquire;

    const heal = (kind) => {
      if (Date.now() - lastHeal[kind] < 4000) return;
      lastHeal[kind] = Date.now();
      reacquire(kind, { stopFirst: true });
    };

    function watchTrack(t) {
      t.onended = () => !cancelled && heal(t.kind);
      t.onmute = () =>
        setTimeout(() => {
          if (!cancelled && t.muted && t.readyState === "live" && local.getTracks().includes(t)) heal(t.kind);
        }, 1500);
    }

    const onVisible = () => {
      if (document.visibilityState !== "visible" || !local) return;
      setTimeout(() => {
        local?.getTracks().forEach((t) => {
          if (t.readyState !== "live" || t.muted) heal(t.kind);
        });
      }, 600);
    };
    document.addEventListener("visibilitychange", onVisible);

    // Front <-> back camera (or next camera on a laptop)
    flipRef.current = async () => {
      if (busy || !local) return "busy";
      const old = local.getVideoTracks()[0];
      if (!old) return "none";
      busy = true;
      const wasFacing = facingRef.current;
      const next = wasFacing === "user" ? "environment" : "user";
      const wasId = old.getSettings().deviceId;
      try {
        old.stop(); // most phones can't open two cameras at the same time
        let fresh;
        let usedFacing = true;
        try {
          fresh = await getFresh("video", { facingMode: { exact: next } });
        } catch {
          usedFacing = false;
          const devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "videoinput");
          if (devs.length < 2) throw new Error("single");
          const idx = devs.findIndex((d) => d.deviceId === wasId);
          fresh = await getFresh("video", { deviceId: { exact: devs[(idx + 1) % devs.length].deviceId } });
        }
        await swapTrack("video", fresh, old);
        const f = fresh.getSettings().facingMode;
        const nf = f === "environment" || f === "user" ? f : usedFacing ? next : "user";
        facingRef.current = nf;
        setFacing(nf);
        return "ok";
      } catch (e) {
        try {
          // bring the old camera back
          const back = await getFresh("video", wasId ? { deviceId: { exact: wasId } } : { facingMode: wasFacing });
          await swapTrack("video", back, old);
        } catch {
          /* nothing more to do */
        }
        return e?.message === "single" ? "single" : "error";
      } finally {
        busy = false;
      }
    };

    /* ----- peers ----- */
    const upsertPeer = (id, patch) =>
      setPeers((prev) => ({
        ...prev,
        [id]: { id, name: "Guest", stream: null, conn: "new", ...prev[id], ...patch },
      }));

    const dropPeer = (id) => {
      pcs.get(id)?.close();
      pcs.delete(id);
      queues.delete(id);
      callers.delete(id);
      setPeers((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
    };

    // Re-do the network path of a broken connection (only the side that originally called does it)
    const restartIce = async (id) => {
      const pc = pcs.get(id);
      if (!pc || !callers.has(id) || pc.signalingState !== "stable") return;
      try {
        const offer = await pc.createOffer({ iceRestart: true });
        await pc.setLocalDescription(offer);
        socket.emit("signal", { to: id, data: { description: pc.localDescription } });
      } catch (e) {
        console.warn("ice restart failed", e);
      }
    };

    const makePC = (id) => {
      const pc = new RTCPeerConnection(rtcConfig);
      pcs.set(id, pc);
      local.getTracks().forEach((t) => pc.addTrack(t, local));
      pc.onicecandidate = (e) => {
        if (e.candidate) socket.emit("signal", { to: id, data: { candidate: e.candidate } });
      };
      pc.ontrack = (e) => {
        if (pcs.get(id) === pc) upsertPeer(id, { stream: e.streams[0] });
      };
      pc.onconnectionstatechange = () => {
        if (pcs.get(id) !== pc) return;
        upsertPeer(id, { conn: pc.connectionState });
        if (pc.connectionState === "connected") applyQuality();
        if (pc.connectionState === "failed") restartIce(id);
        if (pc.connectionState === "disconnected") {
          setTimeout(() => {
            if (pcs.get(id) === pc && pc.connectionState === "disconnected") restartIce(id);
          }, 4000);
        }
      };
      return pc;
    };

    const callPeer = async (id) => {
      callers.add(id);
      const pc = makePC(id);
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      socket.emit("signal", { to: id, data: { description: pc.localDescription } });
    };

    const handleSignal = async ({ from, data }) => {
      let pc = pcs.get(from);
      if (data.description) {
        if (!pc) pc = makePC(from);
        await pc.setRemoteDescription(data.description);
        if (data.description.type === "offer") {
          const answer = await pc.createAnswer();
          await pc.setLocalDescription(answer);
          socket.emit("signal", { to: from, data: { description: pc.localDescription } });
        }
      } else if (data.candidate && pc) {
        await pc.addIceCandidate(data.candidate).catch(() => {});
      }
    };

    const onSignal = (msg) => {
      const prev = queues.get(msg.from) || Promise.resolve();
      queues.set(
        msg.from,
        prev.then(() => handleSignal(msg)).catch((e) => console.warn("signal error", e))
      );
    };

    const onPeerJoined = ({ id, name }) => upsertPeer(id, { name });
    const onPeerLeft = ({ id }) => dropPeer(id);
    const onHostChanged = ({ hostId }) => setHostId(hostId);
    const onWatch = (s) => setWatch(s ? { ...s } : null);
    const onPerm = ({ controllers }) => setControllers(controllers || []);
    const onDisconnect = () => !cancelled && setStatus("reconnecting");

    const join = () => {
      pcs.forEach((pc) => pc.close());
      pcs.clear();
      queues.clear();
      callers.clear();
      setPeers({});

      socket.emit("room:join", { code, name }, (res) => {
        if (cancelled) return;
        if (!res.ok) {
          setError(res.error);
          setStatus("error");
          return;
        }
        setSelfId(res.selfId);
        setHostId(res.hostId);
        setWatch(res.watch ? { ...res.watch } : null);
        setControllers(res.controllers || []);
        res.peers.forEach((p) => upsertPeer(p.id, { name: p.name }));
        setStatus("joined");
        res.peers.forEach((p) => callPeer(p.id).catch((e) => console.warn("call error", e)));
      });
    };

    (async () => {
      try {
        if (!navigator.mediaDevices?.getUserMedia) {
          throw new Error("Camera access needs HTTPS (or localhost). Open the app via localhost or an https link.");
        }
        rtcConfig = await fetchRtcConfig();
        if (FORCE_RELAY) rtcConfig = { ...rtcConfig, iceTransportPolicy: "relay" };

        local = await getMedia();
        if (cancelled) {
          local.getTracks().forEach((t) => t.stop());
          return;
        }
        local.getAudioTracks().forEach((t) => { t.contentHint = "speech"; });
        local.getTracks().forEach(watchTrack);
        const f = local.getVideoTracks()[0]?.getSettings().facingMode;
        facingRef.current = f === "environment" ? "environment" : "user";
        setFacing(facingRef.current);

        localRef.current = local;
        setLocalStream(local);
        setCamOn(local.getVideoTracks().length > 0);
        setMicOn(local.getAudioTracks().length > 0);

        socket.on("signal", onSignal);
        socket.on("peer:joined", onPeerJoined);
        socket.on("peer:left", onPeerLeft);
        socket.on("host:changed", onHostChanged);
        socket.on("watch:update", onWatch);
        socket.on("perm:update", onPerm);
        socket.on("disconnect", onDisconnect);
        socket.on("connect", join);
        socket.on("connect_error", () => {
          if (!cancelled) {
            setError("Can't reach the server. Is it running?");
            setStatus("error");
          }
        });
        socket.connect();
      } catch (err) {
        if (cancelled) return;
        setError(
          err?.name === "NotAllowedError"
            ? "Camera/microphone permission was blocked. Allow access in your browser and try again."
            : err?.message || "Could not access camera or microphone."
        );
        setStatus("error");
      }
    })();

    return () => {
      cancelled = true;
      applyQualityRef.current = null;
      reacquireRef.current = null;
      flipRef.current = null;
      document.removeEventListener("visibilitychange", onVisible);
      socket.off("signal", onSignal);
      socket.off("peer:joined", onPeerJoined);
      socket.off("peer:left", onPeerLeft);
      socket.off("host:changed", onHostChanged);
      socket.off("watch:update", onWatch);
      socket.off("perm:update", onPerm);
      socket.off("disconnect", onDisconnect);
      socket.off("connect", join);
      socket.off("connect_error");
      socket.disconnect();
      pcs.forEach((pc) => pc.close());
      pcs.clear();
      local?.getTracks().forEach((t) => t.stop());
      localRef.current = null;
    };
  }, [code, name]);

  /* ----- Movie mode ----- */
  const watching = !!watch;
  useEffect(() => {
    const changed = prevWatchingRef.current !== null && prevWatchingRef.current !== watching;
    prevWatchingRef.current = watching;
    watchingRef.current = watching;
    applyQualityRef.current?.();

    const track = localStream?.getAudioTracks()[0];
    if (!track) return;
    clearTimeout(releaseTimer.current);
    openMicRef.current = false;
    setOpenMic(false);
    if (watching) {
      micBeforeRef.current = track.enabled; // remember the normal mic state
      track.enabled = false; // push-to-talk takes over
      setMicOn(false);
    } else {
      track.enabled = micBeforeRef.current; // give it back after the movie
      setMicOn(track.enabled);
    }
    setTalking(false);

    if (!changed) return;
    // A movie starting or ending can steal the mic (especially on phones): quietly take a fresh one
    const t = setTimeout(() => reacquireRef.current?.("audio", { stopFirst: false }), 1200);
    return () => clearTimeout(t);
  }, [watching, localStream]);

  const pttStart = useCallback(() => {
    if (!watchingRef.current) return;
    const track = localRef.current?.getAudioTracks()[0];
    if (!track) return;
    clearTimeout(releaseTimer.current);
    track.enabled = true;
    setMicOn(true);
    setTalking(true);
  }, []);

  const pttEnd = useCallback(() => {
    clearTimeout(releaseTimer.current);
    releaseTimer.current = setTimeout(() => {
      if (!watchingRef.current || openMicRef.current) return;
      const track = localRef.current?.getAudioTracks()[0];
      if (!track) return;
      track.enabled = false;
      setMicOn(false);
      setTalking(false);
    }, 300);
  }, []);

  const toggleOpenMic = useCallback(() => {
    if (!watchingRef.current) return;
    const track = localRef.current?.getAudioTracks()[0];
    if (!track) return;
    clearTimeout(releaseTimer.current);
    const next = !openMicRef.current;
    openMicRef.current = next;
    setOpenMic(next);
    track.enabled = next;
    setMicOn(next);
    setTalking(next);
  }, []);

  const toggleMic = useCallback(() => {
    if (watchingRef.current) return;
    const t = localRef.current?.getAudioTracks()[0];
    if (!t) return;
    t.enabled = !t.enabled;
    setMicOn(t.enabled);
  }, []);

  const toggleCam = useCallback(() => {
    const t = localRef.current?.getVideoTracks()[0];
    if (!t) return;
    t.enabled = !t.enabled;
    setCamOn(t.enabled);
  }, []);

  const fixMic = useCallback(async () => !!(await reacquireRef.current?.("audio", { stopFirst: true })), []);
  const flipCamera = useCallback(() => flipRef.current?.() ?? Promise.resolve("none"), []);

  /* ----- watch party + permissions ----- */
  const watchSet = useCallback((url) => socket.emit("watch:set", { url }), []);
  const watchControl = useCallback((playing, time) => socket.emit("watch:control", { playing, time }), []);
  const watchClose = useCallback(() => socket.emit("watch:close"), []);
  const watchSync = useCallback(
    () => new Promise((resolve) => socket.timeout(3000).emit("watch:sync", (err, s) => resolve(err ? null : s))),
    []
  );
  const watchHistory = useCallback(
    () => new Promise((resolve) => socket.timeout(3000).emit("watch:history", (err, rows) => resolve(err ? [] : rows || []))),
    []
  );
  const setPermission = useCallback((id, allowed) => socket.emit("perm:set", { id, allowed }), []);

  return {
    status, error, localStream, peers, hostId, selfId, micOn, camOn, toggleMic, toggleCam,
    watch, watchSet, watchControl, watchClose, watchSync, watchHistory,
    controllers, setPermission, talking, pttStart, pttEnd,
    facing, flipCamera, fixMic, openMic, toggleOpenMic,
  };
}