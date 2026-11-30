// ACI Baltic Proxy — v1.2: Svenska kraftnät (kontrollrummet) ja ENTSO-E Transparency
// v1.1: pointDirection-koodi luettelohakuun, gas-neutrality-ryhmä
// v1
// Elering dashboard API (Viron sähkö ja kaasu) + ENTSOG Transparency
// Platform (Suomen ja Baltian kaasun siirto). Molemmat ilman API-avainta.
//
// REITIT
//   /                                   reittihakemisto
//   ?el=<polku>&start=..&end=..         Elering: /api/<polku>, parametrit sellaisinaan
//   ?el_spec=1                          Eleringin OpenAPI-kuvaus (kokeilee tunnetut osoitteet)
//   ?eg=<endpoint>&...                  ENTSOG: /api/v1/<endpoint>, parametrit sellaisinaan
//   ?eg_points=<hakusana>               ENTSOG operatorPointDirections, suodatettu
//   ?svk=v2/<polku>&...                 Svenska kraftnät kontrollrummet (ei avainta);
//                                       hintakentät poistetaan (Nord Poolin data)
//   ?et=1&documentType=..&...           ENTSO-E Transparency; vaatii Worker-salaisuuden
//                                       ENTSOE_TOKEN. Token ei näy vastauksessa.
//   ?et_eic=1                           tarjousalueiden EIC-koodit
//
// PERIAATE: välittäjä, ei tulkitsija. Parametreja ei nimetä uudelleen eikä
// arvoja muokata. Kaksi tunnettua hiljaista vikaa tarkistetaan ja niistä
// varoitetaan (_warnings), mutta pyyntöä ei muuteta:
//   1. ENTSOG: ilman `limit`-parametria vastaus katkeaa 100 riviin.
//   2. Elering: `start`/`end` ilman aikavyöhykettä tulkitaan UTC:ksi.

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Content-Type': 'application/json; charset=utf-8',
};

const ELERING = 'https://dashboard.elering.ee';
const ENTSOG  = 'https://transparency.entsog.eu/api/v1';
const SVK     = 'https://www.svk.se/services/controlroom';
const ENTSOE  = 'https://web-api.tp.entsoe.eu/api';

// Tarjousalueiden EIC-koodit (ENTSO-E Transparency, Area-koodisto).
const EIC = {
  FI: '10YFI-1--------U', EE: '10Y1001A1001A39I', LV: '10YLV-1001A00074',
  LT: '10YLT-1001A0008Q', SE1: '10Y1001A1001A44P', SE2: '10Y1001A1001A45N',
  SE3: '10Y1001A1001A46L', SE4: '10Y1001A1001A47J', NO4: '10YNO-4--------9',
  DK1: '10YDK-1--------W', DK2: '10YDK-2--------M', PL: '10YPL-AREA-----S',
  DE_LU: '10Y1001A1001A82H',
};

// Eleringin API-ryhmät (elering-py-kirjaston dokumentaation mukaan).
// Polun ensimmäisen osan on oltava jokin näistä.
const EL_GROUPS = new Set([
  'nps', 'system', 'balance', 'transmission', 'gas_system', 'gas-system',
  'gas_transmission', 'gas-transmission', 'gas_trade', 'gas-trade',
  'gas_balance', 'gas-balance', 'gas_border_trade', 'gas-border-trade',
  'capacity', 'nominations', 'green', 'umm', 'gas-neutrality', 'gas',
]);

// ENTSOG-käyttöohjeen (v3.0, 1.10.2025) endpointit.
// Avain pienillä kirjaimilla -> kirjoitusasu kuten käyttöohjeessa.
const EG_ENDPOINTS = new Map([
  'operationalDatas', 'operationalData', 'aggregatedData', 'connectionPoints',
  'interconnections', 'aggregateInterconnections', 'operatorPointDirections',
  'operators', 'balancingZones', 'cmpUnsuccessfulRequests', 'cmpUnavailables',
  'cmpAuctions', 'interruptions', 'urgentMarketMessages',
].map(e => [e.toLowerCase(), e]));

