// Chiffrement AES-256-CFB compatible avec le client officiel httpSMS
// (NdoleStudio/httpsms — android/app/src/main/java/com/httpsms/Encrypter.kt)
//
// Format : SHA-256(clé) -> clé AES 256 bits ; IV aléatoire 16 octets préfixé
// au ciphertext, le tout encodé en base64. La clé ne quitte jamais ce serveur :
// seul le ciphertext est envoyé à l'API httpSMS (avec `encrypted: true`).
const crypto = require('crypto');

function encrypt(plainText, key) {
  if (!key) throw new Error('Clé de chiffrement SMS absente (HTTPSMS_ENCRYPTION_KEY)');
  const keyBytes = crypto.createHash('sha256').update(String(key)).digest();
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv('aes-256-cfb', keyBytes, iv);
  const body = Buffer.concat([cipher.update(String(plainText || ''), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, body]).toString('base64');
}

// Utilisé si tu veux déchiffrer les webhooks httpSMS (messages reçus).
function decrypt(cipherText, key) {
  if (!key) throw new Error('Clé de chiffrement SMS absente (HTTPSMS_ENCRYPTION_KEY)');
  const keyBytes = crypto.createHash('sha256').update(String(key)).digest();
  const raw = Buffer.from(String(cipherText || ''), 'base64');
  const iv = raw.subarray(0, 16);
  const body = raw.subarray(16);
  const decipher = crypto.createDecipheriv('aes-256-cfb', keyBytes, iv);
  return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
}

function isConfigured() {
  return !!process.env.HTTPSMS_ENCRYPTION_KEY;
}

module.exports = { encrypt, decrypt, isConfigured };
