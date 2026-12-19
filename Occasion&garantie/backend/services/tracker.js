const pool = require('../config/db');
const emails = require('../emails');

const CACHE = {};

const CONTACT_EMAIL = 'contact-occasionetgarantie@proton.me';

// Noms de fournisseurs VPN/proxy connus (filet de securite si les APIs echouent)
const VPN_KEYWORDS = /vpn|proxy|\btor\b|tunnel|nord|expressvpn|surf.?shark|mullvad|proton.?vpn|cactusvpn|cyber.?ghost|ipvanish|vypr|windscribe|hotspot.?shield|torguard|hidemyass|pure.?vpn|ivacy|netprotect|psiphon|betternet|touch.?vpn|strong.?vpn|zenmate|private.?internet.?access|\bpia\b|wireguard|openvpn/i;

function boostVpn(info) {
  if (!info.isVpn && info.isp && VPN_KEYWORDS.test(info.isp)) {
    info.isVpn = true;
  }
  return info;
}

const VPN_WARN_HTML = ({ store, ip }) => `
  <div style="font-family:sans-serif;max-width:560px;margin:0 auto;padding:20px">
    <h2 style="color:#ef4444;">Alerte securite - VPN detecte</h2>
    <p>Bonjour <strong>${store}</strong>,</p>
    <p>Nous avons detecte une connexion depuis une adresse IP suspecte (VPN / proxy) :</p>
    <p style="background:#fef2f2;padding:12px;border-radius:8px;font-size:14px;">
      <strong>IP :</strong> ${ip}<br>
      <strong>Methode :</strong> VPN / Proxy detecte
    </p>
    <p>Pour des raisons de securite, veuillez desactiver votre VPN et vous reconnecter depuis votre connexion normale.</p>
    <p><strong>Important :</strong> Si vous restez connecte via VPN plus d'une heure, votre compte sera automatiquement suspendu.</p>
    <hr style="border:none;border-top:1px solid #eee;margin:20px 0">
    <p style="font-size:12px;color:#888;">Cet email est automatique. Merci de ne pas y repondre.</p>
  </div>`;

const VPN_SUSPEND_HTML = ({ store, ip }) => `
  <div style="font-family:sans-serif;max-width:560px;margin:0 auto;padding:20px">
    <h2 style="color:#dc2626;">Compte suspendu - VPN persistant</h2>
    <p>Bonjour <strong>${store}</strong>,</p>
    <p>Votre compte vendeur a ete suspendu car vous utilisez un VPN / proxy depuis plus d'une heure.</p>
    <p style="background:#fef2f2;padding:12px;border-radius:8px;font-size:14px;">
      <strong>IP :</strong> ${ip}<br>
      <strong>Motif :</strong> VPN / proxy detecte pendant plus d'une heure
    </p>
    <p>Pour reactiver votre compte, veuillez contacter l'administration via <strong>contact-occasionetgarantie@proton.me</strong>.</p>
    <hr style="border:none;border-top:1px solid #eee;margin:20px 0">
    <p style="font-size:12px;color:#888;">Cet email est automatique. Merci de ne pas y repondre.</p>
  </div>`;

async function fetchJson(url, timeoutMs = 5000) {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const res = await fetch(url, { signal: controller.signal });
    clearTimeout(timer);
    if (!res.ok) { console.error('fetchJson', url, 'status:', res.status); return null; }
    return await res.json();
  } catch (e) {
    console.error('fetchJson error for', url.substring(0, 60), ':', e.message);
    return null;
  }
}