// Välimuisti: data muuttuu tunneittain, luettelot harvoin.
const TTL_DATA = 900;      // 15 min
const TTL_META = 86400;    // 24 h

const json = (obj, status = 200, ttl = 0) => {
  const r = new Response(JSON.stringify(obj), { status, headers: CORS });
  if (ttl && status === 200) r.headers.set('Cache-Control', `public, max-age=${ttl}`);
  return r;
};

// Välitettävät parametrit: kaikki paitsi proxyn omat ohjausparametrit.
function forwardParams(url, own) {
  const out = new URLSearchParams();
  for (const [k, v] of url.searchParams) if (!own.includes(k)) out.append(k, v);
  return out;
}

// URLSearchParams.toString() koodaa välilyönnin '+':ksi. ENTSOGin indikaattorit
// sisältävät välilyöntejä ('Physical Flow'), ja käyttöohjeen esimerkit käyttävät
// %20:tä. Koodataan siksi encodeURIComponentilla.
function qs(params) {
  return [...params].map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
}

async function upstream(target, ttl, warnings, extra = {}) {
  let resp;
  try {
    resp = await fetch(target, {
      headers: { 'Accept': 'application/json', 'User-Agent': 'ACI-Baltic-Proxy/1.0' },
    });
  } catch (e) {
    return json({ error: `fetch failed: ${e.message}`, upstream: target }, 502);
  }
  const text = await resp.text();
  if (!resp.ok) {
    // Virhe näytetään virheenä — ei tyhjänä datana.
    return json({ error: `upstream ${resp.status}`, upstream: target,
                  preview: text.slice(0, 300) }, resp.status === 429 ? 429 : 502);
  }
  let data;
  try { data = JSON.parse(text); }
  catch { return json({ error: 'upstream ei palauttanut JSONia', upstream: target,
                        preview: text.slice(0, 300) }, 502); }
  const body = { upstream: target, fetched: new Date().toISOString(), ...extra, data };
  if (warnings.length) body._warnings = warnings;
  return json(body, 200, ttl);
}

