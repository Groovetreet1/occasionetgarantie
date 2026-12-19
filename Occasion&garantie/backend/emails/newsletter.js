const { layout, escapeHtml, PRIMARY, PRIMARY_DARK, INK, MUTED } = require('./layout');

function newsletterTemplate({ title, content, unsubscribeLink }) {
  const body = `
  <h2 style="margin:0 0 16px;font-size:22px;line-height:1.3;font-weight:800;color:${INK}">${escapeHtml(title || '')}</h2>
  <div style="font-size:15px;line-height:1.8;color:${INK};word-break:break-word">${content || ''}</div>
  <p style="margin:24px 0 0;font-size:12px;line-height:1.6;color:${MUTED}">
    Vous recevez cet email car vous êtes inscrit à la newsletter Occasion &amp; Garantie.
  </p>`;
  return layout({
    title: title || 'Newsletter',
    preheader: 'Actualités Occasion & Garantie',
    body,
    cta: { href: 'https://www.occasionetgarantie.store', label: 'Explorer la marketplace' },
    unsubscribeLink: unsubscribeLink || '',
  });
}

module.exports = newsletterTemplate;
