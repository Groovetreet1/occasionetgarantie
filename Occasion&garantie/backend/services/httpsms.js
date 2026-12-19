// Provider SMS optionnel : httpSMS (https://github.com/NdoleStudio/httpsms)
// Utilise un telephone Android comme passerelle via l'API cloud https://api.httpsms.com.
// Variables d'environnement :
//   SMS_PROVIDER=httpsms
//   HTTPSMS_API_KEY         -> cle API (https://httpsms.com/settings)
//   HTTPSMS_FROM            -> numero du telephone Android au format international (ex: +2126XXXXXXXX)
//   HTTPSMS_ENCRYPTION_KEY  -> secret partage avec l'app Android (chiffrement AES-256 de bout en bout)
//
// Quand HTTPSMS_ENCRYPTION_KEY est definie, le contenu est chiffre COTE SERVEUR avant
// l'appel API et `encrypted: true` est envoye : les logs httpSMS ne voient que du ciphertext.
// La cle doit etre identique dans l'app Android (App Settings > Encryption Key).
const API_URL = process.env.HTTPSMS_API_URL || 'https://api.httpsms.com/v1';
const cipher = require('./smsCipher');

function getApiKey() {
  const key = process.env.HTTPSMS_API_KEY;
  if (!key) throw new Error('HTTPSMS_API_KEY not configured');
  return key;
}

function getFrom() {
  const from = (process.env.HTTPSMS_FROM || '').trim();
  if (!from) throw new Error('HTTPSMS_FROM not configured');
  return from;
}

function normalizePhone(phone) {
  if (!phone) return phone;
  const digits = String(phone).replace(/\D/g, '');
  if (digits.length === 10 && (digits.startsWith('06') || digits.startsWith('07'))) return '+212' + digits.slice(1);
  if (digits.length === 9 && (digits.startsWith('6') || digits.startsWith('7'))) return '+212' + digits;
  if (digits.length === 12 && digits.startsWith('212')) return '+' + digits;
  if (String(phone).startsWith('+')) return String(phone);
  return phone;
}

async function sendSms(phone, message) {
  const to = normalizePhone(phone);
  const from = getFrom();
  // Chiffrement de bout en bout : seul le ciphertext transite par l'API httpSMS.
  const encrypted = cipher.isConfigured();
  const content = encrypted
    ? cipher.encrypt(message, process.env.HTTPSMS_ENCRYPTION_KEY)
    : String(message || '');

  const res = await fetch(`${API_URL}/messages/send`, {
    method: 'POST',
    headers: {
      'x-api-key': getApiKey(),
      'Accept': 'application/json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ from, to, content, encrypted }),
  });
  const text = await res.text();
  let data;
  try { data = text ? JSON.parse(text) : {}; }
  catch { data = { raw: text }; }
  if (!res.ok) {
    const err = new Error(data.message || data.error || `httpSMS API error ${res.status}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

module.exports = { sendSms, normalizePhone, cipher };
