// api/rfq-submit.js
// POST /api/rfq-submit  → emails the full nursery bid to bmgordon10@gmail.com
import { sendEmail, emailLayout, emailReady, clean, escHtml, rateLimited, ip } from './_lib.js';

const NOTIFY_EMAIL = 'bmgordon10@gmail.com';
const fmt = (n) => '$' + Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  // rate-limit: 10 submissions per IP per hour
  if (await rateLimited(`cg:rl:rfq:${ip(req)}`, 10, 3600))
    return res.status(429).json({ ok: false, error: 'Too many submissions.' });

  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = {}; } }

  const nurseryName  = clean(body?.nurseryName  || '', 200);
  const contactName  = clean(body?.contactName  || '', 200);
  const contactEmail = clean(body?.contactEmail || '', 200);
  const contactPhone = clean(body?.contactPhone || '', 100);
  const nurseryNotes  = clean(body?.nurseryNotes  || '', 1000);
  const nurseryPhotos = clean(body?.nurseryPhotos || '', 2000);
  const rfq          = clean(body?.rfq          || 'RFQ-COL-001', 50);
  const project      = clean(body?.project      || 'Coolidge',    100);
  const plants       = Array.isArray(body?.plants) ? body.plants : [];
  const hardscape    = body?.hardscape && typeof body.hardscape === 'object' ? body.hardscape : {};
  const totalQuoted  = Number(body?.totalQuoted || 0);

  // photos: [{key:'S-<idx>'|'L-<lineKey>'|'H-<rowId>', label, name, data: base64 JPEG}] → email attachments
  const slugify = (t) => String(t || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 50) || 'photo';
  const photos = (Array.isArray(body?.photos) ? body.photos : [])
    .filter((ph) => ph && typeof ph.data === 'string' && /^[A-Za-z0-9+/=]+$/.test(ph.data) && ph.data.length <= 600000 && ph.data.startsWith('/9j/'))
    .slice(0, 20)
    .map((ph) => ({ key: clean(ph.key || '', 40), label: clean(ph.label || 'Photo', 160), caption: clean(ph.caption || '', 80), data: ph.data }));
  // order: plants in page order (species photos, then each size), then hardscape items
  const rank = (k) => k.startsWith('S-') ? parseInt(k.slice(2), 10) * 10 : k.startsWith('L-') ? parseInt(k.slice(2), 10) * 10 + 1 + (k.charCodeAt(k.length - 1) - 97) : 100000;
  photos.sort((a, b) => rank(a.key) - rank(b.key));
  const photoCount = {};   // label -> n
  const attachments = photos.map((ph, i) => {
    photoCount[ph.label] = (photoCount[ph.label] || 0) + 1;
    ph.cid = `ph${i + 1}`;
    ph.file = `${String(i + 1).padStart(2, '0')}-${slugify(ph.label)}${ph.caption ? '--' + slugify(ph.caption) : ''}.jpg`;
    return { filename: ph.file, content: ph.data, content_id: ph.cid };
  });
  const photosFor = (prefix) => Object.entries(photoCount).filter(([l]) => l === prefix || l.startsWith(prefix + ' · ')).reduce((a, [, n]) => a + n, 0);
  // inline gallery: each photo shown with its size and the nursery's label
  const gallery = (list) => list.length ? `<tr><td colspan="4" style="padding:6px 12px 10px">${list.map((ph) => `
      <table role="presentation" cellspacing="0" cellpadding="0" style="display:inline-table;width:150px;margin:0 8px 8px 0;vertical-align:top"><tr><td>
        <img src="cid:${ph.cid}" width="150" style="display:block;width:150px;height:auto;border-radius:6px;border:1px solid #2a2930" alt="${escHtml(ph.caption || ph.label)}">
        <div style="font-size:11px;color:#E8EAE6;margin-top:4px;line-height:1.35">${escHtml(ph.caption || 'No label')}</div>
        <div style="font-size:10px;color:#737F73">${escHtml(ph.label.includes(' · ') ? ph.label.split(' · ').slice(1).join(' · ') : 'Plant photo')} · ${escHtml(ph.file)}</div>
      </td></tr></table>`).join('')}</td></tr>` : '';

  if (!nurseryName || !contactName)
    return res.status(400).json({ ok: false, error: 'Nursery name and contact name are required.' });

  const ts = new Date().toLocaleString('en-US', {
    timeZone: 'America/Los_Angeles', dateStyle: 'full', timeStyle: 'short'
  });

  // ── build email ──
  const availLabel = { yes: '✅ Yes', part: '⚠️ Partial', no: '❌ Not available', unknown: '—' };

  const plantRows = plants.map((p) => {
    const lineItems = (p.lines || []).map((l) => {
      const hasPrice = l.unitPrice > 0;
      return `<tr>
        <td style="padding:6px 12px;font-size:12px;color:#9BA5A3">${escHtml(l.size)}</td>
        <td style="padding:6px 12px;font-size:12px;color:#E8EAE6;text-align:right">${hasPrice ? escHtml(fmt(l.unitPrice)) + ' / unit' : '—'}</td>
        <td style="padding:6px 12px;font-size:12px;color:#9BA5A3;text-align:right">× ${l.qtyRequested} needed</td>
        <td style="padding:6px 12px;font-size:12px;color:${hasPrice ? '#D5DC99' : '#555'};font-weight:600;text-align:right">${hasPrice ? escHtml(fmt(l.unitPrice * l.qtyRequested)) : '—'}</td>
      </tr>`;
    }).join('');
    const bulkNote = p.bulkNote ? `<tr><td colspan="4" style="padding:4px 12px 8px;font-size:11px;color:#737F73;font-style:italic">${escHtml(p.bulkNote)}</td></tr>` : '';
    const nPh = photosFor(p.name);
    const mine = photos.filter((ph) => ph.label === p.name || ph.label.startsWith(p.name + ' · '));
    const phNote = nPh ? `<tr><td colspan="4" style="padding:4px 12px 2px;font-size:11px;color:#D5DC99">📷 ${nPh} photo${nPh > 1 ? 's' : ''}</td></tr>${gallery(mine)}` : '';
    return `
      <div style="margin-bottom:16px;background:#1e1d24;border:1px solid #2a2930;border-radius:8px;overflow:hidden">
        <div style="padding:10px 12px;border-bottom:1px solid #2a2930;display:flex;align-items:baseline;gap:8px">
          <span style="font-size:13px;font-weight:600;color:#E8EAE6">${escHtml(p.name)}</span>
          <span style="font-size:11px;font-style:italic;color:#737F73">${escHtml(p.botanical)}</span>
          <span style="margin-left:auto;font-size:11px;color:#9BA5A3">${availLabel[p.availability] || '—'}</span>
        </div>
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0">${lineItems}${bulkNote}${phNote}</table>
      </div>`;
  }).join('');

  // hardscape section
  const hardscapeLabels = { boulders: 'Boulders & accent rock', gravel: 'Gravel, DG & crushed rock', soil: 'Soil, amendments & mulch' };
  let hardscapeHtml = '';
  for (const [type, items] of Object.entries(hardscape)) {
    if (!Array.isArray(items) || !items.length) continue;
    const rows = items.map((item) => `
      <tr>
        <td style="padding:6px 12px;font-size:12px;color:#E8EAE6">${escHtml(item.description)}</td>
        <td style="padding:6px 12px;font-size:12px;color:#9BA5A3">${escHtml(item.sizeOrUnit)}</td>
        <td style="padding:6px 12px;font-size:12px;color:#9BA5A3;text-align:right">${escHtml(item.qty)}</td>
        <td style="padding:6px 12px;font-size:12px;color:#D5DC99;font-weight:600;text-align:right">${item.pricePerUnit > 0 ? escHtml(fmt(item.pricePerUnit)) : '—'}</td>
      </tr>`).join('');
    hardscapeHtml += `
      <div style="margin-bottom:14px">
        <div style="font-size:10px;text-transform:uppercase;letter-spacing:.1em;color:#737F73;margin-bottom:6px">${escHtml(hardscapeLabels[type] || type)}</div>
        <div style="background:#1e1d24;border:1px solid #2a2930;border-radius:8px;overflow:hidden">
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0">
            <tr style="border-bottom:1px solid #2a2930">
              <th style="padding:6px 12px;font-size:10px;text-transform:uppercase;letter-spacing:.08em;color:#55585A;text-align:left;font-weight:600">Item</th>
              <th style="padding:6px 12px;font-size:10px;text-transform:uppercase;letter-spacing:.08em;color:#55585A;text-align:left;font-weight:600">Unit</th>
              <th style="padding:6px 12px;font-size:10px;text-transform:uppercase;letter-spacing:.08em;color:#55585A;text-align:right;font-weight:600">Qty</th>
              <th style="padding:6px 12px;font-size:10px;text-transform:uppercase;letter-spacing:.08em;color:#55585A;text-align:right;font-weight:600">Price</th>
            </tr>
            ${rows}
          </table>
        </div>
      </div>`;
  }

  const bodyHtml = `
    <p style="margin:0 0 6px;font-size:15px;font-weight:600;color:#E8EAE6">${escHtml(nurseryName)}</p>
    <p style="margin:0 0 4px;font-size:13px;color:#9BA5A3">Contact: <strong style="color:#E8EAE6">${escHtml(contactName)}</strong></p>
    ${contactEmail ? `<p style="margin:0 0 4px;font-size:13px;color:#9BA5A3">Email: <a href="mailto:${escHtml(contactEmail)}" style="color:#D5DC99">${escHtml(contactEmail)}</a></p>` : ''}
    ${contactPhone ? `<p style="margin:0 0 4px;font-size:13px;color:#9BA5A3">Phone: <a href="tel:${escHtml(contactPhone)}" style="color:#D5DC99">${escHtml(contactPhone)}</a></p>` : ''}
    <p style="margin:0 0 20px;font-size:12px;color:#55585A">Submitted ${escHtml(ts)} PT</p>

    <div style="font-size:10px;text-transform:uppercase;letter-spacing:.1em;color:#737F73;margin-bottom:10px">Plants</div>
    ${plantRows}

    ${hardscapeHtml ? `<div style="font-size:10px;text-transform:uppercase;letter-spacing:.1em;color:#737F73;margin:18px 0 10px">Hardscape &amp; materials</div>${hardscapeHtml}` : ''}
    ${photos.some((ph) => ph.key.startsWith('H-')) ? `<div style="font-size:10px;text-transform:uppercase;letter-spacing:.1em;color:#737F73;margin:14px 0 6px">Hardscape photos</div><table role="presentation" width="100%" cellspacing="0" cellpadding="0">${gallery(photos.filter((ph) => ph.key.startsWith('H-')).map((ph) => ({ ...ph, label: 'x · ' + ph.label })))}</table>` : ''}

    <div style="margin-top:18px;padding:12px 16px;background:#1e1d24;border:1px solid #2a2930;border-radius:8px;display:flex;align-items:center;justify-content:space-between">
      <span style="font-size:12px;color:#9BA5A3">Plant total (est.)</span>
      <span style="font-size:18px;font-weight:700;color:#D5DC99">${escHtml(fmt(totalQuoted))}</span>
    </div>

    ${attachments.length ? `<p style="margin:16px 0 0;font-size:13px;color:#D5DC99">📷 ${attachments.length} photo${attachments.length > 1 ? 's' : ''} shown above and attached, numbered in plant order: ${escHtml(Object.entries(photoCount).map(([l, n]) => l + (n > 1 ? ' ×' + n : '')).join(', '))}</p>` : ''}
    ${nurseryNotes ? `<div style="margin-top:16px"><div style="font-size:10px;text-transform:uppercase;letter-spacing:.1em;color:#737F73;margin-bottom:6px">Their notes</div><p style="margin:0;font-size:13px;color:#E8EAE6;line-height:1.65;background:#1e1d24;border:1px solid #2a2930;border-radius:8px;padding:12px 14px">${escHtml(nurseryNotes)}</p></div>` : ''}
    ${nurseryPhotos ? `<div style="margin-top:12px"><div style="font-size:10px;text-transform:uppercase;letter-spacing:.1em;color:#737F73;margin-bottom:6px">Photos / product links</div><p style="margin:0;font-size:13px;color:#D5DC99;line-height:1.65;background:#1e1d24;border:1px solid #2a2930;border-radius:8px;padding:12px 14px;word-break:break-all">${escHtml(nurseryPhotos)}</p></div>` : ''}
  `;

  let emailResult = { skipped: true };
  if (emailReady()) {
    try {
      emailResult = await sendEmail({
        to: NOTIFY_EMAIL,
        replyTo: contactEmail || undefined,
        attachments,
        subject: `🌿 New bid — ${escHtmlPlain(nurseryName)} · ${rfq} · ${project}`,
        html: emailLayout(
          `${rfq} · ${project} · Wholesale Bid`,
          bodyHtml,
          { label: 'Open RFQ portal', url: `https://buildcommonground.io/${slugify(project).replace(/-/g, '')}-rfq` },
          `<p style="margin:0;font-size:12px">Submitted via CommonGround nursery portal · ${rfq}</p>`
        ),
        text: [
          `New wholesale bid received — ${nurseryName}`,
          `Contact: ${contactName}${contactEmail ? ' · ' + contactEmail : ''}${contactPhone ? ' · ' + contactPhone : ''}`,
          `Submitted: ${ts} PT`,
          '',
          plants.map((p) => [
            `${p.name} (${p.botanical}) — ${availLabel[p.availability] || '?'}`,
            ...p.lines.map((l) => `  ${l.size}: $${l.unitPrice}/unit × ${l.qtyRequested} = ${fmt(l.unitPrice * l.qtyRequested)}`),
            p.bulkNote ? `  Notes: ${p.bulkNote}` : ''
          ].filter(Boolean).join('\n')).join('\n\n'),
          totalQuoted > 0 ? `\nPlant total (est.): ${fmt(totalQuoted)}` : '',
          nurseryNotes ? `\nTheir notes:\n${nurseryNotes}` : '',
          attachments.length ? `\nPhotos attached (${attachments.length}):\n` + photos.map((ph) => `  ${ph.file}  —  ${ph.label}${ph.caption ? ': ' + ph.caption : ''}`).join('\n') : '',
        ].filter(Boolean).join('\n'),
      });
    } catch (err) {
      console.error('[rfq-submit] email error:', err);
      emailResult = { error: String(err) };
    }
  } else {
    console.warn('[rfq-submit] emailReady() false — RESEND_API_KEY or CG_NOTIFY_FROM not set');
  }

  return res.status(200).json({ ok: true, nurseryName, contactName, emailResult });
}

function escHtmlPlain(s) {
  return String(s || '').replace(/[<>"&]/g, '');
}
