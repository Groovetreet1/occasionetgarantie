const { layout, escapeHtml, pill, PRIMARY, PRIMARY_DARK, INK, MUTED } = require('./layout');

function resetTemplate({ code, userName, resetLink }) {
  const fallbackUrl = resetLink || '#';
  const body = `
  <p style="margin:0 0 18px;font-size:15px;line-height:1.7;color:${INK};text-align:center">
    Bonjour ${escapeHtml(userName || '')}, nous avons reçu une demande de réinitialisation pour votre mot de passe.
  </p>
  <div style="margin:0 auto 16px;max-width:320px;text-align:center;padding:24px 12px;background:rgba(147,197,114,0.10);border:1px solid ${PRIMARY};border-radius:16px;user-select:all;-webkit-user-select:all">
    <span style="font-size:38px;line-height:1;font-weight:800;letter-spacing:8px;color:${PRIMARY_DARK};font-family:ui-monospace,SFMono-Regular,Menlo,monospace;user-select:all;-webkit-user-select:all">${escapeHtml(code)}</span>
  </div>
  <p style="margin:0 0 8px;font-size:13px;line-height:1.7;color:${MUTED};text-align:center">
    Appuyez longuement sur le code pour le copier — ou utilisez le bouton ci-dessous.
  </p>
  <p style="margin:0;font-size:13px;line-height:1.7;color:${MUTED};text-align:center">
    Ce code expire dans <strong>15 minutes</strong>. Si vous n'êtes pas à l'origine de cette demande, ignorez cet email : votre mot de passe restera inchangé.
  </p>
  <p style="margin:16px 0 0;font-size:11px;line-height:1.6;color:${MUTED};text-align:center;word-break:break-all">
    Lien direct : <a href="${escapeHtml(fallbackUrl)}" style="color:${PRIMARY_DARK};word-break:break-all">${escapeHtml(fallbackUrl)}</a>
  </p>`;
  return layout({
    title: 'Réinitialiser votre mot de passe',
    preheader: 'Votre code de réinitialisation Occasion & Garantie',
    body,
    cta: { href: fallbackUrl, label: 'Réinitialiser mon mot de passe' },
  });
}

module.exports = resetTemplate;
