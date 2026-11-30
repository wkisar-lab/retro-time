/* Retro Time — conversa direto com o Spotify (sem o Mac).
   Login PKCE no próprio navegador; o token fica só neste aparelho (localStorage).
   Expõe api(path, body) com as mesmas respostas do antigo servidor do Mac. */
(function () {
  const CLIENT_ID = '93bd09612e35418585cc9dab90e14b65';
  const REDIRECT = location.origin + location.pathname.replace(/index\.html$/, '');
  const SCOPES = 'user-read-private user-read-playback-state user-modify-playback-state user-read-currently-playing playlist-read-private';
  const API = 'https://api.spotify.com/v1';
  const KEY = 'retrotime.token';

  const b64url = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const load = () => { try { return JSON.parse(localStorage.getItem(KEY) || 'null'); } catch (e) { return null; } };
  const save = t => { try { localStorage.setItem(KEY, JSON.stringify(t)); } catch (e) {} };

  async function login() {
    const verifier = b64url(crypto.getRandomValues(new Uint8Array(64)));
    const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
    const state = b64url(crypto.getRandomValues(new Uint8Array(16)));
    try { sessionStorage.setItem('rt.verifier', verifier); sessionStorage.setItem('rt.state', state); localStorage.setItem('rt.verifier', verifier); } catch (e) {}
    location.href = 'https://accounts.spotify.com/authorize?' + new URLSearchParams({
      client_id: CLIENT_ID, response_type: 'code', redirect_uri: REDIRECT, code_challenge_method: 'S256',
      code_challenge: challenge, scope: SCOPES, state});
  }
  async function tokenRequest(params) {
    const r = await fetch('https://accounts.spotify.com/api/token', {method: 'POST',
      headers: {'Content-Type': 'application/x-www-form-urlencoded'}, body: new URLSearchParams({client_id: CLIENT_ID, ...params})});
    if (!r.ok) throw new Error('token ' + r.status);
    const t = await r.json(); t.expires_at = Date.now() + (t.expires_in - 60) * 1000; return t;
  }
  // volta do login: troca o código pelo token
  async function finishLogin() {
    const q = new URLSearchParams(location.search), code = q.get('code');
    if (!code) return;
    let verifier = null; try { verifier = sessionStorage.getItem('rt.verifier') || localStorage.getItem('rt.verifier'); } catch (e) {}
    history.replaceState(null, '', REDIRECT);
    if (!verifier) return;
    try { save(await tokenRequest({grant_type: 'authorization_code', code, redirect_uri: REDIRECT, code_verifier: verifier})); } catch (e) {}
    try { localStorage.removeItem('rt.verifier'); } catch (e) {}
  }
  let refreshing = null;
  async function token() {
    const t = load(); if (!t) return null;
    if (t.expires_at > Date.now()) return t.access_token;
    if (!t.refresh_token) return null;
    refreshing = refreshing || tokenRequest({grant_type: 'refresh_token', refresh_token: t.refresh_token})
      .then(n => { n.refresh_token = n.refresh_token || t.refresh_token; save(n); return n.access_token; })
      .catch(() => null).finally(() => setTimeout(() => refreshing = null, 0));
    return refreshing;
  }
  async function sp(method, path, body, params) {
    const tok = await token(); if (!tok) return {st: 401, js: {}};
    const url = (path.startsWith('http') ? path : API + path) + (params ? '?' + new URLSearchParams(params) : '');
    const r = await fetch(url, {method, headers: {Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json'},
      body: body !== undefined ? JSON.stringify(body) : (method === 'PUT' || method === 'POST' ? '' : undefined)});
    let js = {}; try { const tx = await r.text(); js = tx ? JSON.parse(tx) : {}; } catch (e) {}
    return {st: r.status, js};
  }

  const info = it => { const al = it.album || {}, im = al.images || [{}];
    return {track: it.name || '', uri: it.uri, artist: (it.artists || []).map(a => a.name).join(', '), album: al.name || '',
      year: (al.release_date || '').slice(0, 4), art: (im[0] || {}).url, thumb: (im[im.length - 1] || {}).url, duration: it.duration_ms || 0}; };

  const wait = ms => new Promise(r => setTimeout(r, ms));
  async function deviceList() { const {st, js} = await sp('GET', '/me/player/devices'); return st === 200 ? (js.devices || []) : []; }
  /* procura o iPhone; espera até waitMs, porque o Spotify demora para "aparecer" depois de acordar */
  async function findPhone(waitMs) {
    let remembered = null; try { remembered = localStorage.getItem('rt.phone'); } catch (e) {}
    const t0 = Date.now();
    for (;;) {
      const devs = await deviceList();
      const phone = devs.find(d => d.id === remembered && !d.is_restricted) || devs.find(d => d.type === 'Smartphone' && !d.is_restricted);
      if (phone) { try { localStorage.setItem('rt.phone', phone.id); } catch (e) {} return phone; }
      if (Date.now() - t0 >= waitMs) return null;
      await wait(1000);
    }
  }
  let lastError = null;
  async function play({id, uri, prefer}) {
    let device = null;
    if (prefer === 'phone') { device = await findPhone(3000); if (!device) return {ok: false, reason: 'no_phone'}; }
    else { const devs = await deviceList(); device = devs.find(d => d.is_active) || devs[0] || null; if (!device) return {ok: false, reason: 'no_device'}; }
    // se o iPhone está lá mas parado, primeiro "puxa" a música para ele
    if (!device.is_active) { await sp('PUT', '/me/player', {device_ids: [device.id], play: false}); await wait(700); }
    const body = id ? {context_uri: 'spotify:playlist:' + id, ...(uri ? {offset: {uri}} : {})} : {uris: [uri]};
    for (let attempt = 0; attempt < 5; attempt++) {
      const {st, js} = await sp('PUT', '/me/player/play', body, {device_id: device.id});
      if ([200, 202, 204].includes(st)) { lastError = null; return {ok: true, device: device.name}; }
      const er = js.error || {}; lastError = {status: st, message: er.message, reason: er.reason};
      if (st === 401) return {ok: false, reason: 'login'};
      if (st === 403 && er.reason === 'PREMIUM_REQUIRED') return {ok: false, reason: 'premium'};
      if (st === 404) {                       // aparelho sumiu ou adormeceu: tenta acordar uma vez
        if (attempt < 2) { await sp('PUT', '/me/player', {device_ids: [device.id], play: false}); await wait(1200); continue; }
        return {ok: false, reason: prefer === 'phone' ? 'no_phone' : 'no_device'};
      }
      if ((st === 400 || st === 403) && body.offset) { delete body.offset; continue; }   // música sorteada indisponível: começa pela playlist
      if (st === 429 || st >= 500 || st === 403) { await wait(700 * (attempt + 1)); continue; } // erro passageiro do Spotify
      break;
    }
    return {ok: false, reason: 'error', detail: lastError};
  }
  async function phoneStatus() {
    const devs = await deviceList(); let remembered = null; try { remembered = localStorage.getItem('rt.phone'); } catch (e) {}
    const phone = devs.find(d => d.id === remembered) || devs.find(d => d.type === 'Smartphone');
    return {ready: !!phone, active: !!(phone && phone.is_active), name: phone ? phone.name : null};
  }
  const trackCache = {};
  async function tracks(id) {
    if (trackCache[id]) return trackCache[id];
    const out = []; let next = `/playlists/${id}/items?limit=100`;
    while (next && out.length < 3000) {
      let {st, js} = await sp('GET', next);
      if (st === 404 && next.includes('/items')) ({st, js} = await sp('GET', next.replace('/items', '/tracks')));
      if (st !== 200) break;
      (js.items || []).forEach(x => { const t = x.track || x.item; if (t && t.uri && (t.type || 'track') === 'track') out.push(info(t)); });
      next = js.next;
    }
    return trackCache[id] = out;
  }

  /* mesmas rotas que o app usava no Mac */
  window.api = async function (path, body) {
    const [p, qs] = path.split('?'), q = new URLSearchParams(qs || '');
    if (p === '/api/status') {
      const t = load(); if (!t) return {logged: false};
      const {st, js} = await sp('GET', '/me'); if (st !== 200) return {logged: false};
      return {logged: true, user: js.display_name, product: js.product};
    }
    if (p === '/api/playlists') return window.PLAYLISTS;
    if (p === '/api/now') {
      const {st, js} = await sp('GET', '/me/player'); if (st !== 200 || !js || !js.item) return {active: false};
      const ctx = (js.context || {}).uri || '';
      return {...info(js.item), active: true, playing: !!js.is_playing, progress: js.progress_ms || 0,
        playlist: ctx.startsWith('spotify:playlist:') ? ctx.split(':').pop() : null, device: (js.device || {}).name};
    }
    if (p === '/api/queue') { const {st, js} = await sp('GET', '/me/player/queue'); return {queue: st === 200 ? (js.queue || []).filter(Boolean).map(info).slice(0, 15) : []}; }
    if (p === '/api/tracks') return {tracks: await tracks(q.get('id'))};
    if (p === '/api/play') return play(body || {});
    if (p === '/api/phone') return phoneStatus();
    if (p.startsWith('/api/control/')) {
      const a = p.split('/').pop();
      const m = {pause: ['PUT', '/me/player/pause'], resume: ['PUT', '/me/player/play'], next: ['POST', '/me/player/next'],
        prev: ['POST', '/me/player/previous'], seek0: ['PUT', '/me/player/seek', undefined, {position_ms: 0}]}[a];
      const {st} = await sp(...m); return {ok: [200, 202, 204].includes(st), reason: st === 403 ? 'premium' : null};
    }
    return {};
  };
  window.spLogin = login;
  window.spLogout = () => { try { localStorage.removeItem(KEY); } catch (e) {} location.reload(); };
  window.spReady = finishLogin();
})();
