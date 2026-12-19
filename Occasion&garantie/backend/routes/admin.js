const express = require('express');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const multer = require('multer');
const path = require('path');
const router = express.Router();
const pool = require('../config/db');
const { authenticate, adminOnly } = require('../middleware/auth');
const sms = require('../services/sms');
const smsGateway = require('../services/smsGateway');
const smsBulk = require('../services/smsBulk');
const settings = require('../services/settings');
const messageLogs = require('../services/messageLogs');
const messagingReport = require('../services/messagingReport');
const { send, creditConfirmed } = require('../emails');
const { destroy: cloudDestroy, USE_CLOUDINARY } = require('../services/uploader');
const fs = require('fs');

const bulkUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: smsBulk.MAX_FILE_BYTES, files: 1 },
});

function receiveBulkFile(req, res) {
  return new Promise((resolve, reject) => {
    bulkUpload.single('file')(req, res, (err) => (err ? reject(err) : resolve()));
  });
}

// ---- Monitoring serveur (Render) : stats du processus + base de donnees ----
router.get('/system/storage', authenticate, adminOnly, async (req, res) => {
  try {
    const os = require('os');
    const memTotal = os.totalmem();
    const memFree = os.freemem();
    const memUsed = memTotal - memFree;
    const load = os.loadavg().map((x) => Number(x.toFixed(2)));

    // Taille de la DB + tables principales (compteurs utiles pour l'admin)
    let db = null;
    try {
      const [[s]] = await pool.query(
        'SELECT ROUND(SUM(data_length + index_length), 0) AS bytes FROM information_schema.tables WHERE table_schema = DATABASE()'
      );
      const [[c]] = await pool.query(
        'SELECT (SELECT COUNT(*) FROM users) AS users, (SELECT COUNT(*) FROM products) AS products'
      );
      db = { bytes: Number(s.bytes || 0), users: c.users, products: c.products };
    } catch (e) {
      db = { error: e.message };
    }

    // Infos sur l'environnement Render (ou Node generique)
    const host = {
      at: new Date().toISOString(),
      platform: process.env.RENDER ? 'render' : 'node',
      region: process.env.RENDER_REGION || null,
      service: process.env.RENDER_SERVICE_NAME || null,
      node: process.version,
      uptime_s: Math.floor(process.uptime()),
      mem: { total: memTotal, used: memUsed, free: memFree },
      load: load.join(' / '),
      cpu_count: os.cpus().length,
      hostname: os.hostname(),
      // Champs conserves pour compatibilite avec l'UI (pas de disque mesurable sur Render)
      disk: { used: null, size: null, avail: null, pct: null },
      uploads_bytes: 0,
      backups: { count: 0, bytes: 0, last: null },
      containers: [],
    };
    res.json({ host, db });
  } catch (err) {
    res.status(500).json({ message: 'Erreur serveur.' });
  }
});

// ---- Passerelle SMS auto-hebergee (telephone Android + SIM) ----
router.get('/sms/queue', authenticate, adminOnly, async (req, res) => {
  try {
    const [stats, recent] = await Promise.all([smsGateway.stats(), smsGateway.recent(50)]);
    res.json({ provider: (process.env.SMS_PROVIDER || 'gomobile'), stats, recent });
  } catch (err) {
    res.status(500).json({ message: 'Erreur serveur.' });
  }
});

// ---- Interrupteurs SMS / OTP ----
router.get('/sms/settings', authenticate, adminOnly, async (req, res) => {
  try {
    const [smsEnabled, otpEnabled, stats] = await Promise.all([
      sms.isSmsEnabled(),
      sms.isOtpSmsEnabled(),
      smsGateway.stats(),
    ]);
    res.json({
      sms_enabled: smsEnabled,
      otp_sms_enabled: otpEnabled,
      provider: sms.provider(),
      stats,
    });
  } catch (err) {
    res.status(500).json({ message: 'Erreur serveur.' });
  }
});

router.put('/sms/settings', authenticate, adminOnly, async (req, res) => {
  try {
    const body = req.body || {};
    if (Object.prototype.hasOwnProperty.call(body, 'sms_enabled')) {
      await settings.set('sms_enabled', body.sms_enabled ? '1' : '0');
    }
    if (Object.prototype.hasOwnProperty.call(body, 'otp_sms_enabled')) {
      await settings.set('otp_sms_enabled', body.otp_sms_enabled ? '1' : '0');
    }
    const [smsEnabled, otpEnabled] = await Promise.all([sms.isSmsEnabled(), sms.isOtpSmsEnabled()]);
    res.json({ message: 'Reglages enregistres.', sms_enabled: smsEnabled, otp_sms_enabled: otpEnabled });
  } catch (err) {
    res.status(500).json({ message: 'Erreur serveur.' });
  }
});

