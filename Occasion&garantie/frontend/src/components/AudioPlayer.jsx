import { useState, useRef, useEffect, useCallback } from 'react';
import { FiPlay, FiPause, FiVolume2, FiDownload } from 'react-icons/fi';
import { useLanguage } from '../context/LanguageContext';

const RATES = [1, 1.25, 1.5, 2, 0.75, 0.5];

// Un seul audio joue à la fois dans la messagerie.
const activePlayers = new Set();

function fmt(s) {
  if (!Number.isFinite(s) || s < 0) return '0:00';
  // Arrondi au plus proche : 4,9s -> 0:05 (et non 0:04)
  const rounded = Math.round(s);
  const m = Math.floor(rounded / 60);
  const sec = rounded % 60;
  return `${m}:${String(sec).padStart(2, '0')}`;
}

export default function AudioPlayer({ src, duration, size = 'message' }) {
  const { t } = useLanguage();
  const audioRef = useRef(null);
  const trackRef = useRef(null);
  const selfRef = useRef(null);
  const [playing, setPlaying] = useState(false);
  const [current, setCurrent] = useState(0);
  const [mediaDuration, setMediaDuration] = useState(Number(duration) > 0 ? Number(duration) : 0);
  const [rate, setRate] = useState(1);
  const [error, setError] = useState(false);
  const [downloading, setDownloading] = useState(false);

  // Durée totale : celle enregistrée à la capture (ou stockée en DB) fait foi.
  // Les metadata du navigateur ne servent QUE si aucune durée n'a été fournie
  // (elles sont souvent légèrement inférieures : 4,9s au lieu de 5s).
  const stored = Number(duration) > 0 ? Math.round(Number(duration)) : 0;
  const total = stored > 0 ? stored : (mediaDuration > 0 ? Math.round(mediaDuration) : 0);

  useEffect(() => {
    selfRef.current = { pause: () => { const a = audioRef.current; if (a && !a.paused) a.pause(); } };
    activePlayers.add(selfRef.current);
    return () => { if (selfRef.current) activePlayers.delete(selfRef.current); };
  }, []);

  useEffect(() => { if (audioRef.current) audioRef.current.playbackRate = rate; }, [rate, src]);

  useEffect(() => {
    setError(false); setPlaying(false); setCurrent(0);
    setMediaDuration(Number(duration) > 0 ? Number(duration) : 0);
  }, [src, duration]);

  useEffect(() => {
    const a = audioRef.current;
    if (!a) return;
    const onTime = () => setCurrent(a.currentTime || 0);
    // N'utilise les metadata que si aucune durée n'a été fournie par l'appelant
    const onMeta = () => {
      if (!(Number(duration) > 0) && Number.isFinite(a.duration) && a.duration > 0) setMediaDuration(a.duration);
    };
    const onPlay = () => setPlaying(true);
    const onPause = () => setPlaying(false);
    const onEnded = () => { setPlaying(false); setCurrent(0); try { a.currentTime = 0; } catch {} };
    const onError = () => { setError(true); setPlaying(false); };
    a.addEventListener('timeupdate', onTime);
    a.addEventListener('loadedmetadata', onMeta);
    a.addEventListener('durationchange', onMeta);
    a.addEventListener('play', onPlay);
    a.addEventListener('pause', onPause);
    a.addEventListener('ended', onEnded);
    a.addEventListener('error', onError);
    if (!(Number(duration) > 0) && a.readyState >= 1 && Number.isFinite(a.duration) && a.duration > 0) setMediaDuration(a.duration);
    return () => {
      a.removeEventListener('timeupdate', onTime);
      a.removeEventListener('loadedmetadata', onMeta);
      a.removeEventListener('durationchange', onMeta);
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
    const limit = total > 0 ? total : (mediaDuration > 0 ? mediaDuration : 0);
    if (limit > 0) {
      a.currentTime = ratio * limit;
      setCurrent(a.currentTime);
    }
  };

  // Télécharge / copie le fichier audio sur l'appareil
  const downloadAudio = async () => {
    if (!src || downloading) return;
    setDownloading(true);
    try {
      const res = await fetch(src);
      if (!res.ok) throw new Error('download failed');
      const blob = await res.blob();
      const ext = (blob.type.includes('mp4') ? 'm4a' : blob.type.includes('ogg') ? 'ogg' : 'webm');
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `message-vocal-${Date.now()}.${ext}`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch {
      // Fallback : ouvre le fichier dans un onglet si le fetch est bloqué (CORS)
      window.open(src, '_blank', 'noopener,noreferrer');
    } finally { setDownloading(false); }
  };

  // Progression basée sur la durée réelle du fichier
  const progress = total > 0 ? Math.min(100, (current / total) * 100) : 0;

  return (
    <div className={`audio-player audio-player-${size}${error ? ' audio-player-error' : ''}`}>
      <audio ref={audioRef} preload="metadata" src={src} />
      <button type="button" className="audio-play-btn" onClick={toggle} disabled={error}
        aria-label={playing ? t('messenger.pause') : t('messenger.play')}
        title={playing ? t('messenger.pause') : t('messenger.play')}>
        {playing ? <FiPause size={16} /> : <FiPlay size={16} style={{ marginLeft: 2 }} />}
      </button>
      <div className="audio-track" ref={trackRef} onClick={seekFromEvent} role="slider"
        aria-label="Progression audio" aria-valuemin={0} aria-valuemax={Math.round(total)} aria-valuenow={Math.round(current)} tabIndex={0}
        onKeyDown={(e) => {
          const a = audioRef.current;
          if (!a) return;
          if (e.key === 'ArrowRight') a.currentTime = Math.min(total, a.currentTime + 5);
          if (e.key === 'ArrowLeft') a.currentTime = Math.max(0, a.currentTime - 5);
        }}>
        <div className="audio-track-fill" style={{ width: `${progress}%` }} />
        <span className="audio-track-thumb" style={{ left: `${progress}%` }} />
      </div>
      <button type="button" className="audio-speed-btn"
        onClick={() => setRate((r) => RATES[(RATES.indexOf(r) + 1) % RATES.length])}
        title={t('messenger.speed')}>{rate}x</button>
      <button type="button" className="audio-download-btn" onClick={downloadAudio} disabled={downloading || error}
        title={t('messenger.downloadAudio') || 'Télécharger le son'} aria-label={t('messenger.downloadAudio') || 'Télécharger le son'}>
        <FiDownload size={14} />
      </button>
      <span className="audio-time">{fmt(current)}</span>
      <span className="audio-time-sep">/</span>
      <span className="audio-time audio-time-total">{fmt(total)}</span>
      {error && <FiVolume2 size={14} style={{ color: '#ef4444' }} title="Audio indisponible" />}
    </div>
  );
}