async function resolveIp(ip, force) {
  if (!force && CACHE[ip]) return CACHE[ip];
  const def = { isp: 'Inconnu', city: null, region: null, country: null, latitude: null, longitude: null, isVpn: false, isDatacenter: false };
  if (!ip || ip === 'unknown' || ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1') return { ...def, isp: 'Local' };

  // 1) GetIPIntel: gratuit, sans cle, concu pour la detection VPN/proxy
  try {
    const gi = await fetchJson(`https://check.getipintel.net/check.php?ip=${ip}&contact=${CONTACT_EMAIL}&flags=m&format=json`, 6000);
    if (gi && (gi.status === 'success' || gi.result === '0' || gi.result === '1')) {
      if (gi.result === '1') {
        const result = {
          isp: 'VPN/Proxy detecte', city: null, region: null, country: null,
          latitude: null, longitude: null, isVpn: true, isDatacenter: false,
        };
        CACHE[ip] = boostVpn(result);
        return result;
      }
      // result 0 = pas de VPN: on continue pour recuperer ISP/geo via les autres sources
    }
  } catch {}

  const json = await fetchJson(`https://api.ipapi.is/?q=${ip}`);
  if (json && json.ip) {
    const result = {
      isp: json.company?.name || json.isp || json.org || json.asn?.descr || 'Inconnu',
      city: json.city || json.location?.city || null,
      region: json.regionName || json.location?.state || null,
      country: json.country || json.location?.country || null,
      latitude: json.location?.latitude ?? json.latitude ?? json.lat ?? null,
      longitude: json.location?.longitude ?? json.longitude ?? json.lon ?? null,
      isVpn: !!(json.is_vpn || json.is_proxy || json.is_tor),
      isDatacenter: !!(json.is_datacenter || json.company?.type === 'hosting'),
    };
    CACHE[ip] = boostVpn(result);
    return result;
  }

  const json2 = await fetchJson(`http://ip-api.com/json/${ip}?fields=status,isp,org,as,country,regionName,city,lat,lon`);
  if (json2 && json2.status === 'success') {
    const org = (json2.org || json2.isp || json2.as || '').toLowerCase();
    const isDatacenter = !!(org.match(/aws|amazon|google cloud|gcp|azure|microsoft|digitalocean|linode|vultr|hetzner|ovh|scaleway|ionos|netcup|rackspace|softlayer|oracle cloud|ibm cloud|upcloud|kamatera|hostinger|contabo|googledc|datacenter|cloud|hosting|server|colo|dedicated/));
    const result = {
      isp: json2.isp || json2.org || 'Inconnu',
      city: json2.city || null,
      region: json2.regionName || null,
      country: json2.country || null,
      latitude: json2.lat || null,
      longitude: json2.lon || null,
      isVpn: false,
      isDatacenter,
    };
    CACHE[ip] = boostVpn(result);
    return result;
  }

  const json3 = await fetchJson(`https://ipinfo.io/${ip}/json`);
  if (json3 && json3.ip) {
    const org = (json3.org || '').toLowerCase();
    const isDatacenter = !!(org.match(/aws|amazon|google|gcp|azure|microsoft|digitalocean|linode|vultr|hetzner|ovh|scaleway|hostinger|contabo|datacenter|cloud|hosting|server/));
    const result = {
      isp: json3.org || 'Inconnu',
      city: json3.city || null,
      region: json3.region || null,
      country: json3.country || null,
      latitude: json3.loc ? parseFloat(json3.loc.split(',')[0]) : null,
      longitude: json3.loc ? parseFloat(json3.loc.split(',')[1]) : null,
      isVpn: false,
      isDatacenter,
    };
    CACHE[ip] = boostVpn(result);
    return result;
  }

  CACHE[ip] = def;
  return def;
}

// Reverse-geocoding depuis les coordonnees GPS de l'appareil (prioritaire sur l'IP).
// Nominatim (OpenStreetMap) : gratuit, sans cle. User-Agent obligatoire.
async function resolveCoords(lat, lng) {
  const def = { city: null, region: null, country: null };
  if (lat == null || lng == null) return def;
  try {
    const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lng)}&accept-language=fr&zoom=12`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    const res = await fetch(url, { signal: controller.signal, headers: { 'User-Agent': 'Occasion-Garantie/1.0 (contact-occasionetgarantie@proton.me)' } });
    clearTimeout(timer);
    if (!res.ok) return def;
    const j = await res.json();
    const a = j.address || {};
    return {
      city: a.city || a.town || a.village || a.municipality || a.county || null,
      region: a.state || a.region || null,
      country: a.country || null,
    };
  } catch { return def; }
}

async function ensureTables() {
  try { await pool.query('ALTER TABLE vendor_activity_log ADD COLUMN details TEXT DEFAULT NULL'); } catch (e) { if (e.errno !== 1060 && e.code !== 'ER_DUP_FIELDNAME') {} }
  try { await pool.query('ALTER TABLE vendor_activity_log ADD COLUMN product_id INT DEFAULT NULL'); } catch (e) { if (e.errno !== 1060 && e.code !== 'ER_DUP_FIELDNAME') {} }
  try { await pool.query('ALTER TABLE vendor_activity_log ADD COLUMN city VARCHAR(100) DEFAULT NULL'); } catch (e) { if (e.errno !== 1060 && e.code !== 'ER_DUP_FIELDNAME') {} }
  try { await pool.query('ALTER TABLE vendor_activity_log ADD COLUMN region VARCHAR(100) DEFAULT NULL'); } catch (e) { if (e.errno !== 1060 && e.code !== 'ER_DUP_FIELDNAME') {} }
  try { await pool.query('ALTER TABLE vendor_activity_log ADD COLUMN country VARCHAR(100) DEFAULT NULL'); } catch (e) { if (e.errno !== 1060 && e.code !== 'ER_DUP_FIELDNAME') {} }
  try { await pool.query('ALTER TABLE vendor_activity_log ADD COLUMN is_vpn TINYINT(1) DEFAULT 0'); } catch (e) { if (e.errno !== 1060 && e.code !== 'ER_DUP_FIELDNAME') {} }
  try { await pool.query('ALTER TABLE vendor_activity_log ADD COLUMN vpn_warned_at DATETIME DEFAULT NULL'); } catch (e) { if (e.errno !== 1060 && e.code !== 'ER_DUP_FIELDNAME') {} }
  try { await pool.query("ALTER TABLE vendor_activity_log ADD COLUMN is_datacenter TINYINT(1) DEFAULT 0"); } catch (e) { if (e.errno !== 1060 && e.code !== 'ER_DUP_FIELDNAME') {} }
  try { await pool.query("ALTER TABLE vendor_activity_log ADD COLUMN latitude DECIMAL(10,7) DEFAULT NULL"); } catch (e) { if (e.errno !== 1060 && e.code !== 'ER_DUP_FIELDNAME') {} }
  try { await pool.query("ALTER TABLE vendor_activity_log ADD COLUMN longitude DECIMAL(10,7) DEFAULT NULL"); } catch (e) { if (e.errno !== 1060 && e.code !== 'ER_DUP_FIELDNAME') {} }
  try { await pool.query("ALTER TABLE users ADD COLUMN has_vpn_history TINYINT(1) DEFAULT 0"); } catch (e) { if (e.errno !== 1060 && e.code !== 'ER_DUP_FIELDNAME') {} }
  try { await pool.query('ALTER TABLE users ADD COLUMN suspended TINYINT(1) DEFAULT 0'); } catch (e) { if (e.errno !== 1060 && e.code !== 'ER_DUP_FIELDNAME') {} }
  try { await pool.query("ALTER TABLE users ADD COLUMN suspension_reason VARCHAR(255) DEFAULT NULL"); } catch (e) { if (e.errno !== 1060 && e.code !== 'ER_DUP_FIELDNAME') {} }
  try { await pool.query('ALTER TABLE users ADD COLUMN vpn_warned_at DATETIME DEFAULT NULL'); } catch (e) { if (e.errno !== 1060 && e.code !== 'ER_DUP_FIELDNAME') {} }
  try { await pool.query("ALTER TABLE users ADD COLUMN vpn_strike_count INT DEFAULT 0"); } catch (e) { if (e.errno !== 1060 && e.code !== 'ER_DUP_FIELDNAME') {} }
  try { await pool.query("ALTER TABLE users ADD COLUMN vpn_strike_date DATE DEFAULT NULL"); } catch (e) { if (e.errno !== 1060 && e.code !== 'ER_DUP_FIELDNAME') {} }
}

async function logVendorAction({ userId, action, ip, userAgent, productId, details, latitude, longitude }) {
  try {
    const [result] = await pool.query(
      `INSERT INTO vendor_activity_log (user_id, action, ip_address, user_agent, product_id, details, latitude, longitude) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [userId, action, ip, userAgent || null, productId || null, details || null, latitude || null, longitude || null]
    );
    const logId = result.insertId;
    const hasGps = latitude != null && longitude != null;

    Promise.all([resolveIp(ip), hasGps ? resolveCoords(latitude, longitude) : Promise.resolve(null)]).then(async ([info, geo]) => {
      try {
        // Si l'appareil a fourni son GPS, la ville/region/pays viennent du GPS (vraie position),
        // sinon on retombe sur la geolocalisation IP (position de l'operateur).
        const city = geo?.city || info.city;
        const region = geo?.region || info.region;
        const country = geo?.country || info.country;
        await pool.query(
          `UPDATE vendor_activity_log SET isp = ?, city = ?, region = ?, country = ?, is_vpn = ?, is_datacenter = ?, latitude = COALESCE(latitude, ?), longitude = COALESCE(longitude, ?) WHERE id = ?`,
          [info.isp, city, region, country, info.isVpn ? 1 : 0, info.isDatacenter ? 1 : 0, info.latitude, info.longitude, logId]
        );

        if (info.isVpn) {
          await pool.query('UPDATE users SET has_vpn_history = 1 WHERE id = ? AND (has_vpn_history IS NULL OR has_vpn_history = 0)', [userId]);
        }

        if (info.isVpn || info.isDatacenter) {
          const conn = await pool.getConnection();
          try {
            await conn.beginTransaction();
            const [rows] = await conn.query('SELECT email, store_name, full_name, role, suspended, vpn_strike_count, vpn_strike_date FROM users WHERE id = ? FOR UPDATE', [userId]);
            if (rows.length > 0) {
              const u = rows[0];
              const store = u.store_name || u.full_name || 'Vendeur';
              if (u.suspended) { await conn.commit(); return; }
              if (u.role === 'admin' || u.role === 'superadmin') { await conn.commit(); return; }

              const today = new Date().toISOString().slice(0, 10);
              let strikeDate;
              if (typeof u.vpn_strike_date === 'string') {
                strikeDate = u.vpn_strike_date.slice(0, 10);
              } else if (u.vpn_strike_date instanceof Date) {
                strikeDate = u.vpn_strike_date.toISOString().slice(0, 10);
              } else { strikeDate = null; }

              let strikes = (strikeDate === today) ? (u.vpn_strike_count || 0) + 1 : 1;
              await conn.query('UPDATE users SET vpn_strike_count = ?, vpn_strike_date = ? WHERE id = ?', [strikes, today, userId]);

              if (strikes >= 4) {
                await conn.query('UPDATE users SET suspended = 1, suspension_reason = ? WHERE id = ?', ['Compte definitivement suspendu - VPN detecte 4 fois', userId]);
                await conn.commit();
                try {
                  await emails.send({
                    to: u.email,
                    subject: 'Compte vendeur definitivement suspendu - VPN persistant',
                    html: emails.notification({
                      title: 'Compte définitivement suspendu',
                      intro: `Bonjour ${store}, votre compte vendeur a été définitivement suspendu après 4 détections VPN aujourd’hui.`,
                      rows: [{ label: 'Motif', value: 'Usage répété du VPN malgré les avertissements' }],
                      note: 'Pour contester cette décision, contactez contact-occasionetgarantie@proton.me.',
                      badge: 'Sécurité',
                    }),
                  });
                } catch (e) { console.error('VPN 4-strike email failed:', e.message); }
                return;
              }

              if (strikes === 3) {
                await conn.query('UPDATE users SET suspended = 1, suspension_reason = ? WHERE id = ?', ['VPN detecte 3 fois aujourd\'hui - Suspension 1 heure', userId]);
                await conn.commit();
                try {
                  await emails.send({
                    to: u.email,
                    subject: 'Compte vendeur suspendu temporairement - VPN detecte a 3 reprises',
                    html: emails.notification({
                      title: 'Compte suspendu temporairement',
                      intro: `Bonjour ${store}, votre compte vendeur a été suspendu pour 1 heure suite à 3 detections VPN aujourd’hui.`,
                      rows: [{ label: 'Durée', value: '1 heure' }, { label: 'Motif', value: 'VPN détecté à 3 reprises' }],
                      note: 'Vous pourrez vous reconnecter après 1 heure. Attention : une nouvelle détection entraînera une suspension définitive.',
                      badge: 'Sécurité',
                    }),
                  });
                } catch (e) { console.error('VPN 3-strike email failed:', e.message); }
                return;
              }

              await conn.commit();
              if (strikes === 1) {
                await pool.query('UPDATE users SET vpn_warned_at = NOW() WHERE id = ?', [userId]);
                await pool.query('UPDATE vendor_activity_log SET vpn_warned_at = NOW() WHERE id = ?', [logId]);
                try {
                  await emails.send({ to: u.email, subject: 'Alerte securite - VPN detecte sur votre compte vendeur', html: VPN_WARN_HTML({ store, ip }) });
                  console.log(`VPN warning sent to ${u.email}`);
                } catch (e) { console.error('VPN warn email failed:', e.message); }
              } else if (strikes === 2) {
                try {
                  await emails.send({
                    to: u.email,
                    subject: '2eme alerte - Desactivez votre VPN',
                    html: emails.notification({ title: '2ᵉ alerte — désactivez votre VPN', intro: `Bonjour ${store}, nous avons détecté une connexion VPN pour la 2ᵉ fois aujourd’hui.`, note: 'Attention : si cela se reproduit une 3ᵉ fois, votre compte sera automatiquement suspendu pour 1 heure. Veuillez désactiver votre VPN immédiatement.', badge: 'Sécurité' }),
                  });
                } catch (e) { console.error('VPN 2nd alert email failed:', e.message); }
              }
            } else {
              await conn.commit();
            }
          } catch (txErr) {
            await conn.rollback();
            console.error('VPN transaction error:', txErr.message);
          } finally {
            conn.release();
          }
        }
      } catch (e) { console.error('VPN/geo enrichment error:', e.message); }
    });
  } catch (err) {
    console.error('logVendorAction error:', err.message);
  }
}

module.exports = { ensureTables, logVendorAction, resolveIp, resolveCoords, fetchJson };