router.post('/sms/test', authenticate, adminOnly, async (req, res) => {
  try {
    if (!(await sms.isSmsEnabled())) {
      return res.status(400).json({ message: 'Les SMS sont desactives (interrupteur global).' });
    }
    const phone = String(req.body.phone || '').trim();
    const message = String(req.body.message || 'Test Occasion & Garantie').trim();
    if (!phone) return res.status(400).json({ message: 'Numero de telephone requis.' });
    // Utilise la facade : fonctionne avec gateway, gomobile ET httpsms.
    const result = await sms.sendSms(phone, message, { source: 'admin-test' });
    res.json({ message: 'SMS envoye.', provider: sms.provider(), result });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// ---- Envoi en masse depuis un fichier Excel / CSV ----
router.post('/sms/bulk/parse', authenticate, adminOnly, async (req, res) => {
  try {
    await receiveBulkFile(req, res);
    if (!req.file || !req.file.buffer || !req.file.buffer.length) {
      return res.status(400).json({ message: 'Fichier requis.' });
    }
    const ext = path.extname(req.file.originalname || '').toLowerCase();
    if (!['.xlsx', '.xls', '.csv'].includes(ext)) {
      return res.status(400).json({ message: 'Format non supporte. Utilisez .xlsx, .xls ou .csv.' });
    }
    res.json(smsBulk.parse(req.file.buffer));
  } catch (err) {
    if (err && err.code === 'LIMIT_FILE_SIZE') {
      return res.status(400).json({ message: 'Fichier trop volumineux (max 10 Mo).' });
    }
    res.status(400).json({ message: err.message || 'Impossible de lire le fichier.' });
  }
});

router.post('/sms/bulk/send', authenticate, adminOnly, async (req, res) => {
  try {
    await receiveBulkFile(req, res);
    if (!req.file || !req.file.buffer || !req.file.buffer.length) {
      return res.status(400).json({ message: 'Fichier requis.' });
    }
    if (sms.provider() !== 'gateway') {
      return res.status(400).json({ message: 'SMS_PROVIDER n est pas configure sur "gateway".' });
    }
    let variables;
    try {
      variables = JSON.parse(req.body.variables || '[]');
    } catch {
      return res.status(400).json({ message: 'Mapping des variables invalide.' });
    }
    const stats = await smsBulk.sendBulk({
      buffer: req.file.buffer,
      template: req.body.template,
      phoneColumn: req.body.phoneColumn,
      variables,
      dedupe: req.body.dedupe === '1' || req.body.dedupe === 'true',
    });
    res.json(stats);
  } catch (err) {
    if (err && err.code === 'LIMIT_FILE_SIZE') {
      return res.status(400).json({ message: 'Fichier trop volumineux (max 10 Mo).' });
    }
    res.status(400).json({ message: err.message || "Erreur lors de l'envoi." });
  }
});

router.get('/sms/bulk/progress', authenticate, adminOnly, async (req, res) => {
  try {
    const campaign = smsBulkProgress(req.query);
    res.json(await smsBulk.progress(campaign));
  } catch (err) {
    res.status(500).json({ message: 'Erreur serveur.' });
  }
});

function smsBulkProgress(query) {
  return {
    startId: Number(query.startId) || 0,
    endId: Number(query.endId) || 0,
  };
}

// ---- Journal unifie SMS + emails ----
router.get('/messaging/logs', authenticate, adminOnly, async (req, res) => {
  try {
    const days = messageLogs.clampDays(req.query.days);
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 200, 1), 500);
    const [summary, entries] = await Promise.all([
      messageLogs.summary(days),
      messageLogs.unified(days, limit),
    ]);
    res.json({ days, summary, entries });
  } catch (err) {
    console.error('messaging logs error:', err.message);
    res.status(500).json({ message: 'Erreur serveur.' });
  }
});

router.get('/messaging/report.pdf', authenticate, adminOnly, async (req, res) => {
  try {
    const days = messageLogs.clampDays(req.query.days);
    const [summary, entries] = await Promise.all([
      messageLogs.summary(days),
      messageLogs.unified(days, 500),
    ]);
    const doc = messagingReport.buildReport({ summary, entries, days, generatedAt: new Date() });
    const filename = `occasion-garantie-rapport-sms-emails-${new Date().toISOString().slice(0, 10)}.pdf`;
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    doc.pipe(res);
    doc.end();
  } catch (err) {
    console.error('messaging report error:', err.message);
    if (!res.headersSent) res.status(500).json({ message: 'Erreur serveur.' });
  }
});

router.post('/clean-db', authenticate, adminOnly, async (req, res) => {
  try {
    if (req.body.confirm !== 'CLEAN_ALL_DATA')
      return res.status(400).json({ message: 'Confirmation requise: envoyez { confirm: "CLEAN_ALL_DATA" }' });
    const tables = [
      'messages', 'conversations', 'product_images', 'order_items', 'orders',
      'premium_payments', 'commissions', 'credit_transactions', 'credit_purchases',
      'contact_messages', 'reservations', 'products'
    ];
    for (const t of tables) {
      try { await pool.query(`DELETE FROM \`${t}\``); } catch {}
    }
    await pool.query('DELETE FROM users WHERE id != 1');
    res.json({ message: 'DB nettoyee. Admin uniquement.' });
  } catch (err) {
    res.status(500).json({ message: 'Erreur serveur.' });
  }
});

// Notification in-app générique (cloche du compte utilisateur)
async function notifyUser(userId, type, title, message, link) {
  try {
    await pool.query(
      'CREATE TABLE IF NOT EXISTS notifications (id INT AUTO_INCREMENT PRIMARY KEY, user_id INT NOT NULL, type VARCHAR(50) DEFAULT \'general\', title VARCHAR(200) NOT NULL, message TEXT DEFAULT NULL, link VARCHAR(500) DEFAULT NULL, read_at TIMESTAMP NULL DEFAULT NULL, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP) DEFAULT CHARSET=utf8mb4'
    );
    await pool.query(
      'INSERT INTO notifications (user_id, type, title, message, link) VALUES (?, ?, ?, ?, ?)',
      [userId, type, title, message, link || '/']
    );
  } catch (e) { console.error('Notification in-app failed:', e.message); }
}

router.delete('/premium-payments/:id', authenticate, adminOnly, async (req, res) => {
  try {
    const paymentId = Number(req.params.id);
    const [[payment]] = await pool.query('SELECT user_id, status FROM premium_payments WHERE id = ?', [paymentId]);
    await pool.query('DELETE FROM premium_payments WHERE id = ?', [paymentId]);
    if (payment && payment.status === 'en_attente') {
      await notifyUser(payment.user_id, 'premium_update', 'Demande Premium annulée',
        'Votre demande Premium en attente a été annulée par l’administration. Vous pouvez faire une nouvelle demande.',
        '/');
    }
    res.json({ message: 'Paiement supprime.' });
  } catch (err) {
    console.error('Delete premium error:', err.sqlMessage || err.message);
    res.status(500).json({ message: 'Erreur serveur.' });
  }
});

router.get('/premium-payments', authenticate, adminOnly, async (req, res) => {
  try {
    try {
      const [rows] = await pool.query(
        'SELECT p.*, u.full_name, u.email, u.phone FROM premium_payments p JOIN users u ON p.user_id = u.id ORDER BY p.created_at DESC'
      );
      return res.json(rows);
    } catch (e) {
      if (e.errno === 1146 || e.code === 'ER_NO_SUCH_TABLE') return res.json([]);
      throw e;
    }
  } catch (err) {
    res.status(500).json({ message: 'Erreur serveur.' });
  }
});

router.post('/premium-payments/:id/confirm', authenticate, adminOnly, async (req, res) => {
  try {
    const paymentId = Number(req.params.id);
    const [payments] = await pool.query('SELECT * FROM premium_payments WHERE id = ?', [paymentId]);
    if (payments.length === 0) return res.status(404).json({ message: 'Paiement introuvable.' });
    if (payments[0].status === 'actif') return res.status(400).json({ message: 'Deja confirme.' });

    const expiresAt = new Date();
    expiresAt.setFullYear(expiresAt.getFullYear() + 1);

    await pool.query('UPDATE premium_payments SET status = ? WHERE id = ?', ['actif', paymentId]);

    try {
      await pool.query('UPDATE users SET premium = TRUE, premium_expires_at = ? WHERE id = ?', [expiresAt, payments[0].user_id]);
    } catch (userErr) {
      if (userErr.errno === 1054 || userErr.code === 'ER_BAD_FIELD_ERROR') {
        await pool.query('UPDATE users SET premium = TRUE WHERE id = ?', [payments[0].user_id]);
      } else {
        throw userErr;
      }
    }

    // Notify client by email
    try {
      const [userRow] = await pool.query('SELECT email, full_name FROM users WHERE id = ?', [payments[0].user_id]);
      if (userRow.length > 0 && userRow[0].email) {
        await send({
          to: userRow[0].email,
          subject: 'Premium active - Occasion & Garantie',
          html: `<div style="font-family:Arial;padding:20px;background:#f8f9fc;border-radius:8px;max-width:480px;margin:0 auto"><div style="background:#fff;border-radius:12px;padding:24px"><h2 style="color:#10b981;margin:0 0 12px;font-size:18px">Premium activée</h2><p style="color:#1e293b;font-size:14px;line-height:1.6;margin:0">Bonjour ${userRow[0].full_name}, votre compte Premium est actif pour 1 an. Les publicités sont désactivées.</p></div></div>`,
        });
      }
    } catch (notifErr) { console.error('Email failed:', notifErr.message); }

    await notifyUser(payments[0].user_id, 'premium_approved', 'Premium activé ✅',
      'Votre abonnement Premium est actif pour 1 an. Les publicités sont désactivées.', '/');

    res.json({ message: 'Premium confirme avec succes pour 1 an.' });
  } catch (err) {
    console.error('Confirm premium error:', err.sqlMessage || err.message, err.sql);
    res.status(500).json({ message: 'Erreur serveur.' });
  }
});

router.post('/premium-payments/:id/reject', authenticate, adminOnly, async (req, res) => {
  try {
    const paymentId = Number(req.params.id);
    const { reason } = req.body;
    const [payments] = await pool.query('SELECT * FROM premium_payments WHERE id = ?', [paymentId]);
    if (payments.length === 0) return res.status(404).json({ message: 'Paiement introuvable.' });
    if (payments[0].status !== 'en_attente') return res.status(400).json({ message: 'Deja traite.' });

    const rejectionReason = reason || 'Paiement non valide. Veuillez reessayer avec un virement correct de 50 DH.';
    await pool.query('UPDATE premium_payments SET status = ?, rejection_reason = ? WHERE id = ?', ['rejete', rejectionReason, paymentId]);

    try {
      const [userRow] = await pool.query('SELECT email, full_name FROM users WHERE id = ?', [payments[0].user_id]);
      if (userRow.length > 0 && userRow[0].email) {
        await send({
          to: userRow[0].email,
          subject: 'Demande Premium refusee - Occasion & Garantie',
          html: `<div style="font-family:Arial;padding:20px;background:#f8f9fc;border-radius:8px;max-width:480px;margin:0 auto"><div style="background:#fff;border-radius:12px;padding:24px"><h2 style="color:#ef4444;margin:0 0 12px;font-size:18px">Demande refusée</h2><p style="color:#1e293b;font-size:14px;line-height:1.6;margin:0">Bonjour ${userRow[0].full_name}, votre demande Premium a été refusée.</p><p style="color:#64748b;font-size:13px;margin:8px 0 0">Raison : ${rejectionReason}</p></div></div>`,
        });
      }
    } catch (notifErr) { console.error('Email failed:', notifErr.message); }

    await notifyUser(payments[0].user_id, 'premium_rejected', 'Demande Premium refusée',
      `Votre demande Premium a été refusée. Motif : ${rejectionReason}`, '/');

    res.json({ message: 'Paiement rejete.', reason: rejectionReason });
  } catch (err) {
    res.status(500).json({ message: 'Erreur serveur.' });
  }
});

// ---- Credit Purchases (admin confirm/reject) ----
router.get('/credit-purchases', authenticate, adminOnly, async (req, res) => {
  try {
    const [rows] = await pool.query(
      'SELECT c.*, u.full_name, u.email, u.phone FROM credit_purchases c JOIN users u ON c.user_id = u.id ORDER BY c.created_at DESC'
    );
    res.json(rows);
  } catch (err) {
    res.status(500).json({ message: 'Erreur serveur.' });
  }
});

router.post('/credit-purchases/:id/confirm', authenticate, adminOnly, async (req, res) => {
  try {
    const purchaseId = Number(req.params.id);
    const [purchases] = await pool.query('SELECT * FROM credit_purchases WHERE id = ?', [purchaseId]);
    if (purchases.length === 0) return res.status(404).json({ message: 'Demande introuvable.' });
    if (purchases[0].status !== 'en_attente') return res.status(400).json({ message: 'Deja traitee.' });

    const creditsToAdd = Number(purchases[0].credits);
    const userId = purchases[0].user_id;

    try {
      await pool.query('ALTER TABLE users ADD COLUMN credit_balance DECIMAL(15,2) DEFAULT 0');
    } catch (e) {
      if (e.code !== 'ER_DUP_FIELDNAME' && e.errno !== 1060) {
        console.log('ALTER credit_balance skipped:', e.message);
      }
    }

    await pool.query('UPDATE credit_purchases SET status = ?, confirmed_at = NOW() WHERE id = ?', ['confirme', purchaseId]);

    // Read current balance, add credits in JS, write back (most robust)
    let currentBalance = 0;
    try {
      const [rows] = await pool.query('SELECT credit_balance FROM users WHERE id = ?', [userId]);
      if (rows.length > 0 && rows[0].credit_balance !== null && rows[0].credit_balance !== undefined) {
        currentBalance = Number(rows[0].credit_balance);
      }
    } catch (e) {
      if (e.code === 'ER_BAD_FIELD_ERROR' || e.errno === 1054) {
        try { await pool.query('ALTER TABLE users ADD COLUMN credit_balance DECIMAL(15,2) DEFAULT 0'); } catch {}
      } else throw e;
    }

    const newBalance = currentBalance + creditsToAdd;
    await pool.query('UPDATE users SET credit_balance = ? WHERE id = ?', [newBalance, userId]);

    try {
      await pool.query('INSERT INTO credit_transactions (user_id, type, amount, description) VALUES (?, ?, ?, ?)',
        [userId, 'purchase', creditsToAdd, `Achat de ${creditsToAdd} credits (${purchases[0].amount_dh} DH) confirme par admin`]
      );
    } catch (e) {
      if (e.errno === 1146 || e.code === 'ER_NO_SUCH_TABLE') {}
      else throw e;
    }

    try {
      const [userRow] = await pool.query('SELECT phone, full_name, email FROM users WHERE id = ?', [userId]);
      if (userRow.length > 0 && userRow[0].email) {
        await send({
          to: userRow[0].email,
          subject: 'Achat de credits confirme - Occasion & Garantie',
          html: creditConfirmed({ userName: userRow[0].full_name, credits: creditsToAdd, amountDH: purchases[0].amount_dh, newBalance }),
        });
      }
    } catch (notifErr) { console.error('Email notification failed:', notifErr.message); }

    res.json({ message: 'Achat confirme, credits ajoutes.', credit_balance: newBalance });
  } catch (err) {
    console.error('Confirm credit error:', err.sqlMessage || err.message);
    res.status(500).json({ message: 'Erreur serveur.' });
  }
});

router.post('/credit-purchases/:id/reject', authenticate, adminOnly, async (req, res) => {
  try {
    const purchaseId = Number(req.params.id);
    const { reason } = req.body;
    const [purchases] = await pool.query('SELECT * FROM credit_purchases WHERE id = ?', [purchaseId]);
    if (purchases.length === 0) return res.status(404).json({ message: 'Demande introuvable.' });
    if (purchases[0].status !== 'en_attente') return res.status(400).json({ message: 'Deja traitee.' });

    const rejectionReason = reason || 'Paiement non recu. Veuillez reessayer.';
    await pool.query('UPDATE credit_purchases SET status = ?, rejection_reason = ? WHERE id = ?', ['rejete', rejectionReason, purchaseId]);

    try {
      const [userRow] = await pool.query('SELECT email, full_name FROM users WHERE id = ?', [purchases[0].user_id]);
      if (userRow.length > 0 && userRow[0].email) {
        await send({
          to: userRow[0].email,
          subject: 'Achat de credits refuse - Occasion & Garantie',
          html: `<div style="font-family:Arial;padding:20px;background:#f8f9fc;border-radius:8px;max-width:480px;margin:0 auto"><div style="background:#fff;border-radius:12px;padding:24px"><h2 style="color:#ef4444;margin:0 0 12px;font-size:18px">Achat refusé</h2><p style="color:#1e293b;font-size:14px;line-height:1.6;margin:0">Bonjour ${userRow[0].full_name}, votre achat de crédits a été refusé.</p><p style="color:#64748b;font-size:13px;margin:8px 0 0">Raison : ${rejectionReason}</p></div></div>`,
        });
      }
    } catch (notifErr) { console.error('Email failed:', notifErr.message); }

    res.json({ message: 'Achat rejete.', reason: rejectionReason });
  } catch (err) {
    res.status(500).json({ message: 'Erreur serveur.' });
  }
});

router.delete('/credit-purchases/:id', authenticate, adminOnly, async (req, res) => {
  try {
    await pool.query('DELETE FROM credit_purchases WHERE id = ?', [Number(req.params.id)]);
    res.json({ message: 'Demande supprimee.' });
  } catch (err) {
    res.status(500).json({ message: 'Erreur serveur.' });
  }
});

// ---- Check user credit balance (debug) ----
router.get('/users/:id/credits', authenticate, adminOnly, async (req, res) => {
  try {
    const userId = Number(req.params.id);
    const [rows] = await pool.query('SELECT id, full_name, email, credit_balance FROM users WHERE id = ?', [userId]);
    if (rows.length === 0) return res.status(404).json({ message: 'Utilisateur introuvable.' });
    res.json(rows[0]);
  } catch (err) {
    res.status(500).json({ message: 'Erreur serveur.' });
  }
});

// ---- Delete user + all their data ----
router.delete('/users/:id', authenticate, adminOnly, async (req, res) => {
  try {
    const userId = Number(req.params.id);
    if (userId === 1) return res.status(400).json({ message: 'Impossible de supprimer le super admin.' });

    const [userRows] = await pool.query('SELECT full_name, email FROM users WHERE id = ?', [userId]);
    if (userRows.length === 0) return res.status(404).json({ message: 'Utilisateur introuvable.' });

    const safeDelete = async (sql, params, desc) => {
      try { await pool.query(sql, params); } catch (e) { console.log(`Delete ${desc} skipped:`, e.message); }
    };
    await safeDelete('DELETE FROM messages WHERE sender_id = ? OR receiver_id = ?', [userId, userId], 'messages');
    await safeDelete('DELETE FROM conversations WHERE user1_id = ? OR user2_id = ?', [userId, userId], 'conversations');
    await safeDelete('DELETE FROM premium_payments WHERE user_id = ?', [userId], 'premium_payments');
    await safeDelete('DELETE FROM credit_transactions WHERE user_id = ?', [userId], 'credit_transactions');
    await safeDelete('DELETE FROM credit_purchases WHERE user_id = ?', [userId], 'credit_purchases');
    await safeDelete('DELETE FROM installments WHERE buyer_id = ? OR seller_id = ?', [userId, userId], 'installments');
    await safeDelete('DELETE FROM reservations WHERE user_id = ?', [userId], 'reservations');
    await safeDelete('DELETE FROM commissions WHERE seller_id = ?', [userId], 'commissions');
    await safeDelete('DELETE FROM product_images WHERE product_id IN (SELECT id FROM products WHERE seller_id = ?)', [userId], 'product_images');
    await safeDelete('DELETE FROM contact_messages WHERE user_id = ?', [userId], 'contact_messages');
    const userEmail = userRows[0]?.email;
    if (userEmail) await safeDelete('DELETE FROM newsletter_subscribers WHERE email = ?', [userEmail], 'newsletter_subscribers');

    let products = [];
    try { [products] = await pool.query('SELECT id, image FROM products WHERE seller_id = ?', [userId]); } catch (e) { console.log('Delete products select skipped:', e.message); }
    for (const p of products) {
      if (p.image) {
        try { fs.unlinkSync(path.join(__dirname, '..', 'uploads', p.image)); } catch {}
        try {
          if (USE_CLOUDINARY && typeof p.image === 'string' && p.image.startsWith('http') && p.image.includes('/upload/')) {
            const afterUpload = p.image.split('/upload/')[1];
            if (afterUpload) {
              const publicId = afterUpload.split('?')[0].split('/').slice(1).join('/').replace(/\.[^.]+$/, '');
              if (publicId) cloudDestroy(publicId);
            }
          }
        } catch (e) { console.error('Cloudinary destroy error:', e.message); }
      }
    }
    await safeDelete('DELETE FROM products WHERE seller_id = ?', [userId], 'products');
    await pool.query('DELETE FROM users WHERE id = ?', [userId]);

    res.json({ message: `Compte de "${userRows[0].full_name}" et toutes ses donnees supprime.` });
  } catch (err) {
    console.error('Delete user error:', err.sqlMessage || err.message);
    res.status(500).json({ message: 'Erreur serveur.' });
  }
});

// ---- Product approval ----
router.get('/products/pending', authenticate, adminOnly, async (req, res) => {
  try {
    try { await pool.query('ALTER TABLE products ADD COLUMN approved TINYINT(1) DEFAULT 1'); } catch {}
    try { await pool.query(`ALTER TABLE products ADD COLUMN rejection_reason VARCHAR(500) DEFAULT NULL`); } catch {}
    const [rows] = await pool.query(
      `SELECT p.*, u.full_name as seller_name, u.store_name, c.name as category_name FROM products p
       LEFT JOIN users u ON p.seller_id = u.id
       LEFT JOIN categories c ON p.category_id = c.id
       WHERE p.approved = FALSE AND p.rejection_reason IS NULL ORDER BY p.created_at DESC`
    );
    res.json(rows);
  } catch (err) {
    res.status(500).json({ message: 'Erreur serveur.' });
  }
});

router.post('/products/approve-existing', authenticate, adminOnly, async (req, res) => {
  try {
    try { await pool.query('ALTER TABLE products ADD COLUMN approved TINYINT(1) DEFAULT 1'); } catch {}
    try { await pool.query(`ALTER TABLE products ADD COLUMN rejection_reason VARCHAR(500) DEFAULT NULL`); } catch {}
    const [pending] = await pool.query('SELECT id, seller_id, name FROM products WHERE approved = FALSE OR approved IS NULL');
    await pool.query('UPDATE products SET approved = 1 WHERE approved IS NULL OR approved = 0');
    for (const prod of pending) {
      if (prod.seller_id) {
        try {
          await pool.query("CREATE TABLE IF NOT EXISTS notifications (id INT AUTO_INCREMENT PRIMARY KEY, user_id INT NOT NULL, type VARCHAR(50) DEFAULT 'general', title VARCHAR(200) NOT NULL, message TEXT DEFAULT NULL, link VARCHAR(500) DEFAULT NULL, read_at TIMESTAMP NULL DEFAULT NULL, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP) DEFAULT CHARSET=utf8mb4");
          await pool.query('INSERT INTO notifications (user_id, type, title, message, link) VALUES (?, ?, ?, ?, ?)',
            [prod.seller_id, 'product_approved', 'Annonce approuvée',
             `Votre annonce "${prod.name}" a été approuvée et est maintenant visible sur le site.`,
             '/seller']);
        } catch (nErr) { console.error('Notif failed:', nErr.message); }
      }
    }
    res.json({ message: `${pending.length} produits approuves.` });
  } catch (err) {
    res.status(500).json({ message: 'Erreur serveur.' });
  }
});

router.put('/products/:id/approve', authenticate, adminOnly, async (req, res) => {
  try {
    try { await pool.query('ALTER TABLE products ADD COLUMN approved TINYINT(1) DEFAULT 1'); } catch {}
    try { await pool.query(`ALTER TABLE products ADD COLUMN rejection_reason VARCHAR(500) DEFAULT NULL`); } catch {}
    const [prod] = await pool.query('SELECT seller_id, name FROM products WHERE id = ?', [req.params.id]);
    await pool.query('UPDATE products SET approved = TRUE, rejection_reason = NULL WHERE id = ?', [req.params.id]);
    if (prod.length > 0 && prod[0].seller_id) {
      try {
        await pool.query("CREATE TABLE IF NOT EXISTS notifications (id INT AUTO_INCREMENT PRIMARY KEY, user_id INT NOT NULL, type VARCHAR(50) DEFAULT 'general', title VARCHAR(200) NOT NULL, message TEXT DEFAULT NULL, link VARCHAR(500) DEFAULT NULL, read_at TIMESTAMP NULL DEFAULT NULL, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP) DEFAULT CHARSET=utf8mb4");
        await pool.query('INSERT INTO notifications (user_id, type, title, message, link) VALUES (?, ?, ?, ?, ?)',
          [prod[0].seller_id, 'product_approved', 'Annonce approuvée',
           `Votre annonce "${prod[0].name}" a été approuvée et est maintenant visible sur le site.`,
           '/seller']);
      } catch (nErr) { console.error('Notif failed:', nErr.message); }
    }
    res.json({ message: 'Produit approuve.' });
  } catch (err) {
    res.status(500).json({ message: 'Erreur serveur.' });
  }
});

router.put('/products/:id/reject', authenticate, adminOnly, async (req, res) => {
  try {
    try { await pool.query('ALTER TABLE products ADD COLUMN approved TINYINT(1) DEFAULT 1'); } catch {}
    try { await pool.query(`ALTER TABLE products ADD COLUMN rejection_reason VARCHAR(500) DEFAULT NULL`); } catch {}
    const { reason } = req.body;
    const rejectionReason = reason || 'Annonce non conforme à nos conditions.';
    const [prod] = await pool.query('SELECT seller_id, name FROM products WHERE id = ?', [req.params.id]);
    await pool.query('UPDATE products SET approved = FALSE, rejection_reason = ? WHERE id = ?', [rejectionReason, req.params.id]);
    if (prod.length > 0 && prod[0].seller_id) {
      try {
        await pool.query("CREATE TABLE IF NOT EXISTS notifications (id INT AUTO_INCREMENT PRIMARY KEY, user_id INT NOT NULL, type VARCHAR(50) DEFAULT 'general', title VARCHAR(200) NOT NULL, message TEXT DEFAULT NULL, link VARCHAR(500) DEFAULT NULL, read_at TIMESTAMP NULL DEFAULT NULL, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP) DEFAULT CHARSET=utf8mb4");
        await pool.query('INSERT INTO notifications (user_id, type, title, message, link) VALUES (?, ?, ?, ?, ?)',
          [prod[0].seller_id, 'product_rejected', 'Annonce refusée',
           `Votre annonce "${prod[0].name}" a été refusée. Raison : ${rejectionReason}`,
           '/seller']);
      } catch (nErr) { console.error('Notif failed:', nErr.message); }
    }
    res.json({ message: 'Produit refusé.', reason: rejectionReason });
  } catch (err) {
    res.status(500).json({ message: 'Erreur serveur.' });
  }
});

// ---- Suspend / Un-suspend users (VPN, manual) ----
router.put('/users/:id/suspend', authenticate, adminOnly, async (req, res) => {
  try {
    const { reason } = req.body;
    const userId = Number(req.params.id);
    await pool.query('UPDATE users SET suspended = 1, suspension_reason = ? WHERE id = ?', [
      reason || 'Compte suspendu par l\'administration',
      userId
    ]);
    res.json({ message: 'Compte suspendu avec succes.' });
  } catch (err) {
    res.status(500).json({ message: 'Erreur suspension.', error: err.message });
  }
});

router.put('/users/:id/unsuspend', authenticate, adminOnly, async (req, res) => {
  try {
    const userId = Number(req.params.id);
    await pool.query('UPDATE users SET suspended = 0, suspension_reason = NULL, vpn_strike_count = 0, vpn_strike_date = NULL WHERE id = ?', [userId]);
    res.json({ message: 'Compte re-active avec succes.' });
  } catch (err) {
    res.status(500).json({ message: 'Erreur reactivation.', error: err.message });
  }
});

router.put('/users/:id/premium', authenticate, adminOnly, async (req, res) => {
  try {
    const userId = Number(req.params.id);
    const { premium, expiresAt } = req.body;
    await pool.query('UPDATE users SET premium = ?, premium_expires_at = ? WHERE id = ?', [
      premium ? 1 : 0,
      premium ? (expiresAt || null) : null,
      userId
    ]);
    res.json({ message: premium ? 'Compte premium active.' : 'Premium retire du compte.' });
  } catch (err) {
    res.status(500).json({ message: 'Erreur premium.', error: err.message });
  }
});

// ---- Admin stats ----
router.get('/products', authenticate, adminOnly, async (req, res) => {
  try {
    try { await pool.query('ALTER TABLE products ADD COLUMN approved TINYINT(1) DEFAULT 1'); } catch {}
    const [rows] = await pool.query('SELECT p.*, u.full_name as seller_name, u.store_name FROM products p LEFT JOIN users u ON p.seller_id = u.id ORDER BY p.id DESC');
    res.json(rows);
  } catch (err) {
    res.status(500).json({ message: 'Erreur serveur.' });
  }
});

router.get('/store-products', authenticate, adminOnly, async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 50));
    const offset = (page - 1) * limit;
    const [countRows] = await pool.query("SELECT COUNT(*) as total FROM products WHERE product_type = 'store'");
    const total = countRows[0].total;
    const [rows] = await pool.query("SELECT * FROM products WHERE product_type = 'store' ORDER BY id DESC LIMIT ? OFFSET ?", [limit, offset]);
    const [featuredCount] = await pool.query("SELECT COUNT(*) as c FROM products WHERE product_type = 'store' AND featured = 1");
    const [inStock] = await pool.query("SELECT COUNT(*) as c FROM products WHERE product_type = 'store' AND stock > 0");
    const [soldCount] = await pool.query("SELECT COUNT(*) as c FROM products WHERE product_type = 'store' AND status = 'vendu'");
    res.json({ products: rows, total, page, limit, totalPages: Math.ceil(total / limit), stats: { total, featured: featuredCount[0].c, inStock: inStock[0].c, sold: soldCount[0].c } });
  } catch (err) {
    res.status(500).json({ message: 'Erreur serveur.' });
  }
});

