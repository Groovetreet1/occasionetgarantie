const { layout, escapeHtml, pill, PRIMARY, INK, MUTED } = require('./layout');

// Generic notification used by chat, store contacts, support tickets, security alerts.
// `rows`: array of { label, value }. `note`: optional free text (escaped).
function notificationTemplate({ title, intro = '', rows = [], note = '', cta = null, badge = '', unsubscribeLink = '' }) {
  let rowsHtml = '';
  if (rows.length) {
    rowsHtml = `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f1f5f9;border-radius:16px;padding:8px 16px;margin:0 0 18px">`;
    for (const r of rows) {
      rowsHtml += `<tr><td style="padding:10px 0;font-size:13px;color:${MUTED};vertical-align:top">${escapeHtml(r.label)}</td>` +
        `<td align="right" style="padding:10px 0;font-size:14px;font-weight:600;color:${INK};word-break:break-word;vertical-align:top">${escapeHtml(r.value)}</td></tr>`;
    }
    rowsHtml += `</table>`;
  }
  const body = `
  ${intro ? `<p style="margin:0 0 18px;font-size:15px;line-height:1.7;color:${INK};text-align:center">${escapeHtml(intro)}</p>` : ''}
  ${badge ? `<p style="margin:0 0 16px;text-align:center">${pill(badge)}</p>` : ''}
  ${rowsHtml}
  ${note ? `<div style="font-size:14px;line-height:1.7;color:${INK};background:rgba(147,197,114,0.08);border-left:3px solid ${PRIMARY};border-radius:10px;padding:14px 16px;margin:0 0 6px">${note}</div>` : ''}`;
  return layout({ title, preheader: title, body, cta, unsubscribeLink });
}

module.exports = notificationTemplate;
