// Codes de réinitialisation persistés en DB (résistent aux redéploiements Render).
// Anciennement stockés dans une Map en mémoire -> perdus à chaque restart.
const pool = require('../config/db');

let ready = false;
async function ensureTable() {
  if (ready) return;
  await pool.query(`CREATE TABLE IF NOT EXISTS password_reset_codes (
    id INT AUTO_INCREMENT PRIMARY KEY,
    identifier_key VARCHAR(200) NOT NULL,
    alt_key VARCHAR(200) DEFAULT NULL,
    user_id INT NOT NULL,
    code VARCHAR(10) NOT NULL,
    attempts INT NOT NULL DEFAULT 0,
    expires_at BIGINT NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_key (identifier_key)
  )`);
  ready = true;
}

async function set(key, entry, altKey = null) {
  await ensureTable();
  await pool.query('DELETE FROM password_reset_codes WHERE identifier_key = ? OR alt_key = ?', [key, key]);
  await pool.query(
    'INSERT INTO password_reset_codes (identifier_key, alt_key, user_id, code, attempts, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
    [key, altKey, entry.userId, entry.code, entry.attempts || 0, entry.expiresAt]
  );
}

async function get(key) {
  await ensureTable();
  const [rows] = await pool.query('SELECT * FROM password_reset_codes WHERE identifier_key = ? OR alt_key = ? ORDER BY id DESC LIMIT 1', [key, key]);
  if (!rows.length) return null;
  const r = rows[0];
  return { code: r.code, userId: r.user_id, expiresAt: Number(r.expires_at), attempts: r.attempts, key: r.identifier_key, altKey: r.alt_key };
}

async function del(key) {
  await ensureTable();
  await pool.query('DELETE FROM password_reset_codes WHERE identifier_key = ? OR alt_key = ?', [key, key]);
}

async function bumpAttempts(key, attempts) {
  await ensureTable();
  await pool.query('UPDATE password_reset_codes SET attempts = ? WHERE identifier_key = ? OR alt_key = ?', [attempts, key, key]);
}

module.exports = { set, get, del, bumpAttempts, ensureTable };