router.get('/store-contacts', authenticate, adminOnly, async (req, res) => {
  try {
    await pool.query("CREATE TABLE IF NOT EXISTS store_contacts (id INT AUTO_INCREMENT PRIMARY KEY, product_id INT NOT NULL, product_name VARCHAR(200) DEFAULT NULL, client_name VARCHAR(100) NOT NULL, client_phone VARCHAR(20) NOT NULL, message TEXT DEFAULT NULL, status VARCHAR(20) DEFAULT 'en_attente', created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)");
    try { await pool.query("ALTER TABLE store_contacts ADD COLUMN admin_deleted TINYINT(1) DEFAULT 0"); } catch (e) {}
    try { await pool.query("ALTER TABLE store_contacts ADD COLUMN user_id INT DEFAULT NULL"); } catch (e) {}
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 50));
    const offset = (page - 1) * limit;
    let countRows, rows;
    try {
      [countRows] = await pool.query('SELECT COUNT(*) as total FROM store_contacts WHERE (admin_deleted = 0 OR admin_deleted IS NULL)');
      [rows] = await pool.query('SELECT sc.*, p.slug, p.image FROM store_contacts sc LEFT JOIN products p ON sc.product_id = p.id WHERE (sc.admin_deleted = 0 OR sc.admin_deleted IS NULL) ORDER BY sc.created_at DESC LIMIT ? OFFSET ?', [limit, offset]);
    } catch (e) {
      try {
        [countRows] = await pool.query('SELECT COUNT(*) as total FROM store_contacts');
        [rows] = await pool.query('SELECT sc.*, p.slug, p.image FROM store_contacts sc LEFT JOIN products p ON sc.product_id = p.id ORDER BY sc.created_at DESC LIMIT ? OFFSET ?', [limit, offset]);
        console.log('store-contacts fallback sans admin_deleted:', e.message);
      } catch (e2) {
        console.error('store-contacts fallback aussi echoue:', e2.message);
        countRows = [{ total: 0 }];
        rows = [];
      }
    }
    const total = countRows && countRows[0] ? countRows[0].total : 0;
    res.json({ contacts: rows || [], total, page, limit, totalPages: Math.ceil(total / limit) });
  } catch (err) {
    console.error('store-contacts outer error:', err.message, err.stack?.split('\n')[0]);
    res.status(500).json({ message: 'Erreur serveur.' });
  }
});

