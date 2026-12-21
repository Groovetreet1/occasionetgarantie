// Image URL helper : serves external photos as lightweight WebP on the fly
// (via wsrv.nl) and keeps local uploads as-is (already converted to WebP server-side).
// No storage on Render => survives every deploy.
const API_BASE = import.meta.env.VITE_API_URL || '';

export function imgSrc(path, width = 800) {
  if (!path) return null;
  const s = String(path);
  if (/^https?:\/\//i.test(s)) {
    return `https://wsrv.nl/?url=${encodeURIComponent(s)}&w=${width}&output=webp&q=80&we`;
  }
  if (/^data:/.test(s)) return s;
  const clean = s.startsWith('/') ? s.slice(1) : s;
  return `${API_BASE}/uploads/${clean}`;
}

export default imgSrc;