// ── Elering ─────────────────────────────────────────────────────────
async function elering(url) {
  const raw = (url.searchParams.get('el') || '').replace(/^\/+/, '').replace(/^api\//, '');
  const group = raw.split('/')[0];
  if (!raw || !EL_GROUPS.has(group)) {
    return json({ error: `el: tuntematon ryhmä '${group}'`, allowed_groups: [...EL_GROUPS],
                  hint: 'Hae oikeat polut: ?el_spec=1' }, 400);
  }
  if (raw.includes('..')) return json({ error: 'el: polussa ei saa olla ..' }, 400);
  const params = forwardParams(url, ['el']);
  const warnings = [];
  for (const k of ['start', 'end']) {
    const v = params.get(k);
    if (v && !/(Z|[+-]\d{2}:?\d{2})$/.test(v)) {
      warnings.push(`${k}='${v}' ilman aikavyöhykettä — Elering tulkitsee UTC:ksi`);
    }
  }
  const q = qs(params);
  return upstream(`${ELERING}/api/${raw}${q ? '?' + q : ''}`,
                  raw.startsWith('umm') ? TTL_DATA : TTL_DATA, warnings);
}

async function eleringSpec() {
  // Speksin osoitetta ei tunneta varmasti: kokeillaan ja kerrotaan mikä toimi.
  const candidates = ['/v3/api-docs', '/api-docs', '/v2/api-docs', '/api/v3/api-docs',
                      '/swagger.json', '/openapi.json'];
  const tried = [];
  for (const p of candidates) {
    try {
      const r = await fetch(ELERING + p, { headers: { 'Accept': 'application/json',
                                                      'User-Agent': 'ACI-Baltic-Proxy/1.0' } });
      tried.push({ path: p, status: r.status });
      if (!r.ok) continue;
      const spec = JSON.parse(await r.text());
      const paths = Object.keys(spec.paths || {}).sort();
      if (!paths.length) continue;
      return json({ upstream: ELERING + p, path_count: paths.length, paths,
                    tried }, 200, TTL_META);
    } catch (e) { tried.push({ path: p, error: e.message }); }
  }
  return json({ error: 'OpenAPI-kuvausta ei löytynyt mistään kokeillusta osoitteesta',
                tried }, 404);
}

// ── ENTSOG ──────────────────────────────────────────────────────────
async function entsog(url) {
  const ep = (url.searchParams.get('eg') || '').toLowerCase().replace(/\.(json|xml|csv|xlsx)$/, '');
  if (!EG_ENDPOINTS.has(ep)) {
    return json({ error: `eg: tuntematon endpoint '${ep}'`, allowed: [...EG_ENDPOINTS.values()] }, 400);
  }
  const epName = EG_ENDPOINTS.get(ep);
  const params = forwardParams(url, ['eg']);
  const warnings = [];
  if (!params.has('limit')) {
    warnings.push("ei 'limit'-parametria: ENTSOG katkaisee vastauksen 100 riviin. " +
                  "Käytä limit=-1 kaikille riveille.");
  }
  if (ep === 'aggregateddata') {
    for (const k of ['pointDirection', 'from', 'to', 'indicator', 'periodType']) {
      if (!params.has(k)) warnings.push(`aggregatedData vaatii parametrin '${k}'`);
    }
  }
  const tz = params.get('timezone') || params.get('timeZone');
  if (tz && tz.toUpperCase() !== 'WET') {
    warnings.push(`timezone=${tz}: ENTSOG lupaa johdonmukaisen muunnoksen vain WET:lle`);
  }
  const q = qs(params);
  const ttl = ['operationaldatas', 'operationaldata', 'aggregateddata', 'interruptions',
               'urgentmarketmessages'].includes(ep) ? TTL_DATA : TTL_META;
  return upstream(`${ENTSOG}/${epName}${q ? '?' + q : ''}`, ttl, warnings);
}

async function entsogPoints(url) {
  // Pistetunnukset (pointDirection) eivät ole arvattavissa. Haetaan luettelo
  // ja suodatetaan hakusanalla nimestä, operaattorista ja tunnuksesta.
  const term = (url.searchParams.get('eg_points') || '').toLowerCase().trim();
  if (!term) return json({ error: 'eg_points vaatii hakusanan, esim. eg_points=balticconnector' }, 400);
  const target = `${ENTSOG}/operatorPointDirections?limit=-1&hasData=1`;
  let resp;
  try { resp = await fetch(target, { headers: { 'Accept': 'application/json',
                                                'User-Agent': 'ACI-Baltic-Proxy/1.0' } }); }
  catch (e) { return json({ error: `fetch failed: ${e.message}` }, 502); }
  if (!resp.ok) return json({ error: `upstream ${resp.status}`, upstream: target }, 502);
  const all = JSON.parse(await resp.text());
  const rows = all.operatorpointdirections || all.operatorPointDirections || all.data || [];
  const pick = (o, ...ks) => { for (const k of ks) if (o[k] != null) return o[k]; return null; };
  // pointDirection = operatorKey + pointKey + directionKey. Live-testattu
  // 3.11.2026: 'LV-TSO-0001UGS-00029exit' toimii, luettelon id-kenttä
  // ('5LV-TSO-0001UGS-00029exitLV-SSO-0001') palauttaa 404.
  const hits = rows.filter(r => JSON.stringify(r).toLowerCase().includes(term)).map(r => ({
    pointDirection: (r.operatorKey && r.pointKey && r.directionKey)
      ? `${r.operatorKey}${r.pointKey}${r.directionKey}` : null,
    id: pick(r, 'id'),
    pointLabel: pick(r, 'pointLabel', 'pointName'),
    operatorLabel: pick(r, 'operatorLabel'),
    directionKey: pick(r, 'directionKey'),
    pointKey: pick(r, 'pointKey'),
    operatorKey: pick(r, 'operatorKey'),
  }));
  return json({ upstream: target, term, total_rows: rows.length, count: hits.length,
                hits, _note: 'total_rows 0 = luettelon avain on eri kuin oletettu; tarkista ' +
                '?eg=operatorpointdirections&limit=-1. Käytä pointDirection-kenttää, ei id:tä ' +
                '(id palauttaa 404). Suunta on operaattorin näkökulmasta: UGS exit = ' +
                'siirtoverkosta varastoon (injektio), entry = varastosta verkkoon (purku).' },
              200, TTL_META);
}

// ── Svenska kraftnät ────────────────────────────────────────────────
// Kontrollrummet-kartan näyttää myös spot-hinnat. Ne ovat Nord Poolin dataa,
// jonka uudelleenjulkaisu vaatii luvan, ja tämä proxy on julkinen. Siksi
// hinta-avaimet poistetaan rekursiivisesti ja poistetut polut listataan.
// Hinnat haetaan ENTSO-E:stä (documentType=A44), jonka ehdot sallivat
// uudelleenkäytön lähdemaininnalla.
const PRICE_KEY = /price|pris|eur|spot/i;
function stripPrices(o, path, removed) {
  if (Array.isArray(o)) return o.map((v, i) => stripPrices(v, `${path}[${i}]`, removed));
  if (o && typeof o === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(o)) {
      if (PRICE_KEY.test(k)) { removed.push(`${path}.${k}`); continue; }
      out[k] = stripPrices(v, `${path}.${k}`, removed);
    }
    return out;
  }
  return o;
}