router.put('/store-contacts/:id/status', authenticate, adminOnly, async (req, res) => {
  try {
    try { await pool.query("ALTER TABLE store_contacts ADD COLUMN status VARCHAR(20) DEFAULT 'en_attente'"); } catch (e) { if (e.errno !== 1060 && e.code !== 'ER_DUP_FIELDNAME') {} }
    const { status } = req.body;
    if (!['en_attente', 'contacte', 'termine'].includes(status)) return res.status(400).json({ message: 'Statut invalide.' });
    await pool.query('UPDATE store_contacts SET status = ? WHERE id = ?', [status, req.params.id]);
    res.json({ message: 'Statut mis a jour.' });
  } catch (err) {
    console.error('store-contact status update error:', err.sqlMessage || err.message);
    res.status(500).json({ message: 'Erreur serveur.' });
  }
});

router.delete('/store-contacts/:id', authenticate, adminOnly, async (req, res) => {
  try {
    try { await pool.query("ALTER TABLE store_contacts ADD COLUMN admin_deleted TINYINT(1) DEFAULT 0"); } catch (e) {}
    await pool.query('UPDATE store_contacts SET admin_deleted = 1 WHERE id = ?', [req.params.id]);
    res.json({ message: 'Demande supprimee de la vue admin.' });
  } catch (err) {
    res.status(500).json({ message: 'Erreur serveur.' });
  }
});

router.get('/dashboard-stats', authenticate, adminOnly, async (req, res) => {
  try {
    // Users stats
    const [allUsers] = await pool.query('SELECT id, role, premium, premium_expires_at, suspended, phone_verified, created_at FROM users');
    const totalUsers = allUsers.length;
    const byRole = { client: allUsers.filter(u => u.role === 'client').length, seller: allUsers.filter(u => u.role === 'seller').length, admin: allUsers.filter(u => u.role === 'admin' || u.role === 'superadmin').length };
    const byStatus = { actif: allUsers.filter(u => !u.suspended).length, suspended: allUsers.filter(u => !!u.suspended).length };
    const now = new Date();
    const byPremium = {
      premium: allUsers.filter(u => u.premium && (!u.premium_expires_at || new Date(u.premium_expires_at) > now)).length,
      nonPremium: allUsers.filter(u => !u.premium || (u.premium_expires_at && new Date(u.premium_expires_at) <= now)).length
    };
    const byVerified = { verified: allUsers.filter(u => !!u.phone_verified).length, unverified: allUsers.filter(u => !u.phone_verified).length };

    // Monthly registrations (last 6 months)
    const monthlyUsers = [];
    for (let i = 5; i >= 0; i--) {
      const d = new Date(); d.setMonth(d.getMonth() - i);
      const key = `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}`;
      const label = d.toLocaleDateString('fr-FR', { month: 'short' });
      const count = allUsers.filter(u => u.created_at && new Date(u.created_at).toISOString().slice(0,7) === key).length;
      monthlyUsers.push({ month: label, count });
    }

    // Products stats
    let productsStats = { total: 0, pending: 0, approved: 0, store: 0, vendor: 0, vendu: 0 };
    try {
      const [prods] = await pool.query('SELECT id, approved, product_type, status, seller_id FROM products');
      productsStats.total = prods.length;
      productsStats.pending = prods.filter(p => p.approved === 0).length;
      productsStats.approved = prods.filter(p => p.approved === 1).length;
      productsStats.store = prods.filter(p => p.product_type === 'store').length;
      productsStats.vendor = prods.filter(p => p.product_type !== 'store' || !p.product_type).length;
      productsStats.vendu = prods.filter(p => p.status === 'vendu').length;
    } catch {}

    // Sales stats (orders if exists, else use vendu products as proxy)
    let salesStats = { totalOrders: 0, totalRevenue: 0, monthly: [] };
    try {
      const [orders] = await pool.query('SELECT id, total_price, created_at, status FROM orders');
      salesStats.totalOrders = orders.length;
      salesStats.totalRevenue = orders.reduce((s,o) => s + Number(o.total_price||0), 0);
      for (let i = 5; i >= 0; i--) {
        const d = new Date(); d.setMonth(d.getMonth() - i);
        const key = `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}`;
        const label = d.toLocaleDateString('fr-FR', { month: 'short' });
        const monthOrders = orders.filter(o => o.created_at && new Date(o.created_at).toISOString().slice(0,7) === key);
        salesStats.monthly.push({ month: label, orders: monthOrders.length, revenue: monthOrders.reduce((s,o)=>s+Number(o.total_price||0),0) });
      }
    } catch {
      // fallback: use vendu products as sales
      try {
        const [vendus] = await pool.query("SELECT price, created_at FROM products WHERE status='vendu'");
        salesStats.totalOrders = vendus.length;
        salesStats.totalRevenue = vendus.reduce((s,p)=>s+Number(p.price||0),0);
        for (let i = 5; i >= 0; i--) {
          const d = new Date(); d.setMonth(d.getMonth() - i);
          const key = `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}`;
          const label = d.toLocaleDateString('fr-FR', { month: 'short' });
          const m = vendus.filter(p => p.created_at && new Date(p.created_at).toISOString().slice(0,7) === key);
          salesStats.monthly.push({ month: label, orders: m.length, revenue: m.reduce((s,p)=>s+Number(p.price||0),0) });
        }
      } catch {}
    }

    // Credit & Premium payments
    let creditStats = { total: 0, pending: 0, confirme: 0 };
    let premiumStats = { total: 0, pending: 0, actif: 0 };
    try { const [c] = await pool.query('SELECT status FROM credit_purchases'); creditStats.total=c.length; creditStats.pending=c.filter(x=>x.status==='en_attente').length; creditStats.confirme=c.filter(x=>x.status==='confirme').length; } catch {}
    try { const [p] = await pool.query('SELECT status FROM premium_payments'); premiumStats.total=p.length; premiumStats.pending=p.filter(x=>x.status==='en_attente').length; premiumStats.actif=p.filter(x=>x.status==='actif').length; } catch {}

    res.json({
      users: { total: totalUsers, byRole, byStatus, byPremium, byVerified, monthly: monthlyUsers },
      products: productsStats,
      sales: salesStats,
      credits: creditStats,
      premiumPayments: premiumStats
    });
  } catch (err) {
    console.error('dashboard-stats error:', err.message);
    res.status(500).json({ message: 'Erreur serveur.' });
  }
});

router.get('/users', authenticate, adminOnly, async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 50));
    const offset = (page - 1) * limit;
    try { await pool.query('ALTER TABLE users ADD COLUMN totp_enabled TINYINT(1) DEFAULT 0'); } catch {}
    const [countRows] = await pool.query('SELECT COUNT(*) as total FROM users');
    const total = countRows[0].total;
    let rows;
    try {
      [rows] = await pool.query('SELECT id, full_name, email, phone, role, phone_verified, created_at, store_name, premium, credit_balance, terms_accepted, suspended, suspension_reason, totp_enabled FROM users ORDER BY id ASC LIMIT ? OFFSET ?', [limit, offset]);
    } catch (e) {
      if (e.errno === 1054 || e.code === 'ER_BAD_FIELD_ERROR') {
        [rows] = await pool.query('SELECT id, full_name, email, phone, role, phone_verified, created_at, store_name, premium, credit_balance, terms_accepted, suspended, suspension_reason FROM users ORDER BY id ASC LIMIT ? OFFSET ?', [limit, offset]);
        rows = rows.map(r => ({ ...r, totp_enabled: 0 }));
      } else throw e;
    }
    res.json({ users: rows, total, page, limit, totalPages: Math.ceil(total / limit) });
  } catch (err) {
    res.status(500).json({ message: 'Erreur serveur.' });
  }
});

