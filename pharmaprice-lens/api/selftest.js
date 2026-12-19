// Live connection check. Open /api/selftest in a browser after deploying: it calls each outside source once
// and reports, in Korean, what worked and what to fix. No keys or secrets are ever printed.
// The result is cached at the edge for 10 minutes so repeated visits do not use up quotas.
import { kcsCall } from './kcs.js';
export const config = { maxDuration: 60 };

const t0 = () => Date.now();
async function timed(fn) {
  const s = t0();
  try { const r = await fn(); return Object.assign({ ms: Date.now() - s }, r); }
  catch (e) { return { ok: false, ms: Date.now() - s, detail: 'error: ' + String(e && e.message || e).slice(0, 120) }; }
}
async function fetchJSON(url, opt = {}, timeout = 20000) {
  const r = await fetch(url, Object.assign({ signal: AbortSignal.timeout(timeout) }, opt));
  let j = null, text = '';
  try { text = await r.text(); j = JSON.parse(text); } catch (e) { /* not JSON */ }
  return { r, j, text };
}
function lastMonths(n) { // YYYYMM of the month n months before the previous one
  const d = new Date(); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() - 2 - n);
  return d.getUTCFullYear() + String(d.getUTCMonth() + 1).padStart(2, '0');
}

// Each warm instance runs the live checks at most once every 10 minutes; other visits get the saved result,
// so adding ?anything to the URL cannot be used to call the outside services over and over.
let last = null;
export default async function handler(req, res) {
  if (last && Date.now() - last.at < 10 * 60 * 1000) return send(req, res, last.env, last.checks, last.at);
  const env = {
    COMTRADE_KEY: !!process.env.COMTRADE_KEY,
    DATA_GO_KR_KEY: !!process.env.DATA_GO_KR_KEY,
    ANTHROPIC_API_KEY: !!process.env.ANTHROPIC_API_KEY
  };
  let dkey = process.env.DATA_GO_KR_KEY || '';
  try { dkey = decodeURIComponent(dkey); } catch (e) { /* already decoded */ }
  const ckey = process.env.COMTRADE_KEY || '';
  const ym = lastMonths(10); // a month that every source has published by now

  const checks = await Promise.all([
    timed(async () => {
      const { r, j } = await fetchJSON('https://open.er-api.com/v6/latest/USD', {}, 10000);
      const ok = r.ok && j && j.result === 'success' && j.rates && j.rates.KRW > 0;
      return { name: '환율 (ExchangeRate-API)', ok, detail: ok ? `USD/KRW ${j.rates.KRW}` : `HTTP ${r.status}`, fix: ok ? '' : '잠시 후 다시 열어 보세요. 계속 실패하면 사이트는 내장 환율을 씁니다.' };
    }),
    timed(async () => {
      const u = `https://comtradeapi.un.org/public/v1/preview/C/A/HS?reporterCode=410&period=2023&cmdCode=294190&flowCode=M&includeDesc=true`;
      const { r, j } = await fetchJSON(u);
      const n = j && Array.isArray(j.data) ? j.data.length : -1;
      return { name: 'UN Comtrade 공개 미리보기 (키 없이)', ok: r.ok && n > 0, detail: `HTTP ${r.status} · ${n} rows`, fix: r.ok ? '' : 'UN Comtrade 서버 문제일 수 있습니다. 잠시 후 다시 확인하세요.' };
    }),
    timed(async () => {
      if (!ckey) return { name: 'UN Comtrade 데이터 API (키)', ok: false, detail: 'COMTRADE_KEY 없음', fix: 'Vercel 환경변수에 COMTRADE_KEY를 넣고 Redeploy 하세요.' };
      const u = `https://comtradeapi.un.org/data/v1/get/C/M/HS?reporterCode=410&period=${ym}&cmdCode=2941&flowCode=M&partner2Code=0&motCode=0&customsCode=C00&maxRecords=50`;
      const { r, j } = await fetchJSON(u, { headers: { 'Ocp-Apim-Subscription-Key': ckey, accept: 'application/json' } });
      const n = j && Array.isArray(j.data) ? j.data.length : -1;
      const fix = r.status === 401 || r.status === 403 ? '키가 틀렸거나 "comtrade - v1" 구독이 안 되어 있습니다. comtradedeveloper.un.org 프로필에서 Primary key를 다시 복사하세요.'
        : r.status === 429 ? '호출 한도에 걸렸습니다. 1분 뒤 다시 열어 보세요.' : r.ok && n === 0 ? `${ym} 한국 자료가 아직 없을 수 있습니다(정상일 수 있음).` : r.ok ? '' : 'UN Comtrade 서버 응답 오류입니다.';
      return { name: 'UN Comtrade 데이터 API (키)', ok: r.ok && n > 0, detail: `HTTP ${r.status} · period ${ym} · ${n} rows${j && j.error ? ' · ' + String(j.error).slice(0, 80) : ''}`, fix };
    }),
    timed(async () => {
      const root = ckey ? 'https://comtradeapi.un.org/data/v1' : 'https://comtradeapi.un.org/public/v1';
      const h = ckey ? { 'Ocp-Apim-Subscription-Key': ckey } : {};
      let { r, j } = await fetchJSON(`${root}/getDA/C/M/HS?reporterCode=410`, { headers: h });
      let path = 'getDA';
      if (r.status === 404) { ({ r, j } = await fetchJSON(`${root}/getDa/C/M/HS?reporterCode=410`, { headers: h })); path = 'getDa'; }
      const n = j && Array.isArray(j.data) ? j.data.length : -1;
      const last = n > 0 ? j.data.map(d => String(d.period)).sort().pop() : '-';
      return { name: 'UN Comtrade 공개 기간 목록', ok: r.ok && n > 0, detail: `HTTP ${r.status} · ${path} · ${n} periods · latest ${last}`, fix: r.ok ? '' : '기간 목록을 못 받아도 사이트는 기본 기간으로 동작합니다.' };
    }),
    timed(async () => {
      if (!dkey) return { name: '관세청 품목별 수출입실적 (15100475)', ok: false, detail: 'DATA_GO_KR_KEY 없음', fix: 'Vercel 환경변수에 DATA_GO_KR_KEY를 넣고 Redeploy 하세요.' };
      const all = await kcsCall(dkey, '2941', ym, ym, '');
      const cn = await kcsCall(dkey, '2941', ym, ym, 'CN');
      const fixFor = e => e.status === 'auth' ? '공공데이터포털에서 15100475 활용신청이 승인됐는지 확인하세요. 승인 직후면 1~2시간 뒤 다시 열어 보세요.'
        : e.status === 'quota' ? '오늘 호출 한도를 넘었습니다. 내일 다시 확인하세요.' : '공공데이터포털 응답 오류입니다. 메시지를 Claude에게 알려 주세요.';
      const d = r => r.err ? `실패(${r.err.status}${r.err.msg ? ': ' + r.err.msg : ''})` : `${r.items.length}건`;
      const ok = !cn.err && cn.items.length > 0;
      const mode = !all.err && all.items.length ? '국가코드 없이 전체 조회 가능' : '국가별로 나눠 조회(사이트가 자동 처리)';
      return { name: '관세청 품목별 수출입실적 (15100475)', ok, detail: `${ym} HS 2941 · 전체 ${d(all)} · 중국 ${d(cn)} · ${ok ? mode : ''}`, fix: ok ? '' : fixFor(cn.err || all.err || { status: 'empty' }) };
    }),
    timed(async () => {
      if (!dkey) return { name: '식약처 DMF (15057075)', ok: false, detail: 'DATA_GO_KR_KEY 없음', fix: 'Vercel 환경변수에 DATA_GO_KR_KEY를 넣고 Redeploy 하세요.' };
      const qs = new URLSearchParams({ serviceKey: dkey, pageNo: '1', numOfRows: '3', type: 'json', ingr_kor_name: '아목시실린' });
      const { r, j, text } = await fetchJSON(`https://apis.data.go.kr/1471000/MdcDmfInfoService01/getMdcDmfList01?${qs}`);
      const body = j && ((j.response && j.response.body) || j.body) || {};
      let list = body.items; if (list && !Array.isArray(list)) list = list.item ? [].concat(list.item) : [];
      const fields = list && list[0] ? Object.keys(list[0]).slice(0, 12).join(',') : '';
      const ok = r.ok && Array.isArray(list) && list.length > 0;
      const auth = /SERVICE_KEY|SERVICE ACCESS DENIED|NOT_REGISTERED/i.test(text || '');
      return { name: '식약처 DMF (15057075)', ok, detail: `HTTP ${r.status} · total ${body.totalCount ?? '-'}${fields ? ' · fields ' + fields : ''}${!j ? ' · ' + String(text).slice(0, 100) : ''}`, fix: ok ? '' : auth ? '공공데이터포털에서 15057075 활용신청이 승인됐는지 확인하세요.' : '응답 형식이 예상과 다릅니다. 이 결과를 Claude에게 알려 주세요.' };
    }),
    timed(async () => {
      if (!env.ANTHROPIC_API_KEY) return { name: 'AI 메일 다듬기 (선택)', ok: null, detail: 'ANTHROPIC_API_KEY 없음 (선택 기능이라 없어도 됨)', fix: '' };
      // Listing models costs nothing and proves the key works.
      const { r } = await fetchJSON('https://api.anthropic.com/v1/models?limit=1', { headers: { 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' } });
      return { name: 'AI 메일 다듬기 (선택)', ok: r.ok, detail: `HTTP ${r.status}`, fix: r.ok ? '' : r.status === 401 ? 'ANTHROPIC_API_KEY가 올바르지 않습니다.' : 'Anthropic 응답 오류입니다.' };
    })
  ]);

  last = { at: Date.now(), env, checks };
  return send(req, res, env, checks, last.at);
}
function send(req, res, env, checks, at) {
  const mark = c => c.ok === null ? '—' : c.ok ? 'OK' : 'FAIL';
  const lines = [
    `PharmaPrice Lens 연결 점검 · ${new Date(at).toISOString()} (같은 서버에서는 10분 동안 이 결과를 다시 보여 줍니다)`,
    `환경변수: COMTRADE_KEY ${env.COMTRADE_KEY ? '있음' : '없음'} · DATA_GO_KR_KEY ${env.DATA_GO_KR_KEY ? '있음' : '없음'} · ANTHROPIC_API_KEY ${env.ANTHROPIC_API_KEY ? '있음' : '없음'}`,
    '',
    ...checks.map(c => `[${mark(c)}] ${c.name} (${c.ms} ms)\n      ${c.detail}${c.fix ? '\n      → ' + c.fix : ''}`)
  ];
  const fmt = String((req.query || {}).format || '');
  res.setHeader('Cache-Control', 'public, s-maxage=600');
  if (fmt === 'json') return res.status(200).json({ env, checks });
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  return res.status(200).send(lines.join('\n') + '\n\n이 화면 전체를 복사해 Claude에게 붙여 주세요. (키 값은 표시되지 않습니다)\n');
}
