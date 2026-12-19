const { layout, escapeHtml, pill, PRIMARY, INK, MUTED } = require('./layout');

function verificationTemplate({ code, userName }) {
  const body = `
  <p style="margin:0 0 18px;font-size:15px;line-height:1.7;color:${INK};text-align:center">
    Bonjour ${escapeHtml(userName || '')}, voici votre code de vérification.
  </p>
  <div style="margin:0 auto 18px;max-width:320px;text-align:center;padding:24px 12px;background:rgba(147,197,114,0.10);border:1px solid ${PRIMARY};border-radius:16px;user-select:all;-webkit-user-select:all">
    <span style="font-size:40px;line-height:1;font-weight:800;letter-spacing:10px;color:#5C8A43;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;user-select:all;-webkit-user-select:all">${escapeHtml(code)}</span>
  </div>
  <p style="margin:0 0 10px;font-size:13px;line-height:1.7;color:${MUTED};text-align:center">
    Ce code expire dans <strong>10 minutes</strong>. Appuyez longuement dessus pour le copier.
  </p>
  <p style="margin:0;font-size:13px;line-height:1.7;color:${MUTED};text-align:center">
    Si vous n'avez pas demandé cette vérification, ignorez cet email — votre compte restera inchangé.
  </p>`;
  return layout({
    title: 'Vérifiez votre compte',
    preheader: 'Votre code de vérification Occasion & Garantie',
    body,
    cta: null,
  });
}

module.exports = verificationTemplate;