// ---- 2FA client: statut + reset/deblocage par l'admin ----
const tfaAttempts = require('./auth').tfaAttempts || new Map();

router.get('/users/:id/2fa', authenticate, adminOnly, async (req, res) => {
  try {
    const targetId = Number(req.params.id);
    const [rows] = await pool.query('SELECT totp_enabled FROM users WHERE id = ?', [targetId]);
    if (rows.length === 0) return res.status(404).json({ message: 'Utilisateur introuvable.' });
    const att = tfaAttempts.get(targetId);
    const locked = !!(att && att.lockedUntil && Date.now() < att.lockedUntil);
    res.json({ enabled: !!rows[0].totp_enabled, locked });
  } catch (err) {
    if (err.errno === 1054 || err.code === 'ER_BAD_FIELD_ERROR') return res.json({ enabled: false, locked: false });
    res.status(500).json({ message: 'Erreur serveur.' });
  }
});

router.post('/users/:id/2fa', authenticate, adminOnly, async (req, res) => {
  try {
    const targetId = Number(req.params.id);
    const { action } = req.body;
    if (!['disable', 'unlock'].includes(action)) {
      return res.status(400).json({ message: 'Action invalide (disable | unlock).' });
    }
    if (targetId === 1) return res.status(403).json({ message: 'Compte super-admin protege.' });
    const [rows] = await pool.query('SELECT id FROM users WHERE id = ?', [targetId]);
    if (rows.length === 0) return res.status(404).json({ message: 'Utilisateur introuvable.' });
    if (action === 'disable') {
      try { await pool.query('ALTER TABLE users ADD COLUMN totp_gen INT DEFAULT 0'); } catch {}
      await pool.query('UPDATE users SET totp_secret = NULL, totp_enabled = 0, totp_backup = NULL, totp_gen = COALESCE(totp_gen, 0) + 1 WHERE id = ?', [targetId]);
      tfaAttempts.delete(targetId);
      return res.json({ message: '2FA desactivee pour ce compte.' });
    }
    tfaAttempts.delete(targetId);
    return res.json({ message: 'Blocage 2FA leve pour ce compte.' });
  } catch (err) {
    res.status(500).json({ message: 'Erreur serveur.' });
  }
});

router.put('/users/:id/store-name', authenticate, adminOnly, async (req, res) => {
  try {
    const { store_name } = req.body;
    if (!store_name || !store_name.trim()) return res.status(400).json({ message: 'Nom de store requis.' });
    const [users] = await pool.query('SELECT id FROM users WHERE id = ?', [req.params.id]);
    if (users.length === 0) return res.status(404).json({ message: 'Utilisateur introuvable.' });
    await pool.query('UPDATE users SET store_name = ? WHERE id = ?', [store_name.trim(), req.params.id]);
    res.json({ message: 'Nom de store mis a jour avec succes.' });
  } catch (err) {
    res.status(500).json({ message: 'Erreur serveur.' });
  }
});

// ---- Installments (admin confirm/reject) ----


// ---- Newsletter ----
router.post('/newsletter/send', authenticate, adminOnly, async (req, res) => {
  try {
    const { title, content, emails } = req.body;
    if (!title || !content || !emails || !Array.isArray(emails) || emails.length === 0) {
      return res.status(400).json({ message: 'Titre, contenu et liste d\'emails requis.' });
    }
    const { send: mailSend, newsletter: newsletterTpl } = require('../emails');
    let sent = 0;
    for (const email of emails) {
      try {
        await mailSend({
          to: email,
          subject: title,
          html: newsletterTpl({ title, content, unsubscribeLink: `https://www.occasionetgarantie.store/unsubscribe?email=${encodeURIComponent(email)}` }),
        });
        sent++;
      } catch (e) { console.log('Newsletter send failed for', email, e.message); }
    }
    res.json({ message: `Newsletter envoyee a ${sent}/${emails.length} destinataires.` });
  } catch (err) {
    console.error('Newsletter error:', err.message);
    res.status(500).json({ message: 'Erreur serveur.' });
  }
});

// ---- Password gate for sensitive vendor-logs (hash bcrypt, jamais en clair) ----
const vendorLogsAccess = new Map(); // adminId -> expiresAt
const vendorLogsResetOtp = new Map(); // adminId -> { code, expiresAt }
const VENDOR_ACCESS_TTL = 30 * 60 * 1000;
const VENDOR_RESET_OTP_TTL = 5 * 60 * 1000;
const DEFAULT_VENDOR_LOGS_HASH = '$2b$10$Ow.5TcsKWmrbAHsJo29Ar.HoLWGdvv2Bo24aHlH3W2BLcX5.hnKSu';

async function ensureSettingsTable() {
  try {
    await pool.query('CREATE TABLE IF NOT EXISTS app_settings (`key` VARCHAR(100) PRIMARY KEY, `value` TEXT, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP)');
  } catch {}
}

async function getVendorLogsHash() {
  await ensureSettingsTable();
  try {
    const [rows] = await pool.query('SELECT `value` FROM app_settings WHERE `key` = ?', ['vendor_logs_password_hash']);
    if (rows.length > 0 && rows[0].value) return rows[0].value;
  } catch {}
  return process.env.VENDOR_LOGS_PASSWORD_HASH || DEFAULT_VENDOR_LOGS_HASH;
}

function requireVendorLogsAccess(req, res, next) {
  const until = vendorLogsAccess.get(req.user.id);
  if (until && Date.now() < until) return next();
  return res.status(403).json({ message: 'Mot de passe requis pour acceder au journal.', passwordRequired: true });
}

router.post('/vendor-logs/unlock', authenticate, adminOnly, async (req, res) => {
  try {
    const { password } = req.body;
    if (!password) return res.status(400).json({ message: 'Mot de passe requis.' });
    const hash = await getVendorLogsHash();
    const ok = await bcrypt.compare(String(password), hash);
    if (!ok) return res.status(400).json({ message: 'Mot de passe incorrect.' });
    vendorLogsAccess.set(req.user.id, Date.now() + VENDOR_ACCESS_TTL);
    res.json({ message: 'Acces autorise.', accessMinutes: 30 });
  } catch (err) {
    res.status(500).json({ message: 'Erreur serveur.' });
  }
});

router.post('/vendor-logs/forgot', authenticate, adminOnly, async (req, res) => {
  try {
    const [rows] = await pool.query('SELECT full_name, phone, email FROM users WHERE id = ?', [req.user.id]);
    if (rows.length === 0) return res.status(404).json({ message: 'Admin introuvable.' });
    const admin = rows[0];
    const code = crypto.randomInt(100000, 999999).toString();
    vendorLogsResetOtp.set(req.user.id, { code, expiresAt: Date.now() + VENDOR_RESET_OTP_TTL });
    let sentVia = 'sms';
    let maskedTo = (admin.phone || '').replace(/\d(?=\d{2})/g, '*');
    try {
      if (!admin.phone) throw new Error('no admin phone');
      await sms.sendOtp(admin.phone, `Occasion & Garantie : code de recuperation Journal vendeurs ${code}. Valable 5 min.`);
    } catch (smsErr) {
      console.error('Vendor-logs reset SMS failed:', smsErr.message);
      sentVia = 'email';
      maskedTo = (admin.email || '').replace(/(.{2})(.*)(@.*)/, (_, a, b, c) => a + '*'.repeat(Math.max(b.length, 3)) + c);
      try {
        await send({
          to: admin.email,
          subject: 'Code de récupération - Journal des vendeurs',
          html: `<div style="font-family:Arial,sans-serif;max-width:420px;margin:0 auto;padding:24px"><h2 style="color:#1e293b">Récupération</h2><p>Bonjour ${admin.full_name || ''},</p><p>Votre code de récupération :</p><div style="font-size:32px;font-weight:800;letter-spacing:8px;text-align:center;background:#f1f5f9;border-radius:8px;padding:16px;margin:16px 0">${code}</div><p style="color:#64748b;font-size:13px">Valable 5 minutes. Ne le partagez avec personne.</p></div>`,
        });
      } catch (mailErr) {
        console.error('Vendor-logs reset email failed:', mailErr.message);
        return res.status(500).json({ message: 'Impossible d\'envoyer le code. Reessayez plus tard.' });
      }
    }
    res.json({ message: 'Code envoye.', sentVia, maskedTo, expiresIn: 300 });
  } catch (err) {
    res.status(500).json({ message: 'Erreur serveur.' });
  }
});

router.post('/vendor-logs/reset', authenticate, adminOnly, async (req, res) => {
  try {
    const { otp, newPassword } = req.body;
    if (!otp) return res.status(400).json({ message: 'Code requis.' });
    if (!newPassword || String(newPassword).length < 8) {
      return res.status(400).json({ message: 'Nouveau mot de passe requis (8 caracteres minimum).' });
    }
    const entry = vendorLogsResetOtp.get(req.user.id);
    if (!entry) return res.status(400).json({ message: 'Demandez d\'abord un code.' });
    if (Date.now() > entry.expiresAt) {
      vendorLogsResetOtp.delete(req.user.id);
      return res.status(400).json({ message: 'Code expire. Demandez un nouveau code.' });
    }
    if (entry.code !== String(otp).trim()) return res.status(400).json({ message: 'Code incorrect.' });
    const hash = await bcrypt.hash(String(newPassword), 10);
    await ensureSettingsTable();
    await pool.query('INSERT INTO app_settings (`key`, `value`) VALUES (?, ?) ON DUPLICATE KEY UPDATE `value` = VALUES(`value`)', ['vendor_logs_password_hash', hash]);
    vendorLogsResetOtp.delete(req.user.id);
    vendorLogsAccess.set(req.user.id, Date.now() + VENDOR_ACCESS_TTL);
    res.json({ message: 'Mot de passe mis a jour. Acces autorise.', accessMinutes: 30 });
  } catch (err) {
    res.status(500).json({ message: 'Erreur serveur.' });
  }
});

