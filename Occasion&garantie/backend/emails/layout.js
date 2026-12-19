// Shared email layout — modern, responsive, accessible and legally compliant.
// All transactional emails use this wrapper so branding and legal mentions stay consistent.

const SITE = 'https://www.occasionetgarantie.store';
const LOGO = SITE + '/logo.png';
const BRAND = 'Occasion & Garantie';
const LEGAL_NAME = 'Occasion & Garantie';
const SUPPORT_EMAIL = 'contact-occasionetgarantie@proton.me';
const CONTACT_EMAIL = 'contact@contact.occasionetgarantie.store';
const PRIMARY = '#93C572';
const PRIMARY_DARK = '#5C8A43';
const INK = '#0f172a';
const MUTED = '#64748b';
const SOFT = '#f1f5f9';

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function footer({ unsubscribeLink = '', extra = '' } = {}) {
  const unsubscribe = unsubscribeLink
    ? `<p style="margin:0 0 8px"><a href="${escapeHtml(unsubscribeLink)}" style="color:${PRIMARY_DARK};text-decoration:underline">Se désinscrire</a></p>`
    : '';
  return `
  <tr><td style="padding:26px 32px 30px;background:${SOFT};border-top:1px solid #e2e8f0">
    <p style="margin:0 0 8px;font-size:12px;line-height:1.6;color:${MUTED}">
      Cet email est envoyé automatiquement par ${LEGAL_NAME}. Merci de ne pas y répondre directement.
    </p>
    <p style="margin:0 0 8px;font-size:12px;line-height:1.6;color:${MUTED}">
      ${LEGAL_NAME} · Marketplace d'électroniques d'occasion au Maroc · ${SITE.replace('https://', 'www.')}
    </p>
    <p style="margin:0 0 8px;font-size:12px;line-height:1.6;color:${MUTED}">
      Assistance : <a href="mailto:${SUPPORT_EMAIL}" style="color:${PRIMARY_DARK};text-decoration:none">${SUPPORT_EMAIL}</a>
      &nbsp;·&nbsp; Contact : <a href="mailto:${CONTACT_EMAIL}" style="color:${PRIMARY_DARK};text-decoration:none">${CONTACT_EMAIL}</a>
    </p>
    ${unsubscribe}
    ${extra}
  </td></tr>`;
}

function layout({ title, preheader = '', body, cta = null, unsubscribeLink = '', extraFooter = '' }) {
  return `<!DOCTYPE html>
<html lang="fr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light">
<title>${escapeHtml(title)}</title>
</head>
<body style="margin:0;padding:0;background:${SOFT};-webkit-text-size-adjust:100%">
<div style="display:none;max-height:0;overflow:hidden;opacity:0">${escapeHtml(preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${SOFT};padding:32px 12px">
<tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:20px;overflow:hidden;box-shadow:0 10px 40px rgba(15,23,42,0.08)">

  <tr><td style="padding:28px 32px 0" align="center">
    <img src="${LOGO}" alt="${escapeHtml(BRAND)}" width="52" height="52" style="display:block;width:52px;height:52px;border-radius:14px;border:0;outline:none;text-decoration:none">
    <p style="margin:12px 0 0;font-size:12px;font-weight:700;letter-spacing:1.4px;text-transform:uppercase;color:${PRIMARY_DARK}">${escapeHtml(BRAND)}</p>
  </td></tr>

  <tr><td style="padding:18px 32px 8px" align="center">
    <h1 style="margin:0;font-size:24px;line-height:1.25;font-weight:800;color:${INK}">${escapeHtml(title)}</h1>
  </td></tr>

  <tr><td style="padding:8px 32px 0">
    ${body}
  </td></tr>

  ${cta ? `<tr><td style="padding:20px 32px 8px" align="center">
    <a href="${escapeHtml(cta.href)}" style="display:inline-block;padding:14px 30px;background:${PRIMARY};color:#0b0c14;text-decoration:none;border-radius:999px;font-size:15px;font-weight:800;box-shadow:0 8px 20px rgba(147,197,114,0.32)">${escapeHtml(cta.label)}</a>
  </td></tr>` : ''}

  <tr><td style="padding:20px 32px 0" align="center">
    <p style="margin:0;font-size:12px;line-height:1.6;color:${MUTED}">
      Une question ? <a href="mailto:${SUPPORT_EMAIL}" style="color:${PRIMARY_DARK};text-decoration:none">Contactez notre équipe</a>
    </p>
  </td></tr>

  ${footer({ unsubscribeLink, extra: extraFooter })}
</table>
</td></tr>
</table>
</body></html>`;
}

function pill(text, color = PRIMARY) {
  return `<span style="display:inline-block;padding:6px 14px;border-radius:999px;background:${color}1f;color:${color};font-size:12px;font-weight:800;letter-spacing:.3px">${escapeHtml(text)}</span>`;
}

module.exports = { layout, escapeHtml, footer, pill, SITE, LOGO, BRAND, SUPPORT_EMAIL, CONTACT_EMAIL, PRIMARY, PRIMARY_DARK, INK, MUTED, SOFT };
