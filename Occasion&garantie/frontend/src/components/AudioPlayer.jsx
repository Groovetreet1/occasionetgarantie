import { useState, useRef, useEffect, useCallback } from 'react';
import { FiPlay, FiPause, FiVolume2 } from 'react-icons/fi';
import { useLanguage } from '../context/LanguageContext';

const RATES = [1, 1.25, 1.5, 2, 0.75, 0.5];

// Registre global : un seul audio joue à la fois dans la messagerie.
const activePlayers = new Set();

function fmt(s) {
  if (!Number.isFinite(s) || s < 0) return '0:00';
  const m = Math.floor(s / 60);
  const sec = Math.floor(s % 60);
  return `${m}:${String(sec).padStart(2, '0')}`;
}

export default function AudioPlayer({ src, duration, size = 'message' }) {
  const { t } = useLanguage();
  const audioRef = useRef(null);
  const trackRef = useRef(null);
  const [playing, setPlaying] = useState(false);
  const [current, setCurrent] = useState(0);
  const [total, setTotal] = useState(Number(duration) > 0 ? Number(duration) : 0);
  const [rate, setRate] = useState(1);
  const [error, setError] = useState(false);
  const selfRef = useRef(null);

  // Enregistre cette instance dans le registre (pour arrêter les autres)
  useEffect(() => {
    selfRef.current = { pause: () => { const a = audioRef.current; if (a && !a.paused) a.pause(); } };
    activePlayers.add(selfRef.current);
    return () => {
      if (selfRef.current) activePlayers.delete(selfRef.current);
    };
  }, []);

  useEffect(() => {
    const a = audioRef.current;
    if (!a) return;
    a.playbackRate = rate;
  }, [rate, src]);

  // Réinitialise quand le fichier change
  useEffect(() => {
    setError(false);
    setPlaying(false);
    setCurrent(0);
    setTotal(Number(duration) > 0 ? Number(duration) : 0);
  }, [src, duration]);

  useEffect(() => {
    const a = audioRef.current;
    if (!a) return;
    const onTime = () => setCurrent(a.currentTime || 0);
    const onMeta = () => {
      if (Number.isFinite(a.duration) && a.duration > 0) setTotal(a.duration);
    };
    const onDuration = () => {
      if (Number.isFinite(a.duration) && a.duration > 0) setTotal(a.duration);
    };
    const onPlay = () => setPlaying(true);
    const onPause = () => setPlaying(false);
    const onEnded = () => { setPlaying(false); setCurrent(0); try { a.currentTime = 0; } catch {} };
    const onError = () => { setError(true); setPlaying(false); };

    a.addEventListener('timeupdate', onTime);
    a.addEventListener('loadedmetadata', onMeta);
    a.addEventListener('durationchange', onDuration);
    a.addEventListener('play', onPlay);
    a.addEventListener('pause', onPause);
    a.addEventListener('ended', onEnded);
    a.addEventListener('error', onError);
    // Si le navigateur a déjà les metadata en cache
    if (a.readyState >= 1 && Number.isFinite(a.duration) && a.duration > 0) setTotal(a.duration);

    return () => {
      a.removeEventListener('timeupdate', onTime);
      a.removeEventListener('loadedmetadata', onMeta);
      a.removeEventListener('durationchange', onDuration);
      a.removeEventListener('play', onPlay);
      a.removeEventListener('pause', onPause);
      a.removeEventListener('ended', onEnded);
      a.removeEventListener('error', onError);
      try { a.pause(); } catch {}
    };
  }, [src]);

  const toggle = useCallback(() => {
    const a = audioRef.current;
    if (!a || error) return;
    if (a.paused) {
      activePlayers.forEach((p) => { if (p !== selfRef.current) p.pause(); });
      a.play().then(() => setPlaying(true)).catch(() => setPlaying(false));
    } else {
      a.pause();
      setPlaying(false);
    }
  }, [error]);

  const seekFromEvent = (e) => {
    const a = audioRef.current;
    const el = trackRef.current;
    if (!a || !el) return;
    const rect = el.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
    if (Number.isFinite(a.duration) && a.duration > 0) {
      a.currentTime = ratio * a.duration;
      setCurrent(a.currentTime);
    } else if (total > 0) {
      a.currentTime = ratio * total;
      setCurrent(a.currentTime);
    }
  };

  const progress = total > 0 ? Math.min(100, (current / total) * 100) : 0;
  const shownTotal = total > 0 ? total : 0;

  return (
    <div className={`audio-player audio-player-${size}${error ? ' audio-player-error' : ''}`}>
      <audio ref={audioRef} preload="metadata" src={src} />
      <button type="button" className="audio-play-btn" onClick={toggle} disabled={error}
        aria-label={playing ? t('messenger.pause') : t('messenger.play')}
        title={playing ? t('messenger.pause') : t('messenger.play')}>
        {playing ? <FiPause size={16} /> : <FiPlay size={16} style={{ marginLeft: 2 }} />}
      </button>
      <div className="audio-track" ref={trackRef} onClick={seekFromEvent} role="slider"
        aria-label="Progression audio" aria-valuemin={0} aria-valuemax={Math.round(shownTotal)} aria-valuenow={Math.round(current)} tabIndex={0}
        onKeyDown={(e) => {
          const a = audioRef.current;
          if (!a) return;
          if (e.key === 'ArrowRight') a.currentTime = Math.min(shownTotal, a.currentTime + 5);
          if (e.key === 'ArrowLeft') a.currentTime = Math.max(0, a.currentTime - 5);
        }}>
        <div className="audio-track-fill" style={{ width: `${progress}%` }} />
        <span className="audio-track-thumb" style={{ left: `${progress}%` }} />
      </div>
      <button type="button" className="audio-speed-btn"
        onClick={() => setRate((r) => RATES[(RATES.indexOf(r) + 1) % RATES.length])}
        title={t('messenger.speed')}>
        {rate}x
      </button>
      <span className="audio-time">{fmt(current)}</span>
      <span className="audio-time-sep">/</span>
      <span className="audio-time audio-time-total">{fmt(shownTotal)}</span>
      {error && <FiVolume2 size={14} style={{ color: '#ef4444' }} title="Audio indisponible" />}
    </div>
  );
}
