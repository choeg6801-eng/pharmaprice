// Optional live lookup of Korea Customs Service trade statistics by HSK code and partner country
// (data.go.kr dataset 15100475, "Korea Customs Service_Export/Import Performance by Item (GW)").
// Uses the same DATA_GO_KR_KEY as api/dmf. The key owner must also request access to dataset 15100475.
// Query: hs = 2–10 digit HSK code, from/to = YYYYMM (at most 12 months apart, the API limit), cnty = optional ISO-2.
// The dataset documentation lists cntyCd as required. When no country is given we first try without it and, if the
// service refuses or returns nothing, ask country by country for the main pharmaceutical trading partners.
const ENDPOINT = 'https://apis.data.go.kr/1220000/nitemtrade/getNitemtradeList';
const PARTNERS = ['CN', 'US', 'JP', 'IN', 'DE', 'IT', 'FR', 'CH', 'ES', 'IE', 'GB', 'BE', 'NL', 'AT', 'SE', 'DK', 'SI', 'HU',
  'PL', 'IL', 'SG', 'TW', 'HK', 'VN', 'TH', 'ID', 'MY', 'PH', 'AU', 'CA', 'BR', 'MX', 'TR', 'RU', 'PR', 'AE', 'SA', 'EG'];
export const config = { maxDuration: 60 };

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

// One call to the service. Returns { items } or { err: {status, msg} }.
export async function kcsCall(key, hs, from, to, cnty, timeout = 12000, dl = Infinity) {
  const qs = new URLSearchParams({ serviceKey: key, strtYymm: from, endYymm: to, hsSgn: hs });
  if (cnty) qs.set('cntyCd', cnty);
  let r = null;
  for (let i = 0; i < 2; i++) {
    try { r = await fetch(`${ENDPOINT}?${qs}`, { signal: AbortSignal.timeout(timeout) }); } catch (e) { r = null; }
    if (r && r.status < 500 && r.status !== 429) break;
    // retry once, but only if the retry can finish before the request's deadline
    if (i < 1 && Date.now() + 1500 + timeout < dl) await new Promise(ok => setTimeout(ok, 1500)); else break;
  }
  if (!r || !r.ok) return { err: { status: r ? 'http_' + r.status : 'fetch_failed' } };
  const xml = await r.text();
  // data.go.kr gateway errors come back as XML with returnAuthMsg / resultCode.
  const auth = tag(xml, 'returnAuthMsg') || tag(xml, 'errMsg');
  const reason = tag(xml, 'returnReasonCode');
  const code = tag(xml, 'resultCode');
  if (auth) {
    // 20 access denied, 30 key not registered, 31 key expired, 32 unregistered IP → key/approval problem; 22 → daily quota
    const st = reason === '22' ? 'quota' : /^(20|30|31|32)$/.test(reason) ? 'auth' : 'gateway';
    return { err: { status: st, msg: auth.slice(0, 120), reason } };
  }
  if (code === '03') return { items: [] }; // no data
  if (code && code !== '00') return { err: { status: 'code_' + code, msg: tag(xml, 'resultMsg').slice(0, 120) } };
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
  return { items };
}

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

  // One deadline for the whole request so it always answers before Vercel's 60 s limit.
  const deadline = Date.now() + 50000;
  const left = () => deadline - Date.now();
  let out = await kcsCall(key, hs, from, to, cnty, 12000, deadline);
  let mode = cnty ? 'country' : 'all';
  // Only when the service says the country code is missing do we ask country by country.
  // "No data" (03), key/quota problems and HTTP errors would not be fixed by 38 more calls.
  const needCnty = !cnty && out.err && /^code_(10|11|12)$/.test(out.err.status) || (!cnty && out.err && /cnty|필수|MANDATORY|PARAMETER/i.test(out.err.msg || ''));
  if (needCnty) {
    mode = 'per-country';
    const items = []; let errs = 0, lastErr = null;
    const queue = PARTNERS.slice();
    async function worker() {
      while (queue.length && left() > 3000) {
        const c = queue.shift();
        const r = await kcsCall(key, hs, from, to, c, Math.min(10000, left() - 1500), deadline);
        if (r.err) { errs++; lastErr = r.err; if (/^(auth|quota)$/.test(r.err.status)) { queue.length = 0; } }
        else items.push(...r.items);
      }
    }
    await Promise.all(Array.from({ length: 6 }, worker));
    out = items.length || !lastErr ? { items, partial: errs > 0 || queue.length > 0 } : { err: lastErr };
  }
  if (out.err) return res.status(502).json({ error: 'upstream', status: out.err.status, msg: out.err.msg || '', mode });
  res.setHeader('Cache-Control', out.items.length ? 'public, s-maxage=86400, stale-while-revalidate=604800' : 'public, s-maxage=3600');
  return res.status(200).json({ ok: true, fetchedAt: new Date().toISOString(), mode, partial: !!out.partial, count: out.items.length, items: out.items });
}
