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

  async function play({id, uri, prefer}) {
    let device;
    if (prefer === 'phone') {
      const {js} = await sp('GET', '/me/player/devices');
      let remembered = null; try { remembered = localStorage.getItem('rt.phone'); } catch (e) {}
      const devs = js.devices || [];
      // 1) o iPhone que já tocou antes; 2) qualquer celular disponível
      const phone = devs.find(d => d.id === remembered) || devs.find(d => d.type === 'Smartphone' && !d.is_restricted);
      if (phone) { device = phone.id; try { localStorage.setItem('rt.phone', phone.id); } catch (e) {} }
      else if (remembered) device = remembered;          // tenta acordar o iPhone lembrado
      else return {ok: false, reason: 'no_phone'};
    }
    const body = id ? {context_uri: 'spotify:playlist:' + id, ...(uri ? {offset: {uri}} : {})} : {uris: [uri]};
    let {st} = await sp('PUT', '/me/player/play', body, device ? {device_id: device} : undefined);
    if (st === 404 && !device) {
      const {js} = await sp('GET', '/me/player/devices'); const devs = js.devices || [];
      if (!devs.length) return {ok: false, reason: 'no_device'};
      ({st} = await sp('PUT', '/me/player/play', body, {device_id: (devs.find(d => d.type === 'Smartphone') || devs[0]).id}));
    }
    if ([200, 202, 204].includes(st)) return {ok: true};
    if (st === 404 && prefer === 'phone') return {ok: false, reason: 'no_phone'};
    return {ok: false, reason: st === 403 ? 'premium' : st === 401 ? 'login' : 'error'};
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
