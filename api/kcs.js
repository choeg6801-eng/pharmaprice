// Optional live lookup of Korea Customs Service trade statistics by HSK code and partner country
// (data.go.kr dataset 15100475, "관세청_품목별 국가별 수출입실적(GW)").
// Uses the same DATA_GO_KR_KEY as api/dmf. The key owner must also request access to dataset 15100475.
// Query: hs = 2–10 digit HSK code, from/to = YYYYMM (at most 12 months apart, the API limit).
const ENDPOINT = 'https://apis.data.go.kr/1220000/nitemtrade/getNitemtradeList';
export const config = { maxDuration: 30 };

function sameSite(req) {
  const host = req.headers && (req.headers['x-forwarded-host'] || req.headers.host);
  const src = req.headers && (req.headers.origin || req.headers.referer);
  if (!host || !src) return false;
  try { return new URL(src).host === host; } catch (e) { return false; }
}
const months = (a, b) => (+b.slice(0, 4) - +a.slice(0, 4)) * 12 + (+b.slice(4) - +a.slice(4));
const ent = t => t.replace(/^<!\[CDATA\[([\s\S]*)\]\]>$/, '$1').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, '&');
const tag = (xml, name) => { const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(xml); return m ? ent(m[1].trim()) : ''; };
const num = s => { const x = parseFloat(String(s || '').replace(/,/g, '')); return isFinite(x) ? x : 0; };

export default async function handler(req, res) {
  const raw = process.env.DATA_GO_KR_KEY;
  if (!raw) return res.status(404).json({ error: 'no_key' });
  if (!sameSite(req)) return res.status(403).json({ error: 'forbidden' });
  const { hs = '', from = '', to = '', cnty = '' } = req.query || {};
  const ok = /^\d{2,10}$/.test(hs) && /^\d{6}$/.test(from) && /^\d{6}$/.test(to) &&
    +from.slice(4) >= 1 && +from.slice(4) <= 12 && +to.slice(4) >= 1 && +to.slice(4) <= 12 &&
    months(from, to) >= 0 && months(from, to) <= 11 && (cnty === '' || /^[A-Z]{2}$/.test(cnty));
  if (!ok) return res.status(400).json({ error: 'bad_params' });
  let key = raw;
  try { key = decodeURIComponent(raw); } catch (e) { /* already decoded */ }
  const qs = new URLSearchParams({ serviceKey: key, strtYymm: from, endYymm: to, hsSgn: hs });
  if (cnty) qs.set('cntyCd', cnty);
  let xml;
  try {
    let r = null;
    for (let i = 0; i < 2; i++) {
      try { r = await fetch(`${ENDPOINT}?${qs}`, { signal: AbortSignal.timeout(12000) }); } catch (e) { r = null; if (i === 1) throw e; }
      if (r && r.status < 500 && r.status !== 429) break;
      if (i < 1) await new Promise(ok2 => setTimeout(ok2, 1500));
    }
    if (!r || !r.ok) return res.status(502).json({ error: 'upstream', status: r ? r.status : 0 });
    xml = await r.text();
  } catch (e) {
    return res.status(502).json({ error: 'fetch_failed' });
  }
  // data.go.kr gateway errors come back as XML with returnAuthMsg / resultCode.
  const auth = tag(xml, 'returnAuthMsg') || tag(xml, 'errMsg');
  const reason = tag(xml, 'returnReasonCode');
  const code = tag(xml, 'resultCode');
  if (auth) {
    // 20 access denied, 30 key not registered, 31 key expired, 32 unregistered IP → key/approval problem; 22 → daily quota
    const st = reason === '22' ? 'quota' : /^(20|30|31|32)$/.test(reason) ? 'auth' : 'gateway';
    return res.status(502).json({ error: 'upstream', status: st, msg: auth.slice(0, 120) });
  }
  if (code === '03') return res.status(200).json({ ok: true, fetchedAt: new Date().toISOString(), count: 0, items: [] }); // no data
  if (code && code !== '00') return res.status(502).json({ error: 'upstream', status: code, msg: tag(xml, 'resultMsg').slice(0, 120) });
  const items = [];
  const re = /<item>([\s\S]*?)<\/item>/g; let m;
  while ((m = re.exec(xml))) {
    const x = m[1];
    const year = tag(x, 'year'), hsCd = tag(x, 'hsCd'), cc = tag(x, 'statCd');
    const p = /^(\d{4})\.(\d{2})$/.exec(year);
    if (!p || !/^\d{2,10}$/.test(hsCd) || !/^[A-Z]{2}$/.test(cc)) continue; // skips 총계 rows and blanks
    items.push({
      p: `${p[1]}-${p[2]}`, hs: hsCd, nm: tag(x, 'statKor').slice(0, 80), cc, cn: tag(x, 'statCdCntnKor1'),
      xw: num(tag(x, 'expWgt')), xv: num(tag(x, 'expDlr')), mw: num(tag(x, 'impWgt')), mv: num(tag(x, 'impDlr'))
    });
  }
  res.setHeader('Cache-Control', items.length ? 'public, s-maxage=86400, stale-while-revalidate=604800' : 'public, s-maxage=3600');
  return res.status(200).json({ ok: true, fetchedAt: new Date().toISOString(), count: items.length, items });
}
