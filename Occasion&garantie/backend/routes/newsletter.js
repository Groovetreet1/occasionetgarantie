const express = require('express');
const router = express.Router();
const pool = require('../config/db');
const { Resend } = require('resend');

const RESEND_API_KEY = process.env.RESEND_API_KEY;
const AUDIENCE_ID = 'd755ae5f-37c7-460b-8fec-26487de88023';
const FROM = 'Occasion & Garantie <contact@contact.occasionetgarantie.store>';

if (!RESEND_API_KEY) console.log('[Newsletter] RESEND_API_KEY not set — audience sync disabled');

function getResend() {
  return RESEND_API_KEY ? new Resend(RESEND_API_KEY) : null;
}

async function addToResendAudience(email) {
  const r = getResend();
  if (!r) return;
  try {
    await r.contacts.create({ email, audience_id: AUDIENCE_ID });
  } catch (e) {
    console.log('Resend audience add skipped:', e.message);
  }
}

router.get('/status', async (req, res) => {
  try {
    const [subscribers] = await pool.query('SELECT COUNT(*) as cnt FROM newsletter_subscribers WHERE is_active = TRUE');
    res.json({
      resend_key_set: !!RESEND_API_KEY,
      resend_api_key_prefix: RESEND_API_KEY ? RESEND_API_KEY.substring(0, 6) + '...' : null,
      audience_id: AUDIENCE_ID,
      subscribers_db: subscribers[0].cnt,
    });
  } catch (err) {
    res.json({ resend_key_set: !!RESEND_API_KEY, subscribers_db: 0, error: err.message });
  }
});

router.post('/subscribe', async (req, res) => {
  try {
    const { email } = req.body;
    if (!email) return res.status(400).json({ message: 'Email requis.' });
    try {
      await pool.query('INSERT INTO newsletter_subscribers (email) VALUES (?)', [email]);
    } catch (e) {
      if (e.code === 'ER_DUP_ENTRY' || e.errno === 1062) {
        return res.status(200).json({ message: 'Deja inscrit.' });
      }
      if (e.code === 'ER_NO_SUCH_TABLE' || e.errno === 1146) {
        await pool.query(`CREATE TABLE IF NOT EXISTS newsletter_subscribers (
          id INT AUTO_INCREMENT PRIMARY KEY,
          email VARCHAR(255) NOT NULL UNIQUE,
          subscribed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          is_active BOOLEAN DEFAULT TRUE
        )`);
        await pool.query('INSERT INTO newsletter_subscribers (email) VALUES (?)', [email]);
      } else {
        throw e;
      }
    }

    await addToResendAudience(email);

    const r = getResend();
    if (r) {
      const html = require('../emails').notification({
        title: 'Merci de votre inscription !',
        intro: 'Bienvenue dans la newsletter Occasion & Garantie.',
        note: 'Vous recevrez désormais nos actualités, nouvelles annonces et offres exclusives directement dans votre boîte mail.',
        badge: 'Newsletter',
        cta: { href: 'https://www.occasionetgarantie.store', label: 'Explorer la marketplace' },
      });
      try {
        await r.emails.send({ from: FROM, to: email, subject: 'Merci de votre inscription a la newsletter !', html });
      } catch (e) {
        console.log('Welcome email skipped:', e.message);
      }
    }

    res.json({ message: 'Inscription reussie.' });
  } catch (err) {
    console.error('Newsletter subscribe error:', err.message);
    res.status(500).json({ message: 'Erreur serveur.' });
  }
});

router.post('/sync-audience', async (req, res) => {
  const r = getResend();
  if (!r) return res.status(500).json({ message: 'RESEND_API_KEY non configure.' });
  try {
    const [subscribers] = await pool.query('SELECT email FROM newsletter_subscribers WHERE is_active = TRUE');
    if (subscribers.length === 0) return res.json({ message: 'Aucun abonne a synchroniser.' });

    let added = 0;
    for (const sub of subscribers) {
      try {
        await r.contacts.create({ email: sub.email, audience_id: AUDIENCE_ID });
        added++;
      } catch (e) {
        console.log(`Sync skip ${sub.email}:`, e.message);
      }
    }
    res.json({ message: `${added}/${subscribers.length} abonnes synchronises vers l audience Resend.` });
  } catch (err) {
    console.error('Sync audience error:', err.message);
    res.status(500).json({ message: 'Erreur serveur.' });
  }
});

module.exports = router;
