# ACI Baltic Proxy

Cloudflare Worker — Elering dashboard API (Estonian electricity and gas)
and ENTSOG Transparency Platform (Finnish–Baltic gas transmission). Both
upstreams are public; no API key.

A relay, not an interpreter: parameters are forwarded unchanged, values are
not modified. Two known silent failure modes are detected and reported in
`_warnings`, without changing the request.

## Routes

    /                               route index
    ?el=<group>/<path>&start=..&end=..   Elering: /api/<group>/<path>
    ?el_spec=1                      Elering OpenAPI path list (tries known spec URLs)
    ?eg=<endpoint>&...              ENTSOG: /api/v1/<endpoint>
    ?eg_points=<term>               ENTSOG operatorPointDirections filtered by term
    ?svk=v2/<path>&...              Svenska kraftnät kontrollrummet (no key); price keys removed
    ?et=1&documentType=..&...       ENTSO-E Transparency (needs Worker secret ENTSOE_TOKEN)
    ?et_eic=1                       bidding-zone EIC codes

Elering groups (first path segment): nps, system, balance, transmission,
gas_system, gas_transmission, gas_trade, gas_balance, gas_border_trade,
capacity, nominations, green, umm (hyphenated variants also accepted).

ENTSOG endpoints (user manual v3.0, 1.10.2025): operationalDatas,
aggregatedData, connectionPoints, interconnections, aggregateInterconnections,
operatorPointDirections, operators, balancingZones, cmp*, interruptions,
urgentMarketMessages. Endpoint casing is normalised to the manual's spelling.

## Traps

- **ENTSOG `limit` defaults to 100.** Without `limit=-1` the response is
  silently truncated. The proxy warns but does not add it.
- **ENTSOG time zone:** the manual promises consistent conversion only for
  `timezone=WET`. Others are warned.
- **ENTSOG indicators are case-sensitive** (`Physical Flow`, `Firm Technical`).
  Spaces are encoded as `%20`, not `+`, matching the manual's examples.
- **Elering `start`/`end` without an offset are read as UTC.** Warned.
- **Elering paths are not documented here as verified.** Get them from
  `?el_spec=1` first. Group names come from the elering-py library docs.
- **ENTSOG pointDirection codes are not guessable.** Find them with
  `?eg_points=balticconnector`. Use the returned `pointDirection`
  (operatorKey+pointKey+directionKey), **not** `id` — `id` returns 404.
  Direction is from the operator's view: at a storage point `exit` = grid →
  storage (injection), `entry` = storage → grid (withdrawal).
- Upstream errors (including 429) are returned as errors, never as empty data.

## Svenska kraftnät (v1.2)

`www.svk.se/services/controlroom/v2/...` — the JSON behind the kontrollrummet
map. Known paths: `v2/production?date=YYYY-MM-DD&countryCode=SE`,
`v2/situation?date=YYYY-MM-DD&biddingArea=SE1..SE4`. Not live-tested yet
(the hosts are not reachable from the sandbox; test after deploy).

**Prices are removed.** The map shows spot prices, which are Nord Pool data;
republishing them needs Nord Pool's written permission and this proxy is
public (same reasoning as the UMM decision in ogas3, 16.11.2026). Keys matching
`price|pris|eur|spot` are dropped recursively and listed in
`_removed_price_keys`. Path segments matching the same pattern return 403.
Take prices from ENTSO-E (A44) instead.

## ENTSO-E Transparency (v1.2)

Needs a free token: register at transparency.entsoe.eu and request Restful API
access by email. Store it as the Worker secret `ENTSOE_TOKEN`
(`wrangler secret put ENTSOE_TOKEN` or the dashboard). Never pass it as a
query parameter — the proxy rejects `securityToken` in the query and masks the
token in any upstream text.

Response is ENTSO-E XML wrapped in JSON (`data`). Empty or invalid queries come
back as `Acknowledgement_MarketDocument` with a `Reason`; flagged in `_warnings`.

Useful document types: `A11` cross-border physical flows (in_Domain/out_Domain),
`A44` day-ahead prices (in_Domain = out_Domain = zone), `A75` actual generation
per type (`in_Domain`, processType `A16`). Period `periodStart/periodEnd` as
`YYYYMMDDHHMM` UTC. EIC codes: `?et_eic=1`.

## Storage levels

Inčukalns stock and fill level are not in ENTSOG transmission data. They are
in GIE AGSI+ (agsi.gie.eu), which needs a free API key — not included here.

## Status

Live-tested 3.11.2026.

- `?el_spec=1` finds the spec at `/v3/api-docs`, 64 paths. Groups use
  hyphens (`gas-system`, `gas-transmission`, `gas-neutrality`).
- Verified Elering paths: `system/with-plan`, `transmission/cross-border`
  (fields `finland`, `latvia`, `estlink_1`, `estlink_2`; negative = import
  to Estonia), `gas-transmission/cross-border` (`bc` = Balticconnector,
  `volume` per hour, `direction`).
- Verified ENTSOG point codes: Balticconnector `FI-TSO-0003ITP-00550exit|entry`
  (Gasgrid), `EE-TSO-0001ITP-00550exit|entry` (Elering); Inčukalns
  `LV-TSO-0001UGS-00029exit|entry` (Conexus). Values in kWh/d.

## Cache

Workers Cache (`wrangler.toml` `[cache] enabled = true`). Data 15 min,
catalogues and specs 24 h.
