const { layout, escapeHtml, pill, PRIMARY, PRIMARY_DARK, INK, MUTED, SOFT } = require('./layout');

function creditConfirmedTemplate({ userName, credits, amountDH, newBalance }) {
  const body = `
  <p style="margin:0 0 20px;font-size:15px;line-height:1.7;color:${INK};text-align:center">
    Bonjour ${escapeHtml(userName || '')}, votre achat de crédits a été <strong>approuvé</strong>. Les crédits sont maintenant disponibles sur votre compte.
  </p>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${SOFT};border-radius:16px;padding:8px 16px;margin-bottom:8px">
    <tr><td style="padding:12px 0;font-size:13px;color:${MUTED}">Crédits achetés</td><td align="right" style="font-size:15px;font-weight:700;color:${INK}">${escapeHtml(credits)} crédits</td></tr>
    <tr><td style="padding:12px 0;font-size:13px;color:${MUTED};border-top:1px solid #e2e8f0">Montant payé</td><td align="right" style="font-size:15px;font-weight:700;color:${INK};border-top:1px solid #e2e8f0">${escapeHtml(amountDH)} DH</td></tr>
    <tr><td style="padding:12px 0;font-size:13px;color:${MUTED};border-top:1px solid #e2e8f0">Nouveau solde</td><td align="right" style="font-size:17px;font-weight:800;color:${PRIMARY_DARK};border-top:1px solid #e2e8f0">${escapeHtml(newBalance)} crédits</td></tr>
  </table>
  <p style="margin:12px 0 0;font-size:12px;line-height:1.6;color:${MUTED};text-align:center">
    ${pill('Paiement confirmé')}
  </p>`;
  return layout({
    title: 'Achat de crédits confirmé',
    preheader: 'Vos crédits sont disponibles',
    body,
    cta: { href: 'https://www.occasionetgarantie.store/seller', label: 'Voir mon solde' },
  });
}

module.exports = creditConfirmedTemplate;
