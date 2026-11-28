/*
  Kuntotutka – yhteinen Garmin-moduuli, versio 1.0 (28.11.2026)
  Ketju: Garmin Epix Gen 2 → Garmin Connect → intervals.icu → tämä moduuli suoraan puhelimen selaimessa.

  LIITTÄMINEN SOVELLUKSEEN (kaikki sovellukset ovat osoitteessa lohirosvo.github.io):
      <div id="kuntokortti"></div>
      <script src="/kuntotutka/garmin-v1.js"></script>
      <script>Kuntotutka.kortti(document.getElementById('kuntokortti'));</script>
  Jos tiedosto ei lataudu, Kuntotutka-oliota ei ole: tarkista sovelluksessa  if (window.Kuntotutka) …

  TURVA
  - API-avain vain puhelimen selaimessa (localStorage 'kuntotutka_avain'), ei koodissa eikä GitHubissa.
    Selain jakaa saman osoitteen tallennukset: avain näkyy kaikille lohirosvo.github.io-sivuille samassa selaimessa.
  - Data kulkee vain intervals.icusta tähän puhelimeen. Viimeisin haku säilytetään karsittuna samassa selaimessa
    (jäällä ilman kenttää), koska tallennustila on jaettu kaikkien lohirosvo.github.io-sovellusten kesken.
  - Ei console-tulosteita.
  - Vertailu omaan normaaliin, ei terveysarvio.

  VERSIOINTI: muutos, joka voi rikkoa sovelluksen → uusi tiedosto garmin-v2.js. Tätä ei poisteta.
*/
(function (global) {
  'use strict';

  const VERSIO = '1.0';
  const API = 'https://intervals.icu/api/v1/athlete/0';
  const LS_AVAIN = 'kuntotutka_avain';
  const LS_VANHAT_AVAIMET = ['pilkki_intervals_avain'];   // pilkkitutkan garmintesti.html käytti tätä
  const LS_DATA = 'kuntotutka_data';
  const ASETUSSIVU = '/kuntotutka/';
  const POHJA_PV = 28;            // oman normaalin jakso (päivää ennen vertailupäivää)
  const POHJA_MIN = 7;            // vähintään näin monta päivää ennen kuin verrataan
  const AUTOHAKU_MIN = 30;        // kortti hakee itse vain, jos edellisestä hausta on yli 30 min
  const KORTTI_PV = 35;           // kortin hakujakso: pohja 28 pv + marginaali
  const SAILYTYS_HV_PV = 120;     // välimuistissa hyvinvointia enintään 120 pv
  const SAILYTYS_AKT_PV = 60;     // ja aktiviteetteja 60 pv
  const DATA_MAX_MERKIT = 300000; // välimuistin enimmäiskoko merkkeinä (~0,3 Mt)

  // RAJA-ARVOT OVAT ARVAUKSIA. Säädetään, kun omaa dataa on kertynyt.
  const RAJAT = { restingHR: 5, hrv: 0.15, sleepSecs: 3600 };   // bpm yli, osuus alle, sekuntia alle oman mediaanin

  const MITTARIT = [
    { kentta: 'restingHR', nimi: 'Leposyke' },
    { kentta: 'hrv', nimi: 'HRV' },
    { kentta: 'sleepSecs', nimi: 'Uni' }
  ];
  // Aktiviteeteista välimuistiin vain nämä kentät (koko vastaus on iso).
  const AKT_KENTAT = ['id', 'start_date_local', 'type', 'name', 'moving_time', 'elapsed_time', 'distance',
    'total_elevation_gain', 'average_heartrate', 'max_heartrate', 'icu_training_load', 'calories'];

  // ---------- apufunktiot ----------
  const p2 = n => String(n).padStart(2, '0');
  function paivays(d) { return d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate()); }
  function pvmOlio(s) {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(s || ''));
    return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null;
  }
  function siirra(s, paivia) { const d = pvmOlio(s); d.setDate(d.getDate() + paivia); return paivays(d); }
  function pv(s) { const d = pvmOlio(s); return d ? d.getDate() + '.' + (d.getMonth() + 1) + '.' : '–'; }
  function kello(iso) { const d = new Date(iso); return isNaN(d) ? '–' : d.getHours() + '.' + p2(d.getMinutes()); }
  function onArvo(v) {
    if (v === null || v === undefined || v === '') return false;
    if (Array.isArray(v)) return v.length > 0;
    if (typeof v === 'object') return Object.keys(v).length > 0;
    return true;
  }
  const onLuku = v => typeof v === 'number' && isFinite(v);
  function desi(v, des) { const k = Math.pow(10, des || 0); return String(Math.round(v * k) / k).replace('.', ','); }
  function kesto(sek) { const min = Math.round(sek / 60); return Math.floor(min / 60) + ' h ' + p2(min % 60) + ' min'; }
  function muotoile(kentta, v) {
    if (!onArvo(v)) return '–';
    if (Array.isArray(v)) return '[' + v.length + ' kpl]';
    if (typeof v === 'object') return '{…}';
    if (typeof v === 'boolean') return v ? 'kyllä' : 'ei';
    if (typeof v === 'number') {
      if (/secs$/i.test(kentta) || kentta === 'moving_time' || kentta === 'elapsed_time') return kesto(v);
      return Number.isInteger(v) ? String(v) : desi(v, 1);
    }
    const s = String(v);
    return s.length > 40 ? s.slice(0, 40) + '…' : s;
  }
  function mediaani(arvot) {
    const a = arvot.slice().sort((x, y) => x - y);
    const k = Math.floor(a.length / 2);
    return a.length % 2 ? a[k] : (a[k - 1] + a[k]) / 2;
  }
  // Kenttäkartoitus: montako riviä sisältää arvon, viimeisin arvo ja sen päivä.
  function kartoita(rivit, paivaKentta, ohita) {
    const kentat = new Map();
    for (const r of rivit) {
      const pvm = String(r[paivaKentta] || '');
      for (const [k, v] of Object.entries(r)) {
        if (ohita && ohita.includes(k)) continue;
        if (!kentat.has(k)) kentat.set(k, { kentta: k, maara: 0, viimeisin: undefined, pvm: '' });
        const t = kentat.get(k);
        if (onArvo(v)) { t.maara++; if (pvm >= t.pvm) { t.pvm = pvm; t.viimeisin = v; } }
      }
    }
    return [...kentat.values()].sort((a, b) => b.maara - a.maara || a.kentta.localeCompare(b.kentta));
  }

  // ---------- tallennus ----------
  function lueLS(k) { try { return global.localStorage.getItem(k); } catch (e) { return null; } }
  function kirjoitaLS(k, v) { try { global.localStorage.setItem(k, v); return true; } catch (e) { return false; } }
  function poistaLS(k) { try { global.localStorage.removeItem(k); } catch (e) { /* ei väliä */ } }

  function avain() {
    const a = lueLS(LS_AVAIN);
    if (a) return a;
    for (const vanha of LS_VANHAT_AVAIMET) {
      const v = lueLS(vanha);
      if (v) { kirjoitaLS(LS_AVAIN, v); return v; }   // siirretään yhteiseen nimeen
    }
    return null;
  }
  function asetaAvain(k) { const a = String(k || '').trim(); return a ? kirjoitaLS(LS_AVAIN, a) : false; }
  function poistaAvain() { poistaLS(LS_AVAIN); LS_VANHAT_AVAIMET.forEach(poistaLS); }
  function poistaData() { poistaLS(LS_DATA); }
  function valimuisti() {
    const t = lueLS(LS_DATA);
    if (!t) return null;
    try { const d = JSON.parse(t); return d && Array.isArray(d.hv) && Array.isArray(d.akt) ? d : null; } catch (e) { return null; }
  }
  function ilmanTyhjia(r, kentat) {
    const o = {};
    for (const [k, v] of Object.entries(r)) {
      if (kentat && !kentat.includes(k)) continue;
      if (onArvo(v)) o[k] = v;
    }
    return o;
  }
  // Yhdistää uuden haun välimuistiin (rivit päivän / aktiviteetin id:n mukaan) ja karsii vanhat.
  function tallenna(hv, akt, haettu) {
    const vanha = valimuisti() || { hv: [], akt: [] };
    const hvMap = new Map(vanha.hv.map(r => [r.id, r]));
    for (const r of (hv || [])) if (r && r.id) hvMap.set(r.id, ilmanTyhjia(r));
    const aktMap = new Map(vanha.akt.map(r => [String(r.id), r]));
    for (const r of (akt || [])) if (r && r.id != null) aktMap.set(String(r.id), ilmanTyhjia(r, AKT_KENTAT));
    const tanaan = paivays(new Date(haettu));
    let hvPv = SAILYTYS_HV_PV, aktPv = SAILYTYS_AKT_PV, teksti, data;
    for (;;) {
      const hvRaja = siirra(tanaan, -hvPv), aktRaja = siirra(tanaan, -aktPv);
      data = {
        versio: VERSIO, haettu,
        hv: [...hvMap.values()].filter(r => r.id >= hvRaja).sort((a, b) => (a.id < b.id ? -1 : 1)),
        akt: [...aktMap.values()].filter(r => String(r.start_date_local || '') >= aktRaja)
          .sort((a, b) => String(a.start_date_local).localeCompare(String(b.start_date_local)))
      };
      teksti = JSON.stringify(data);
      if (teksti.length <= DATA_MAX_MERKIT || (hvPv <= POHJA_PV + 2 && aktPv <= 7)) break;
      if (aktPv > 7) aktPv = Math.max(7, Math.floor(aktPv / 2)); else hvPv = Math.max(POHJA_PV + 2, hvPv - 30);
    }
    data.tallennettu = kirjoitaLS(LS_DATA, teksti);
    return data;
  }

  // ---------- haku ----------
  async function haeJson(polku, a) {
    let otsake;
    try { otsake = 'Basic ' + btoa('API_KEY:' + a); } catch (e) { const v = new Error('avain'); v.tyyppi = 'avain'; throw v; }
    let vastaus;
    try {
      vastaus = await fetch(API + polku, { headers: { 'Authorization': otsake, 'Accept': 'application/json' } });
    } catch (e) { const v = new Error('verkko'); v.tyyppi = 'verkko'; throw v; }
    if (!vastaus.ok) { const v = new Error('http'); v.tyyppi = 'http'; v.status = vastaus.status; throw v; }
    return vastaus.json();
  }
  // Hakee hyvinvoinnin ja aktiviteetit. Palauttaa täydet vastaukset (kartoitusta varten) ja päivitetyn välimuistin.
  async function hae(asetukset) {
    const paivia = Math.max(1, Number((asetukset && asetukset.paivia) || KORTTI_PV));
    const a = avain();
    if (!a) { const v = new Error('ei avainta'); v.tyyppi = 'eiAvainta'; throw v; }
    const nyt = new Date();
    const newest = paivays(nyt), oldest = siirra(newest, -(paivia - 1));
    const kysely = '?oldest=' + oldest + '&newest=' + newest;
    const [hv, akt] = await Promise.all([haeJson('/wellness' + kysely, a), haeJson('/activities' + kysely, a)]);
    const hvL = Array.isArray(hv) ? hv : [], aktL = Array.isArray(akt) ? akt : [];
    const data = tallenna(hvL, aktL, nyt.toISOString());
    return { oldest, newest, hv: hvL, akt: aktL, valimuisti: data };
  }
  function virheTeksti(e) {
    if (!e) return 'Tuntematon virhe.';
    if (e.tyyppi === 'eiAvainta') return 'API-avainta ei ole asetettu tässä puhelimessa.';
    if (e.tyyppi === 'avain') return 'Avaimessa on merkkejä, joita ei voi käyttää. Liitä avain uudelleen.';
    if (e.tyyppi === 'verkko') return 'Ei yhteyttä intervals.icuun (ei verkkoa tai haku estyi).';
    if (e.tyyppi === 'http' && (e.status === 401 || e.status === 403)) return 'Avain hylättiin (' + e.status + '). Tarkista avain Kuntotutkassa.';
    if (e.tyyppi === 'http' && e.status === 429) return 'Liikaa hakuja (429). Yritä hetken päästä.';
    if (e.tyyppi === 'http') return 'intervals.icu vastasi virheellä ' + e.status + '.';
    return 'Odottamaton virhe: ' + (e.message || e);
  }

  // ---------- aamun tila: viimeisin päivä verrattuna omaan 28 päivän mediaaniin ----------
  function aamunTila(hv, nyt) {
    nyt = nyt || new Date();
    const rivit = (Array.isArray(hv) ? hv : []).filter(r => r && r.id).slice().sort((a, b) => (a.id < b.id ? -1 : 1));
    const tanaan = paivays(nyt), eilen = siirra(tanaan, -1);
    let viim = null;
    for (let i = rivit.length - 1; i >= 0; i--) {
      const r = rivit[i];
      if (r.id > tanaan) continue;
      if (MITTARIT.some(m => onLuku(r[m.kentta]))) { viim = r; break; }
    }
    if (!viim) return { tila: 'eiDataa', pvm: null, mittarit: [], teksti: 'Ei vielä leposyke-, HRV- tai unidataa.' };
    if (viim.id < eilen) return { tila: 'eiDataa', pvm: viim.id, mittarit: [], teksti: 'Ei tuoretta dataa (viimeisin ' + pv(viim.id) + ').' };

    const alku = siirra(viim.id, -POHJA_PV);
    const pohja = rivit.filter(r => r.id >= alku && r.id < viim.id);
    const mittarit = MITTARIT.map(m => {
      const arvo = viim[m.kentta];
      const arvot = pohja.map(r => r[m.kentta]).filter(onLuku);
      const tulos = { kentta: m.kentta, nimi: m.nimi, arvo: onLuku(arvo) ? arvo : null, n: arvot.length };
      tulos.arvoTeksti = !onLuku(arvo) ? '–' : m.kentta === 'sleepSecs' ? kesto(arvo) : m.kentta === 'hrv' ? desi(arvo, 0) + ' ms' : desi(arvo, 0);
      if (!onLuku(arvo)) { tulos.tila = 'puuttuu'; tulos.vertailu = ''; return tulos; }
      if (arvot.length < POHJA_MIN) { tulos.tila = 'pohja'; tulos.vertailu = 'normaali kertyy ' + arvot.length + '/' + POHJA_MIN; return tulos; }
      const med = mediaani(arvot);
      tulos.normaali = med;
      if (m.kentta === 'restingHR') {
        const ero = arvo - med;
        tulos.tila = ero >= RAJAT.restingHR ? 'poikkeaa' : 'normaali';
        tulos.vertailu = (ero >= 0 ? '+' : '−') + desi(Math.abs(ero), 0) + ' (normaali ' + desi(med, 0) + ')';
      } else if (m.kentta === 'hrv') {
        const suhde = med > 0 ? (arvo - med) / med : 0;
        tulos.tila = -suhde >= RAJAT.hrv ? 'poikkeaa' : 'normaali';
        tulos.vertailu = (suhde >= 0 ? '+' : '−') + desi(Math.abs(suhde) * 100, 0) + ' % (normaali ' + desi(med, 0) + ')';
      } else {
        const ero = arvo - med;
        tulos.tila = -ero >= RAJAT.sleepSecs ? 'poikkeaa' : 'normaali';
        tulos.vertailu = (ero >= 0 ? '+' : '−') + desi(Math.abs(ero) / 60, 0) + ' min (normaali ' + kesto(med) + ')';
      }
      return tulos;
    });
    const poikkeavat = mittarit.filter(m => m.tila === 'poikkeaa');
    const normaalit = mittarit.filter(m => m.tila === 'normaali');
    const pohjat = mittarit.filter(m => m.tila === 'pohja');
    let tila, teksti;
    if (poikkeavat.length) {
      tila = 'poikkeaa';
      teksti = 'Poikkeaa omasta normaalista: ' + poikkeavat.map(m => m.nimi.toLowerCase()).join(', ') + '. Lyhyempi reissu?';
    } else if (normaalit.length) {
      tila = 'normaali'; teksti = 'Omalla normaalitasolla.';
    } else if (pohjat.length) {
      tila = 'pohja'; teksti = 'Oma normaali kertyy: ' + Math.max(...pohjat.map(m => m.n)) + '/' + POHJA_MIN + ' päivää.';
    } else {
      tila = 'eiDataa'; teksti = 'Ei leposyke-, HRV- tai unidataa.';
    }
    return { tila, pvm: viim.id, mittarit, teksti };
  }

  // ---------- kortti sovelluksiin ----------
  function lisaaTyyli() {
    if (global.document.getElementById('kt-tyyli')) return;
    const s = global.document.createElement('style');
    s.id = 'kt-tyyli';
    s.textContent =
      '.kt-kortti{font-size:15px;line-height:1.35}' +
      '.kt-otsikko{font-weight:700;margin:0 0 4px}' +
      '.kt-tila{font-weight:700;margin:4px 0}' +
      '.kt-normaali{color:var(--tutka,#3fae3f)}' +
      '.kt-poikkeaa{color:var(--keltainen,#d4a017)}' +
      '.kt-pohja,.kt-eiDataa,.kt-huom,.kt-alla{color:var(--hiljainen,#8c9aab)}' +
      '.kt-virhe{color:var(--punainen,#e05555)}' +
      '.kt-kortti table{width:100%;border-collapse:collapse;margin:4px 0}' +
      '.kt-kortti td{padding:2px 4px;border-bottom:1px solid rgba(128,128,128,.3);vertical-align:top}' +
      '.kt-kortti td.kt-arvo{text-align:right;white-space:nowrap}' +
      '.kt-kortti button{font:inherit;padding:6px 10px;margin-left:6px;border-radius:8px;border:1px solid rgba(128,128,128,.5);background:transparent;color:inherit}' +
      '.kt-kortti a{color:inherit}' +
      '.kt-huom{font-size:12px;margin-top:4px}';
    global.document.head.appendChild(s);
  }
  function el(tagi, luokka, teksti) {
    const e = global.document.createElement(tagi);
    if (luokka) e.className = luokka;
    if (teksti !== undefined) e.textContent = teksti;
    return e;
  }

  // asetukset: { otsikko, pakota (hae heti), paivitetty: function(valimuisti) }
  function kortti(kohde, asetukset) {
    if (!kohde) return;
    asetukset = asetukset || {};
    lisaaTyyli();
    kohde.classList.add('kt-kortti');
    let viesti = '', viestiLuokka = '';

    function piirra(haetaan) {
      kohde.replaceChildren();
      const otsikko = asetukset.otsikko !== undefined ? asetukset.otsikko : 'Kunto · Garmin';
      if (otsikko) kohde.appendChild(el('div', 'kt-otsikko', otsikko));
      if (!avain()) {
        kohde.appendChild(el('div', 'kt-eiDataa', 'Garmin-yhteyttä ei ole asetettu tässä puhelimessa.'));
        const linkki = el('a', '', 'Aseta avain Kuntotutkassa');
        linkki.href = ASETUSSIVU;
        kohde.appendChild(linkki);
        return;
      }
      const vm = valimuisti();
      const tila = aamunTila(vm ? vm.hv : []);
      kohde.appendChild(el('div', 'kt-tila kt-' + tila.tila, tila.teksti + (tila.pvm && tila.tila !== 'eiDataa' ? ' (' + pv(tila.pvm) + ')' : '')));
      if (tila.mittarit.length) {
        const t = el('table');
        for (const m of tila.mittarit) {
          const tr = t.insertRow();
          tr.insertCell().textContent = m.nimi;
          const a = tr.insertCell(); a.textContent = m.arvoTeksti; a.className = 'kt-arvo';
          const v = tr.insertCell(); v.textContent = m.vertailu; v.className = 'kt-' + m.tila;
        }
        kohde.appendChild(t);
      }
      const alla = el('div', 'kt-alla', haetaan ? 'Haetaan…' : vm ? 'Haettu ' + pv(paivays(new Date(vm.haettu))) + ' klo ' + kello(vm.haettu) : 'Ei haettu');
      const nappi = el('button', '', 'Päivitä');
      nappi.type = 'button';
      nappi.disabled = !!haetaan;
      nappi.addEventListener('click', paivita);
      alla.appendChild(nappi);
      kohde.appendChild(alla);
      if (viesti) kohde.appendChild(el('div', viestiLuokka, viesti));
      kohde.appendChild(el('div', 'kt-huom', 'Vertailu omaan 4 viikon normaaliin, ei terveysarvio.'));
    }

    async function paivita() {
      if (!avain()) { piirra(false); return; }
      viesti = ''; piirra(true);
      try {
        const tulos = await hae({ paivia: KORTTI_PV });
        if (tulos.valimuisti && tulos.valimuisti.tallennettu === false) {
          viesti = 'Tallennustila täynnä: tieto näkyy, mutta ei säily ilman verkkoa.'; viestiLuokka = 'kt-virhe';
        }
        if (typeof asetukset.paivitetty === 'function') { try { asetukset.paivitetty(tulos.valimuisti); } catch (e) { /* sovelluksen oma virhe */ } }
      } catch (e) {
        viesti = virheTeksti(e) + (valimuisti() ? ' Näytetään viimeksi haettu.' : '');
        viestiLuokka = 'kt-virhe';
      }
      piirra(false);
    }

    piirra(false);
    const vm = valimuisti();
    const ika = vm ? (Date.now() - new Date(vm.haettu).getTime()) / 60000 : Infinity;
    if (avain() && (asetukset.pakota || !(ika < AUTOHAKU_MIN))) paivita();
    return { paivita };
  }

  global.Kuntotutka = {
    versio: VERSIO,
    avain, asetaAvain, poistaAvain, poistaData, valimuisti,
    hae, aamunTila, kortti, virheTeksti,
    rajat: RAJAT, asetussivu: ASETUSSIVU,
    apu: { paivays, pv, kello, kesto, muotoile, kartoita, onArvo, mediaani, siirra }
  };
})(window);
