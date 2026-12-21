import { useEffect, useRef, useState } from "react";
import { Crown, MicOff, PlayCircle, Camera } from "lucide-react";

const connText = (conn) =>
  conn === "failed" ? "Can't connect · retrying…" : conn === "disconnected" ? "Reconnecting…" : "Connecting…";

export default function VideoTile({
  stream, name, isSelf, isHost, showAvatar, micOff, talking,
  isController, canManage, onTogglePerm,
  mirror, onFlip, conn,
}) {
  const ref = useRef(null);
  const lastTap = useRef(0);
  const [needsTap, setNeedsTap] = useState(false);

  useEffect(() => {
    const v = ref.current;
    if (!v) return;
    if (v.srcObject !== stream) v.srcObject = stream || null;
    if (!stream || isSelf) return;
    // Some phone browsers block autoplay with sound: start muted, then ask for a tap
    const p = v.play?.();
    if (p?.catch) {
      p.catch(async () => {
        try {
          v.muted = true;
          await v.play();
        } catch { /* ignore */ }
        setNeedsTap(true);
      });
    }
  }, [stream, isSelf]);

  const unlock = async () => {
    const v = ref.current;
    if (!v) return;
    try {
      v.muted = false;
      await v.play();
      setNeedsTap(false);
    } catch { /* ignore */ }
  };

  // double-tap / double-click on your own tile switches camera
  const onTap = () => {
    const now = Date.now();
    if (now - lastTap.current < 320) {
      lastTap.current = 0;
      onFlip?.();
    } else {
      lastTap.current = now;
    }
  };

  const bad = !isSelf && (conn === "failed" || conn === "disconnected");

  return (
    <div
      className={`tile ${isSelf ? "self" : ""} ${mirror ? "mirror" : ""} ${talking ? "talking" : ""}`}
      onPointerUp={isSelf && onFlip ? onTap : undefined}
    >
      <video ref={ref} autoPlay playsInline muted={isSelf} onPlaying={() => setNeedsTap(false)} />
      {showAvatar && (
        <div className="avatar">
          <span>{(name || "?").charAt(0).toUpperCase()}</span>
        </div>
      )}

      {!isSelf && (!stream || bad) && <div className="conn-pill">{connText(conn)}</div>}

      {needsTap && (
        <button className="tap-play" onClick={unlock}>Tap to start video &amp; sound</button>
      )}

      {isSelf && onFlip && (
        <button
          className="flip-btn"
          title="Switch camera (or double-tap this video)"
          onPointerUp={(e) => e.stopPropagation()}
          onClick={onFlip}
        >
          <Camera size={14} />
        </button>
      )}

      {canManage && (
        <button
          className={`perm-btn ${isController ? "on" : ""}`}
          onClick={onTogglePerm}
          title={isController ? "Take away control" : "Let this person play / pause / seek"}
        >
          <PlayCircle size={14} /> {isController ? "Can control" : "Give control"}
        </button>
      )}
      {!canManage && isController && (
        <div className="perm-badge"><PlayCircle size={13} /> Controller</div>
      )}

      <div className="tile-label">
        {isHost && <Crown size={14} color="#ffc857" />}
        {name}
        {isSelf && " (You)"}
        {micOff && <MicOff size={14} color="#ff8fa3" />}
      </div>
    </div>
  );
}