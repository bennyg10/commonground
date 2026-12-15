/* A GC / sub version of the master sheet, shown on the quote page without touching live data.
   1. Inside the editor: live preview of what he will see (content handed over by the page around it).
   2. ?v=<id> on a demo: the whole round trip, kept in this browser only. */
(function () {
  var S = window.CG_VSLUG, q = new URLSearchParams(location.search), id = q.get('v'), inside = false;
  try { inside = window.parent !== window && !!window.parent.CG_VP; } catch (e) {}
  var read = function (k) { try { return JSON.parse(localStorage.getItem(k) || 'null'); } catch (e) { return null; } };
  var ver = !inside && (read('cg_vdemo_' + S) || []).find(function (v) { return v.id === id; });
  window.CG_RFQ = inside ? window.parent.CG_VP : ver ? Object.assign({}, ver.cfg, { open: ver.open !== false }) : { missing: true };
  var real = window.fetch;
  window.fetch = function (url, o) {
    var b = {}; try { b = JSON.parse((o && o.body) || '{}'); } catch (e) {}
    if (b.action !== 'submit') return real.apply(this, arguments);
    var reply = function (j) { return Promise.resolve(new Response(JSON.stringify(j), { status: 200, headers: { 'Content-Type': 'application/json' } })); };
    if (!ver) return reply({ ok: false, error: 'This is a preview. Create the link to send it.' });
    var base = {}, prices = {}, seen = {}, lines = [], total = 0;
    ver.cfg.lines.forEach(function (l) { base[l.id] = l; });
    (b.lines || []).forEach(function (x) {
      var m = base[x.id], l = { id: x.id, div: x.div, desc: x.desc || (m && m.desc) || 'Added item', qty: +x.qty || 0, unit: x.unit };
      if (m) { seen[x.id] = 1; if (m.pre) l.pre = m.pre; if (l.desc !== m.desc || l.qty !== m.qty || l.unit !== m.unit) l.orig = { desc: m.desc, qty: m.qty, unit: m.unit }; } else l.custom = true;
      lines.push(l); if (+x.price) { prices[l.id] = +x.price; total += x.price * l.qty; }
    });
    ver.cfg.lines.forEach(function (l) { if ((b.divs || []).indexOf(l.div) >= 0 && !seen[l.id]) lines.push(Object.assign({}, l, { removed: true })); });
    var all = read('cg_vdemo_' + S) || [];
    all.forEach(function (v) { if (v.id === id) v.bids = [{ id: 'd' + Date.now().toString(36), submittedAt: new Date().toISOString(), company: b.company, contact: b.contact, email: b.email, phone: b.phone, notes: b.notes, divs: (b.divs || []).concat((b.customDivs || []).map(function (d) { return d.id; })), customDivs: b.customDivs || [], lines: lines, prices: prices, details: b.details || {}, specs: b.specs || {}, timing: b.timing || {}, total: total }].concat(v.bids || []); });
    localStorage.setItem('cg_vdemo_' + S, JSON.stringify(all));
    return reply({ ok: true, ref: 'DEMO', total: total });
  };
})();