async function svk(url) {
  const raw = (url.searchParams.get('svk') || '').replace(/^\/+/, '');
  if (!/^v2\/[a-z0-9\/-]+$/i.test(raw) || raw.includes('..')) {
    return json({ error: "svk: polun on oltava muotoa v2/<polku>, esim. v2/situation",
                  examples: ['?svk=v2/situation&date=2026-11-30&biddingArea=SE4',
                             '?svk=v2/production&date=2026-11-30&countryCode=SE'] }, 400);
  }
  if (PRICE_KEY.test(raw)) {
    return json({ error: 'svk: hintareitit on suljettu (Nord Poolin data). Käytä ?et=1&documentType=A44.' }, 403);
  }
  const params = forwardParams(url, ['svk']);
  const target = `${SVK}/${raw}${params.toString() ? '?' + qs(params) : ''}`;
  let resp;
  try { resp = await fetch(target, { headers: { 'Accept': 'application/json',
                                                'User-Agent': 'ACI-Baltic-Proxy/1.2' } }); }
  catch (e) { return json({ error: `fetch failed: ${e.message}`, upstream: target }, 502); }
  const text = await resp.text();
  if (!resp.ok) return json({ error: `upstream ${resp.status}`, upstream: target,
                              preview: text.slice(0, 300) }, resp.status === 429 ? 429 : 502);
  let data;
  try { data = JSON.parse(text); }
  catch { return json({ error: 'upstream ei palauttanut JSONia', upstream: target,
                        preview: text.slice(0, 300) }, 502); }
  const removed = [];
  data = stripPrices(data, '$', removed);
  const body = { upstream: target, fetched: new Date().toISOString(), data };
  if (removed.length) body._removed_price_keys = removed.slice(0, 50).concat(
    removed.length > 50 ? [`… ${removed.length - 50} lisää`] : []);
  return json(body, 200, TTL_DATA);
}