router.get('/vendor-logs', authenticate, adminOnly, requireVendorLogsAccess, async (req, res) => {
  try {
      try { await pool.query(`CREATE TABLE IF NOT EXISTS vendor_activity_log (
      id INT AUTO_INCREMENT PRIMARY KEY,
      user_id INT NOT NULL,
      action VARCHAR(50) NOT NULL,
      ip_address VARCHAR(45) DEFAULT NULL,
      isp VARCHAR(200) DEFAULT NULL,
      city VARCHAR(100) DEFAULT NULL,
      region VARCHAR(100) DEFAULT NULL,
      country VARCHAR(100) DEFAULT NULL,
      is_vpn TINYINT(1) DEFAULT 0,
      is_datacenter TINYINT(1) DEFAULT 0,
      vpn_warned_at DATETIME DEFAULT NULL,
      user_agent TEXT DEFAULT NULL,
      product_id INT DEFAULT NULL,
      details TEXT DEFAULT NULL,
      latitude DECIMAL(10,7) DEFAULT NULL,
      longitude DECIMAL(10,7) DEFAULT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`); } catch (e) { console.log('vendor_activity_log table:', e.message); }
    try { await pool.query('ALTER TABLE vendor_activity_log ADD COLUMN isp VARCHAR(200) DEFAULT NULL'); } catch (e) { if (e.errno !== 1060 && e.code !== 'ER_DUP_FIELDNAME') console.log('isp col:', e.message); }
    try { await pool.query('ALTER TABLE vendor_activity_log ADD COLUMN city VARCHAR(100) DEFAULT NULL'); } catch (e) { if (e.errno !== 1060 && e.code !== 'ER_DUP_FIELDNAME') console.log('city col:', e.message); }
    try { await pool.query('ALTER TABLE vendor_activity_log ADD COLUMN region VARCHAR(100) DEFAULT NULL'); } catch (e) { if (e.errno !== 1060 && e.code !== 'ER_DUP_FIELDNAME') console.log('region col:', e.message); }
    try { await pool.query('ALTER TABLE vendor_activity_log ADD COLUMN country VARCHAR(100) DEFAULT NULL'); } catch (e) { if (e.errno !== 1060 && e.code !== 'ER_DUP_FIELDNAME') console.log('country col:', e.message); }
    try { await pool.query('ALTER TABLE vendor_activity_log ADD COLUMN is_vpn TINYINT(1) DEFAULT 0'); } catch (e) { if (e.errno !== 1060 && e.code !== 'ER_DUP_FIELDNAME') console.log('is_vpn col:', e.message); }
    try { await pool.query('ALTER TABLE vendor_activity_log ADD COLUMN vpn_warned_at DATETIME DEFAULT NULL'); } catch (e) { if (e.errno !== 1060 && e.code !== 'ER_DUP_FIELDNAME') console.log('vpn_warned_at col:', e.message); }
    try { await pool.query('ALTER TABLE vendor_activity_log ADD COLUMN latitude DECIMAL(10,7) DEFAULT NULL'); } catch (e) { if (e.errno !== 1060 && e.code !== 'ER_DUP_FIELDNAME') console.log('latitude col:', e.message); }
    try { await pool.query('ALTER TABLE vendor_activity_log ADD COLUMN longitude DECIMAL(10,7) DEFAULT NULL'); } catch (e) { if (e.errno !== 1060 && e.code !== 'ER_DUP_FIELDNAME') console.log('longitude col:', e.message); }

    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 50));
    const offset = (page - 1) * limit;

    const [[{ total }]] = await pool.query(
      `SELECT COUNT(*) AS total FROM vendor_activity_log`
    );

    const [rows] = await pool.query(
      `SELECT l.*, u.full_name, u.store_name, u.email, u.phone
       FROM vendor_activity_log l
       LEFT JOIN users u ON l.user_id = u.id
       ORDER BY l.created_at DESC LIMIT ? OFFSET ?`,
      [limit, offset]
    );
    res.json({ logs: rows, total, totalPages: Math.max(1, Math.ceil(total / limit)), page, limit });
  } catch (err) {
    res.status(500).json({ message: 'Erreur serveur.' });
  }
});