// ── ENTSO-E Transparency ────────────────────────────────────────────
// Vaatii ilmaisen tokenin (rekisteröinti transparency.entsoe.eu + pyyntö
// Restful API -käytöstä). Token on Worker-salaisuus ENTSOE_TOKEN; sitä ei
// koskaan palauteta, eikä sitä hyväksytä kyselyparametrina.
async function entsoe(url, env) {
  if (url.searchParams.has('securityToken')) {
    return json({ error: 'et: tokenia ei anneta kyselyssä; se on Worker-salaisuus ENTSOE_TOKEN' }, 400);
  }
  if (!env || !env.ENTSOE_TOKEN) {
    return json({ error: 'et: Worker-salaisuus ENTSOE_TOKEN puuttuu',
                  hint: 'wrangler secret put ENTSOE_TOKEN (tai Cloudflare-hallinnan Variables and Secrets)' }, 503);
  }
  const params = forwardParams(url, ['et']);
  if (!params.has('documentType')) {
    return json({ error: 'et: documentType puuttuu (A11 rajasiirrot, A44 day-ahead-hinnat, A75 tuotanto lajeittain)',
                  eic: '?et_eic=1' }, 400);
  }
  const shown = `${ENTSOE}?${qs(params)}`;
  params.set('securityToken', env.ENTSOE_TOKEN);
  let resp;
  try { resp = await fetch(`${ENTSOE}?${qs(params)}`, { headers: { 'User-Agent': 'ACI-Baltic-Proxy/1.2' } }); }
  catch (e) { return json({ error: `fetch failed: ${e.message}`, upstream: shown }, 502); }
  const text = (await resp.text()).split(env.ENTSOE_TOKEN).join('***');
  if (!resp.ok) return json({ error: `upstream ${resp.status}`, upstream: shown,
                              preview: text.slice(0, 500) }, resp.status === 429 ? 429 : 502);
  // ENTSO-E palauttaa XML:ää. Välitetään sellaisenaan JSON-kääreessä; jäsennys
  // tehdään kuluttajan päässä. Tyhjä tulos tulee Acknowledgement-dokumenttina.
  const warnings = text.includes('Acknowledgement_MarketDocument')
    ? ['ENTSO-E palautti Acknowledgement-dokumentin: ei dataa tai virheellinen kysely (katso Reason)'] : [];
  const body = { upstream: shown, fetched: new Date().toISOString(),
                 source: 'ENTSO-E Transparency Platform', format: 'xml', data: text };
  if (warnings.length) body._warnings = warnings;
  return json(body, 200, TTL_DATA);
}

// ── reititys ────────────────────────────────────────────────────────
export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { headers: CORS });
    const url = new URL(request.url);
    const sp = url.searchParams;
    if (sp.has('el_spec')) return eleringSpec();
    if (sp.has('el')) return elering(url);
    if (sp.has('eg_points')) return entsogPoints(url);
    if (sp.has('eg')) return entsog(url);
    if (sp.has('svk')) return svk(url);
    if (sp.has('et_eic')) return json({ source: 'ENTSO-E Area codes', eic: EIC }, 200, TTL_META);
    if (sp.has('et')) return entsoe(url, env);
    return json({
      service: 'aci-baltic-proxy',
      note: 'Välittäjä, ei tulkitsija. Parametrit välitetään sellaisinaan.',
      elering: {
        data: '?el=<ryhmä>/<polku>&start=2026-11-02T00:00:00Z&end=2026-11-03T00:00:00Z',
        spec: '?el_spec=1  — hae polut ensin, älä arvaa',
        groups: [...EL_GROUPS],
      },
      entsog: {
        data: '?eg=operationalDatas&pointDirection=<koodi>&indicator=Physical%20Flow&from=2026-11-01&to=2026-11-03&periodType=day&timezone=WET&limit=-1',
        points: '?eg_points=balticconnector  — pistetunnusten haku',
        traps: ['ilman limit-parametria 100 riviä', 'timezone luotettava vain WET', 'indicator on kirjainkoko-tarkka'],
      },
      svk: {
        data: '?svk=v2/situation&date=2026-11-30&biddingArea=SE4',
        note: 'hinta-avaimet poistetaan (Nord Poolin data); poistetut listataan _removed_price_keys',
      },
      entsoe: {
        flows: '?et=1&documentType=A11&in_Domain=<EIC>&out_Domain=<EIC>&periodStart=202611010000&periodEnd=202611300000',
        prices: '?et=1&documentType=A44&in_Domain=<EIC>&out_Domain=<EIC>&periodStart=..&periodEnd=..',
        eic: '?et_eic=1',
        note: 'vaatii Worker-salaisuuden ENTSOE_TOKEN; palauttaa XML:n JSON-kääreessä',
      },
    }, 200, TTL_META);
  },
};