// Met a jour la localisation d'un log avec le GPS de l'appareil (remplace l'IP).
router.post('/vendor-logs/location', authenticate, adminOnly, requireVendorLogsAccess, async (req, res) => {
  try {
    const { latitude, longitude, logId } = req.body || {};
    const lat = parseFloat(latitude);
    const lng = parseFloat(longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      return res.status(400).json({ message: 'Coordonnees GPS invalides.' });
    }
    const { resolveCoords } = require('../services/tracker');
    const geo = await resolveCoords(lat, lng);
    let where = 'user_id = ?';
    const params = [req.user.id];
    if (logId) { where = 'id = ?'; params[0] = Number(logId); }
    const [r] = await pool.query(
      `UPDATE vendor_activity_log SET latitude = ?, longitude = ?, city = COALESCE(?, city), region = COALESCE(?, region), country = COALESCE(?, country) WHERE ${where} ORDER BY id DESC LIMIT 1`,
      [lat, lng, geo.city, geo.region, geo.country, ...params]
    );
    res.json({ message: 'Localisation mise a jour.', changed: r.affectedRows, city: geo.city, region: geo.region, country: geo.country });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// Removed debug endpoint

router.post('/vendor-logs/reindex', authenticate, adminOnly, requireVendorLogsAccess, async (req, res) => {
  try {
    const { resolveIp } = require('../services/tracker');
    let rows = [];
    try {
      [rows] = await pool.query('SELECT id, ip_address, user_id FROM vendor_activity_log');
    } catch (selErr) {
      return res.status(500).json({ message: 'Erreur SELECT reindex.', error: selErr.message, sql: selErr.sql || 'SELECT id, ip_address FROM vendor_activity_log' });
    }
    let done = 0;
    const vpnUsers = new Set();
    for (const row of rows) {
      try {
        const info = await resolveIp(row.ip_address, true);
        const isVpn = info.isVpn ? 1 : 0;
        await pool.query(
          'UPDATE vendor_activity_log SET isp = ?, city = ?, region = ?, country = ?, is_vpn = ?, is_datacenter = ?, latitude = COALESCE(latitude, ?), longitude = COALESCE(longitude, ?) WHERE id = ?',
          [info.isp, info.city, info.region, info.country, isVpn, info.isDatacenter ? 1 : 0, info.latitude, info.longitude, row.id]
        );
        if (isVpn && row.user_id) vpnUsers.add(row.user_id);
        done++;
      } catch (rowErr) {
        console.error('Reindex row error:', row.id, row.ip_address, rowErr.message);
      }
    }
    if (vpnUsers.size > 0) {
      try { await pool.query("ALTER TABLE users ADD COLUMN has_vpn_history TINYINT(1) DEFAULT 0"); } catch (e) {}
      for (const uid of vpnUsers) {
        await pool.query('UPDATE users SET has_vpn_history = 1 WHERE id = ?', [uid]);
      }
    }
    res.json({ reindexed: done, total: rows.length, vpn_users_found: vpnUsers.size });
  } catch (err) {
    res.status(500).json({ message: 'Erreur serveur.' });
  }
});

// -- Managed Vendors (comptes vendeur créés par l'admin) --

router.get('/managed-vendors', authenticate, adminOnly, async (req, res) => {
  try {
    try { await pool.query("ALTER TABLE users ADD COLUMN admin_managed_id INT DEFAULT NULL"); } catch (e) { if (e.errno !== 1060 && e.code !== 'ER_DUP_FIELDNAME') {} }
    try { await pool.query("ALTER TABLE users ADD COLUMN ville VARCHAR(100) DEFAULT NULL"); } catch (e) { if (e.errno !== 1060 && e.code !== 'ER_DUP_FIELDNAME') {} }
    const [rows] = await pool.query(
      `SELECT id, full_name, store_name, email, phone, ville, created_at FROM users WHERE admin_managed_id IS NOT NULL ORDER BY created_at DESC`
    );
    res.json(rows);
  } catch (err) {
    res.status(500).json({ message: 'Erreur serveur.' });
  }
});

router.post('/managed-vendors', authenticate, adminOnly, async (req, res) => {
  try {
    const bcrypt = require('bcryptjs');
    try { await pool.query("ALTER TABLE users ADD COLUMN admin_managed_id INT DEFAULT NULL"); } catch (e) { if (e.errno !== 1060 && e.code !== 'ER_DUP_FIELDNAME') {} }
    try { await pool.query("ALTER TABLE users ADD COLUMN ville VARCHAR(100) DEFAULT NULL"); } catch (e) { if (e.errno !== 1060 && e.code !== 'ER_DUP_FIELDNAME') {} }
    const { full_name, store_name, ville } = req.body;
    const rawPw = Math.random().toString(36).slice(2, 8) + Math.random().toString(36).slice(2, 8);
    const password = await bcrypt.hash(rawPw, 10);
    const email = `vendeur-${Date.now()}@occasionetgarantie.store`;
    const [result] = await pool.query(
      `INSERT INTO users (full_name, store_name, email, password, phone, role, phone_verified, admin_managed_id, ville, created_at) VALUES (?, ?, ?, ?, ?, 'seller', 1, ?, ?, NOW())`,
      [full_name || 'Vendeur', store_name || null, email, password, null, req.user.id, ville || null]
    );
    res.json({ id: result.insertId, email, password: rawPw, full_name, store_name, ville });
  } catch (err) {
    res.status(500).json({ message: 'Erreur creation vendeur.', error: err.message });
  }
});

router.delete('/managed-vendors/:id', authenticate, adminOnly, async (req, res) => {
  try {
    await pool.query('DELETE FROM users WHERE id = ? AND admin_managed_id IS NOT NULL', [req.params.id]);
    res.json({ message: 'Vendeur supprime.' });
  } catch (err) {
    res.status(500).json({ message: 'Erreur suppression.', error: err.message });
  }
});

router.post('/managed-vendors/:id/reset-password', authenticate, adminOnly, async (req, res) => {
  try {
    const bcrypt = require('bcryptjs');
    const [vendors] = await pool.query('SELECT id, full_name, email FROM users WHERE id = ? AND admin_managed_id IS NOT NULL', [req.params.id]);
    if (vendors.length === 0) return res.status(404).json({ message: 'Vendeur introuvable.' });
    const rawPw = Math.random().toString(36).slice(2, 8) + Math.random().toString(36).slice(2, 8);
    const password = await bcrypt.hash(rawPw, 10);
    try { await pool.query('ALTER TABLE users ADD COLUMN token_version INT DEFAULT 0'); } catch {}
    await pool.query('UPDATE users SET password = ?, token_version = COALESCE(token_version, 0) + 1 WHERE id = ?', [password, req.params.id]);
    res.json({ id: vendors[0].id, email: vendors[0].email, password: rawPw, full_name: vendors[0].full_name });
  } catch (err) {
    res.status(500).json({ message: 'Erreur reinitialisation.', error: err.message });
  }
});

const GSM = 'https://fdn2.gsmarena.com/vv/bigpic/';
const seedProducts = [  { name: 'Samsung Galaxy A07 2026', brand: 'Samsung', category_id: 1, state: 'neuf', warranty: '12 mois', stock: 10, slug: 'samsung-galaxy-a07-2026', price: 1499, old_price: 1899, description: 'Le Samsung Galaxy A07 2026 est un smartphone d\'entrée de gamme avec écran HD+ 6.5 pouces, batterie 5000mAh et double appareil photo 50MP+2MP.', image: GSM + 'samsung-galaxy-a07-5g.jpg' },
  { name: 'Samsung Galaxy A17 2026', brand: 'Samsung', category_id: 1, state: 'neuf', warranty: '12 mois', stock: 10, slug: 'samsung-galaxy-a17-2026', price: 2499, old_price: 2899, description: 'Le Samsung Galaxy A17 2026 offre un écran Super AMOLED 6.6 pouces 90Hz, processeur octa-core et triple appareil photo 50MP+5MP+2MP.', image: GSM + 'samsung-galaxy-a17-5g.jpg' },
  { name: 'Samsung Galaxy S26', brand: 'Samsung', category_id: 1, state: 'neuf', warranty: '12 mois', stock: 5, slug: 'samsung-galaxy-s26', price: 10999, old_price: 11999, description: 'Le Samsung Galaxy S26 2026 est un flagship avec écran Dynamic AMOLED 6.7 pouces 120Hz, processeur Exynos 2600 et quadruple appareil photo 200MP+50MP+12MP+10MP.', image: GSM + 'samsung-galaxy-s26.jpg' },
  { name: 'Samsung Galaxy S26 Ultra', brand: 'Samsung', category_id: 1, state: 'neuf', warranty: '12 mois', stock: 3, slug: 'samsung-galaxy-s26-ultra', price: 16999, old_price: 18499, description: 'Le Samsung Galaxy S26 Ultra 2026 est le smartphone le plus avancé avec écran 6.9 pouces 120Hz LTPO AMOLED, processeur Exynos 2600, stylet S-PEN intégré et appareil photo 300MP avec zoom spatial 100x.', image: GSM + 'samsung-galaxy-s26-ultra-new.jpg' },
  { name: 'Samsung Galaxy A26 2026', brand: 'Samsung', category_id: 1, state: 'neuf', warranty: '12 mois', stock: 10, slug: 'samsung-galaxy-a26-2026', price: 3499, old_price: 3999, description: 'Smartphone Samsung Galaxy A26 2026 avec écran Super AMOLED 6.7 pouces 120Hz, batterie 5000mAh et charge rapide 25W.', image: GSM + 'samsung-galaxy-a26.jpg' },
  { name: 'Samsung Galaxy A56 2026', brand: 'Samsung', category_id: 1, state: 'neuf', warranty: '12 mois', stock: 8, slug: 'samsung-galaxy-a56-2026', price: 4999, old_price: 5499, description: 'Samsung Galaxy A56 2026 avec écran Super AMOLED 120Hz, processeur Exynos 1580 et appareil photo 50MP OIS + 12MP + 5MP.', image: GSM + 'samsung-galaxy-a56-.jpg' },
  { name: 'Samsung Galaxy Tab S10 FE 2026', brand: 'Samsung', category_id: 2, state: 'neuf', warranty: '12 mois', stock: 5, slug: 'samsung-galaxy-tab-s10-fe-2026', price: 4499, old_price: 4999, description: 'Tablette Samsung Galaxy Tab S10 FE 2026 avec écran TFT 10.9 pouces, processeur Exynos 1580 et batterie 8000mAh.', image: GSM + 'samsung-galaxy-tab-s10-fe.jpg' },
  { name: 'Xiaomi Redmi Note 17T', brand: 'Xiaomi', category_id: 1, state: 'neuf', warranty: '12 mois', stock: 10, slug: 'xiaomi-redmi-note-17t', price: 2999, old_price: 3499, description: 'Xiaomi Redmi Note 17T 2026 avec écran AMOLED 120Hz 6.7 pouces 1.5K, batterie 5500mAh et charge rapide 67W.', image: GSM + 'xiaomi-redmi-note17-cn.jpg' },
  { name: 'Xiaomi Redmi Note 17T Pro', brand: 'Xiaomi', category_id: 1, state: 'neuf', warranty: '12 mois', stock: 8, slug: 'xiaomi-redmi-note-17t-pro', price: 3999, old_price: 4499, description: 'Xiaomi Redmi Note 17T Pro 2026 avec processeur Dimensity 8400 Ultra, écran AMOLED 1.5K 120Hz et appareil photo 200MP OIS.', image: GSM + 'xiaomi-redmi-note17-cn.jpg' },
  { name: 'Xiaomi Redmi A7 Pro', brand: 'Xiaomi', category_id: 1, state: 'neuf', warranty: '12 mois', stock: 15, slug: 'xiaomi-redmi-a7-pro', price: 1299, old_price: 1599, description: 'Xiaomi Redmi A7 Pro 2026 avec écran HD+ 6.7 pouces 90Hz, batterie 5200mAh et processeur octa-core Helio G81.', image: GSM + 'xiaomi-redmi-a7-pro.jpg' },
  { name: 'Xiaomi 15T 2026', brand: 'Xiaomi', category_id: 1, state: 'neuf', warranty: '12 mois', stock: 6, slug: 'xiaomi-15t-2026', price: 6999, old_price: 7999, description: 'Xiaomi 15T 2026 avec écran AMOLED 144Hz 1.5K, processeur Snapdragon 8 Gen 4 et triple appareil photo Leica 50MP+50MP+12MP.', image: GSM + 'xiaomi-15t.jpg' },
  { name: 'Xiaomi 15T Pro 2026', brand: 'Xiaomi', category_id: 1, state: 'neuf', warranty: '12 mois', stock: 4, slug: 'xiaomi-15t-pro-2026', price: 8499, old_price: 9499, description: 'Xiaomi 15T Pro 2026 flagship avec processeur Snapdragon 8 Gen 4, écran AMOLED 2K 144Hz et batterie 6000mAh avec charge rapide 120W.', image: GSM + 'xiaomi-15t-pro.jpg' },
  { name: 'Xiaomi Pad 7S 2026', brand: 'Xiaomi', category_id: 2, state: 'neuf', warranty: '12 mois', stock: 5, slug: 'xiaomi-pad-7s-2026', price: 5499, old_price: 5999, description: 'Tablette Xiaomi Pad 7S 2026 avec écran LCD 11 pouces 120Hz, processeur Snapdragon 8 Gen 4 et batterie 8850mAh.', image: GSM + 'xiaomi-pad-7s-pro-125.jpg' },
  { name: 'OPPO Find N6 2026', brand: 'OPPO', category_id: 1, state: 'neuf', warranty: '12 mois', stock: 3, slug: 'oppo-find-n6-2026', price: 13999, old_price: 15499, description: 'OPPO Find N6 2026 smartphone pliable avec écran pliable 7.8 pouces AMOLED 120Hz, processeur Snapdragon 8 Gen 4 et triple appareil photo Hasselblad.', image: GSM + 'oppo-find-n6.jpg' },
  { name: 'OPPO Find X9 Pro 2026', brand: 'OPPO', category_id: 1, state: 'neuf', warranty: '12 mois', stock: 4, slug: 'oppo-find-x9-pro-2026', price: 12999, old_price: 14499, description: 'OPPO Find X9 Pro 2026 flagship avec écran AMOLED 6.8 pouces 120Hz LTPO, processeur Snapdragon 8 Gen 4 et quadruple appareil photo Hasselblad 50MP+50MP+50MP+50MP.', image: GSM + 'oppo-find-x9-pro.jpg' },
  { name: 'OPPO Reno 15 2026', brand: 'OPPO', category_id: 1, state: 'neuf', warranty: '12 mois', stock: 8, slug: 'oppo-reno-15-2026', price: 4499, old_price: 4999, description: 'OPPO Reno 15 2026 avec écran AMOLED 120Hz, charge rapide 80W et appareil photo 50MP avec portrait expert IA.', image: GSM + 'oppo-reno15-global.jpg' },
  { name: 'OPPO Reno 15 Pro 2026', brand: 'OPPO', category_id: 1, state: 'neuf', warranty: '12 mois', stock: 6, slug: 'oppo-reno-15-pro-2026', price: 5999, old_price: 6599, description: 'OPPO Reno 15 Pro 2026 avec écran AMOLED 120Hz, processeur Dimensity 8400 et triple appareil photo 50MP+8MP+2MP.', image: GSM + 'oppo-reno15-pro.jpg' },
  { name: 'OPPO A80 2026', brand: 'OPPO', category_id: 1, state: 'neuf', warranty: '12 mois', stock: 15, slug: 'oppo-a80-2026', price: 1699, old_price: 1999, description: 'OPPO A80 2026 smartphone d\'entrée de gamme avec écran HD+ 6.7 pouces 90Hz et batterie 5100mAh.', image: GSM + 'oppo-a80.jpg' },
  { name: 'Motorola Edge 60 Ultra 2026', brand: 'Motorola', category_id: 1, state: 'neuf', warranty: '12 mois', stock: 4, slug: 'motorola-edge-60-ultra-2026', price: 7999, old_price: 8999, description: 'Motorola Edge 60 Ultra 2026 flagship avec écran pOLED 144Hz, processeur Snapdragon 8 Gen 4 et appareil photo 200MP OIS.', image: GSM + 'motorola-edge-60-fusion.jpg' },
  { name: 'Motorola Edge 60 2026', brand: 'Motorola', category_id: 1, state: 'neuf', warranty: '12 mois', stock: 6, slug: 'motorola-edge-60-2026', price: 4299, old_price: 4799, description: 'Motorola Edge 60 2026 avec écran pOLED 144Hz, batterie 5000mAh et processeur MediaTek Dimensity 8300.', image: GSM + 'motorola-edge-60.jpg' },
  { name: 'Motorola Moto G85 2026', brand: 'Motorola', category_id: 1, state: 'neuf', warranty: '12 mois', stock: 12, slug: 'motorola-moto-g85-2026', price: 2799, old_price: 3199, description: 'Motorola Moto G85 2026 avec écran pOLED 120Hz, batterie 5000mAh et appareil photo 50MP OIS.', image: GSM + 'motorola-moto-g85.jpg' },
  { name: 'Motorola Moto G35 2026', brand: 'Motorola', category_id: 1, state: 'neuf', warranty: '12 mois', stock: 15, slug: 'motorola-moto-g35-2026', price: 1599, old_price: 1899, description: 'Motorola Moto G35 2026 avec écran LCD 90Hz HD+, batterie 5000mAh et appareil photo 50MP.', image: GSM + 'motorola-moto-g35-5g.jpg' },
  { name: 'Motorola Razr 60 2026', brand: 'Motorola', category_id: 1, state: 'neuf', warranty: '12 mois', stock: 3, slug: 'motorola-razr-60-2026', price: 9499, old_price: 10499, description: 'Motorola Razr 60 2026 smartphone pliable avec écran pliable pOLED 6.9 pouces 120Hz et écran externe 3.6 pouces.', image: GSM + 'motorola-razr-60.jpg' },
  { name: 'Infinix Note 50 2026', brand: 'Infinix', category_id: 1, state: 'neuf', warranty: '12 mois', stock: 12, slug: 'infinix-note-50-2026', price: 2199, old_price: 2499, description: 'Infinix Note 50 2026 avec écran AMOLED 120Hz, batterie 6000mAh et charge rapide 33W.', image: GSM + 'infinix-note50.jpg' },
  { name: 'Infinix Note 50 Pro 2026', brand: 'Infinix', category_id: 1, state: 'neuf', warranty: '12 mois', stock: 10, slug: 'infinix-note-50-pro-2026', price: 2799, old_price: 3199, description: 'Infinix Note 50 Pro 2026 avec écran AMOLED 120Hz, processeur Helio G100 Ultimate et triple appareil photo 108MP+2MP+2MP.', image: GSM + 'infinix-note50-pro.jpg' },
  { name: 'Infinix Hot 50 2026', brand: 'Infinix', category_id: 1, state: 'neuf', warranty: '12 mois', stock: 20, slug: 'infinix-hot-50-2026', price: 1399, old_price: 1699, description: 'Infinix Hot 50 2026 avec écran HD+ 90Hz et batterie 6000mAh.', image: GSM + 'infinix-hot-50-4g.jpg' },
  { name: 'Infinix Hot 50 Pro 2026', brand: 'Infinix', category_id: 1, state: 'neuf', warranty: '12 mois', stock: 15, slug: 'infinix-hot-50-pro-2026', price: 1999, old_price: 2399, description: 'Infinix Hot 50 Pro 2026 avec écran AMOLED 120Hz et appareil photo 108MP.', image: GSM + 'infinix-hot-50-4g.jpg' },
  { name: 'Infinix Zero 50 2026', brand: 'Infinix', category_id: 1, state: 'neuf', warranty: '12 mois', stock: 8, slug: 'infinix-zero-50-2026', price: 3999, old_price: 4499, description: 'Infinix Zero 50 2026 flagship avec écran AMOLED 144Hz, processeur MediaTek Dimensity 8300 et appareil photo 108MP OIS.', image: GSM + 'infinix-hot-50-4g.jpg' },

  // ---- Ordinateurs (PC portables & de bureau) ----  { name: 'Apple MacBook Air M4 2026', brand: 'Apple', category_id: 3, state: 'neuf', warranty: '12 mois', stock: 4, slug: 'apple-macbook-air-m4-2026', price: 14999, old_price: 16499, image: 'https://commons.wikimedia.org/wiki/Special:FilePath/MacBook_Air_(13-inch,_M4,_Silver).jpg', description: 'Apple MacBook Air M4 2026 avec puce Apple M4, écran Liquid Retina 13.6 pouces, 16 Go RAM unifiée et SSD 256 Go.' },
  { name: 'HP Pavilion 15 2026', brand: 'HP', category_id: 3, state: 'neuf', warranty: '12 mois', stock: 8, slug: 'hp-pavilion-15-2026', price: 6499, old_price: 7299, image: 'https://commons.wikimedia.org/wiki/Special:FilePath/HP_Pavilion_15_cs3095nr.jpg', description: 'HP Pavilion 15 2026 avec processeur Intel Core i5, écran 15.6 pouces Full HD, 16 Go RAM et SSD 512 Go.' },
  { name: 'Dell Inspiron 16 2026', brand: 'Dell', category_id: 3, state: 'neuf', warranty: '12 mois', stock: 6, slug: 'dell-inspiron-16-2026', price: 8999, old_price: 9999, image: 'https://commons.wikimedia.org/wiki/Special:FilePath/Dell_Inspiron_15_7000_(7559)_(1).jpg', description: 'Dell Inspiron 16 2026 avec processeur Intel Core i7, écran 16 pouces 2K, 16 Go RAM et SSD 1 To.' },
  { name: 'Lenovo IdeaPad 5 2026', brand: 'Lenovo', category_id: 3, state: 'neuf', warranty: '12 mois', stock: 7, slug: 'lenovo-ideapad-5-2026', price: 7499, old_price: 8499, image: 'https://commons.wikimedia.org/wiki/Special:FilePath/Lenovo_IdeaPad_320.jpg', description: 'Lenovo IdeaPad 5 2026 avec processeur AMD Ryzen 7, écran 15.6 pouces Full HD IPS, 16 Go RAM et SSD 512 Go.' },
  { name: 'ASUS Vivobook 16 2026', brand: 'ASUS', category_id: 3, state: 'neuf', warranty: '12 mois', stock: 5, slug: 'asus-vivobook-16-2026', price: 6999, old_price: 7799, image: 'https://commons.wikimedia.org/wiki/Special:FilePath/Asus_Vivobook_15.jpg', description: 'ASUS Vivobook 16 2026 avec processeur Intel Core i5, écran 16 pouces OLED, 16 Go RAM et SSD 512 Go.' },
  { name: 'Acer Aspire 5 2026', brand: 'Acer', category_id: 3, state: 'neuf', warranty: '12 mois', stock: 10, slug: 'acer-aspire-5-2026', price: 5999, old_price: 6699, image: 'https://commons.wikimedia.org/wiki/Special:FilePath/Acer_Aspire_3_Notebook.jpg', description: 'Acer Aspire 5 2026 avec processeur Intel Core i5, écran 15.6 pouces Full HD, 8 Go RAM et SSD 256 Go.' },
  { name: 'HP Victus 16 2026', brand: 'HP', category_id: 3, state: 'neuf', warranty: '12 mois', stock: 3, slug: 'hp-victus-16-2026', price: 12499, old_price: 13999, image: 'https://commons.wikimedia.org/wiki/Special:FilePath/HP_Victus_laptop.jpg', description: 'HP Victus 16 2026 PC gaming avec processeur Intel Core i7, GPU NVIDIA GeForce RTX 4060, 16 Go RAM et SSD 1 To.' },
  { name: 'Lenovo Legion 5 2026', brand: 'Lenovo', category_id: 3, state: 'neuf', warranty: '12 mois', stock: 3, slug: 'lenovo-legion-5-2026', price: 14999, old_price: 16999, image: 'https://commons.wikimedia.org/wiki/Special:FilePath/Lenovo_Legion_Y520_(1).jpg', description: 'Lenovo Legion 5 2026 PC gaming avec processeur AMD Ryzen 7, GPU NVIDIA RTX 4070, écran 16 pouces 165Hz, 32 Go RAM et SSD 1 To.' },

  // ---- Tablettes supplémentaires ----  { name: 'Apple iPad 11 (A16) 2025', brand: 'Apple', category_id: 2, state: 'neuf', warranty: '12 mois', stock: 10, slug: 'apple-ipad-11-a16-2025', price: 4199, old_price: 4699, description: 'Apple iPad 11e génération avec puce A16 Bionic, écran Liquid Retina 11 pouces, 128 Go stockage.', image: GSM + 'apple-ipad-11-inch-2025.jpg' },
  { name: 'Apple iPad Air 11 (M3) 2025', brand: 'Apple', category_id: 2, state: 'neuf', warranty: '12 mois', stock: 6, slug: 'apple-ipad-air-11-m3-2025', price: 6999, old_price: 7699, description: 'Apple iPad Air 11 pouces avec puce M3, écran Liquid Retina, 128 Go stockage.', image: GSM + 'apple-ipad-air-11-2025.jpg' },
  { name: 'Apple iPad Air 13 (M4) 2026', brand: 'Apple', category_id: 2, state: 'neuf', warranty: '12 mois', stock: 4, slug: 'apple-ipad-air-13-m4-2026', price: 8999, old_price: 9899, description: 'Apple iPad Air 13 pouces avec puce M4, écran Liquid Retina, 12 Go RAM, 128 Go stockage.', image: GSM + 'apple-ipad-air-13-2025.jpg' },
  { name: 'Samsung Galaxy Tab S10+ 2026', brand: 'Samsung', category_id: 2, state: 'neuf', warranty: '12 mois', stock: 4, slug: 'samsung-galaxy-tab-s10-plus-2026', price: 8499, old_price: 9499, description: 'Samsung Galaxy Tab S10+ 2026 avec écran Dynamic AMOLED 12.4 pouces 120Hz, processeur Dimensity 9300+, batterie 10090mAh.', image: GSM + 'samsung-galaxy-tab-s10-plus.jpg' },
  { name: 'Lenovo Tab P12 2026', brand: 'Lenovo', category_id: 2, state: 'neuf', warranty: '12 mois', stock: 5, slug: 'lenovo-tab-p12-2026', price: 3799, old_price: 4299, description: 'Lenovo Tab P12 2026 avec écran 12.7 pouces 3K, processeur MediaTek Dimensity 7050, 8 Go RAM, 256 Go stockage.', image: GSM + 'lenovo-tab-p12.jpg' },
  { name: 'Huawei MatePad 11.5 S 2026', brand: 'Huawei', category_id: 2, state: 'neuf', warranty: '12 mois', stock: 6, slug: 'huawei-matepad-115-s-2026', price: 3499, old_price: 3999, description: 'Huawei MatePad 11.5 S avec écran PaperMatte 11.5 pouces 144Hz, processeur Kirin 9000WL, batterie 8800mAh.', image: GSM + 'huawei-matepad-115-s.jpg' },

];
const seedSpecs = { Ecran: '6.7 pouces', Processeur: 'Octa-core 2.5GHz', RAM: '8 Go', Stockage: '256 Go', Batterie: '5000mAh', Couleur: 'Noir Cosmic' };

router.post('/seed', authenticate, adminOnly, async (req, res) => {
  try {
    let created = 0;
    for (const p of seedProducts) {
      const { name, brand, category_id, state, warranty, stock, slug, price, old_price, description, image } = p;
      const [existing] = await pool.query('SELECT id, image, price FROM products WHERE slug = ?', [slug]);
      if (existing.length > 0) {
        const updates = [];
        const params = [];
        if (!existing[0].image && image) { updates.push('image = ?'); params.push(image); console.log('  Image added:', name); }
        if (Number(existing[0].price) === 1) {
          updates.push('price = ?'); params.push(price);
          updates.push('old_price = ?'); params.push(old_price || null);
          console.log('  Price updated:', name);
        }
        if (updates.length > 0) {
          params.push(existing[0].id);
          await pool.query(`UPDATE products SET ${updates.join(', ')} WHERE id = ?`, params);
        }
        continue;
      }
      await pool.query(
        `INSERT INTO products (name, slug, description, price, old_price, category_id, seller_id, brand, state, warranty, stock, featured, specs, status, ville, approved, product_type, active, image)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, 1, ?, 'disponible', 'Casablanca', 1, 'store', 1, ?)`,
        [name, slug, description, price, old_price || null, category_id, brand, state, warranty, stock, JSON.stringify(seedSpecs), image || null]
      );
      created++;
    }
    res.json({ message: `${created} produits Boutique Officielle créés.`, count: created });
  } catch (err) {
    res.status(500).json({ message: 'Erreur seed.', error: err.sqlMessage || err.message });
  }
});

// ---- Test d'envoi d'email (admin) — vérifie la configuration Resend ----
router.post('/email/test', authenticate, adminOnly, async (req, res) => {
  const to = String(req.body?.to || '').trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
    return res.status(400).json({ message: 'Adresse email invalide.' });
  }
  if (!process.env.RESEND_API_KEY) {
    return res.status(400).json({ message: 'RESEND_API_KEY non configurée sur Render.' });
  }
  try {
    const { notification } = require('../emails');
    await send({
      to,
      subject: 'Test email — Occasion & Garantie',
      source: 'admin-test',
      html: notification({
        title: 'Email de test',
        intro: 'Si vous recevez cet email, la configuration email de Occasion & Garantie fonctionne correctement.',
        rows: [
          { label: 'Service', value: 'Resend' },
          { label: 'Date', value: new Date().toLocaleString('fr-FR') },
        ],
        badge: 'Test',
        cta: { href: 'https://www.occasionetgarantie.store', label: 'Visiter la marketplace' },
      }),
    });
    res.json({ message: `Email de test envoyé à ${to}.` });
  } catch (e) {
    res.status(500).json({ message: 'Envoi impossible: ' + e.message });
  }
});

module.exports = router;
