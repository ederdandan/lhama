/* ============================================================================
   motor-salas-p2p — room-net.js
   Biblioteca standalone de salas P2P para jogos web (sem build, sem
   dependências além do PeerJS, carregado por <script>).

   Uso:
     <script src="https://unpkg.com/peerjs@1.5.4/dist/peerjs.min.js"></script>
     <script src="room-net.js"></script>
     <script>
       const net = RoomNet.create({ prefix: 'bw:', peerPrefix: 'battle-wordle-',
         getProfile: () => ({ name: 'Luna', icon: '🌙' }),
         getState: () => sharedState,
         applyState: (state, meta) => { sharedState = state; render(); },
         onLobby: (lobby) => renderLobby(lobby),
         onStart: (state, meta) => startGameUI(state),
         onState: (state, meta) => render(),
         onMemberJoined: (m) => toast(m.name + ' entrou'),
         onMemberLeft: (m, info) => toast(m.name + ' saiu'),
         onHostChanged: (info) => toast(info.isHost ? 'Você é o anfitrião' : 'Novo anfitrião'),
         onError: (err) => toast(err.message),
       });
       const code = await net.createRoom();   // '7K2P'
       await net.joinRoom('7K2P');
     </script>

   A biblioteca NÃO sabe nada do jogo: o estado compartilhado é um objeto
   JSON qualquer, fornecido pelo jogo via getState()/applyState(). A
   biblioteca só transporta, versiona, ressincroniza e gerencia membros.
   O anfitrião é a única autoridade: ele escolhe/aprova o estado e o
   difunde; os convidados mandam progresso para ele, que repassa.

   Mecânica (adaptada do jogo Ludo, reescrita aqui):
   - código de sala de 4 caracteres, alfabeto sem 0/O/1/I/L;
   - identidade estável por aparelho (pid) + token por sala, com REJOIN;
   - sala salva em localStorage; recarregar reabre a sala;
   - heartbeat PING/PONG (5s) com assinatura do estado + SYNC_REQUEST;
   - STATE versionado, mensagens numa fila ordenada, progresso velho ignorado;
   - queda do anfitrião: sucessor assume com epoch+1 (peerId ...-h1);
   - saída graciosa (HOST_LEFT) com sucessor nomeado;
   - convidado que cai vira "offline" (o jogo pode pôr um bot-proxy no
     lugar) e retoma o lugar com REJOIN;
   - lobby com Pronto, espectador quando cheia/em andamento, link ?room=.

   Futuro repo: https://github.com/ederdandan/motor-salas-p2p
   ============================================================================ */
(function (root, factory) {
  if (typeof module !== 'undefined' && module.exports) module.exports = factory(root);
  else root.RoomNet = factory(root);
})(typeof self !== 'undefined' ? self : this, function (root) {
'use strict';

var DEFAULT_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
var DEFAULT_ICE = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:global.stun.twilio.com:3478' },
];
var PEERJS_URL = 'https://unpkg.com/peerjs@1.5.4/dist/peerjs.min.js';
var PEERJS_FALLBACK = 'https://cdn.jsdelivr.net/npm/peerjs@1.5.4/dist/peerjs.min.js';
var MAX_JOIN_EPOCH = 3;

function clone(o) { return o == null ? o : JSON.parse(JSON.stringify(o)); }
function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

function makeRandomId(n) {
  n = n || 16;
  var bytes = new Uint8Array(n);
  try {
    if (root.crypto && root.crypto.getRandomValues) root.crypto.getRandomValues(bytes);
    else throw new Error('no-crypto');
  } catch (e) {
    for (var i = 0; i < n; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  var out = '';
  for (var j = 0; j < bytes.length; j++) out += bytes[j].toString(16).padStart(2, '0');
  return out;
}

async function sha256hex(text) {
  try {
    var d = await root.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return Array.from(new Uint8Array(d)).map(function (x) { return x.toString(16).padStart(2, '0'); }).join('');
  } catch (e) { return null; }
}

function loadScript(src) {
  return new Promise(function (res, rej) {
    var el = document.createElement('script');
    el.src = src;
    el.onload = res;
    el.onerror = function () { rej(new Error('Falha ao carregar ' + src)); };
    document.head.appendChild(el);
  });
}

function makeCode(alphabet) {
  var c = '';
  for (var i = 0; i < 4; i++) c += alphabet[Math.floor(Math.random() * alphabet.length)];
  return c;
}

function normalizeCode(raw) {
  if (!raw) return '';
  var toks = String(raw).toUpperCase().split(/[^A-Z0-9]+/).filter(Boolean);
  if (toks[0] === 'BTL' && toks[1]) return toks[1].slice(0, 4);
  // Procura um token de 4 caracteres em qualquer posição do texto
  // ("sala 7K2P", "entra na sala 7K2P pra jogar!") — o código pode não
  // ser a primeira palavra, e pode haver texto depois dele.
  for (var i = 0; i < toks.length; i++) {
    if (toks[i].length === 4 && toks[i] !== 'SALA') return toks[i];
  }
  var s = String(raw).toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (s.indexOf('BTL') === 0) s = s.slice(3);
  if (s.length > 4) s = s.slice(-4);
  return s;
}

/* ------------------------------------------------------------------ */
/*  RoomNet                                                            */
/* ------------------------------------------------------------------ */
function RoomNet(options) {
  options = options || {};
  this.prefix = options.prefix || 'bw:';
  this.peerPrefix = options.peerPrefix || 'roomnet-';
  this.maxPlayers = options.maxPlayers || 4;
  this.alphabet = options.codeAlphabet || DEFAULT_ALPHABET;
  this.iceServers = options.iceServers || DEFAULT_ICE;
  this.PeerClass = options.Peer || null; // injeção (testes); senão, PeerJS global/carregado
  this.storage = options.storage || null; // {getItem,setItem,removeItem}; padrão: localStorage
  this.getProfile = typeof options.getProfile === 'function'
    ? options.getProfile
    : function () { return options.profile || { name: 'Jogador' }; };
  this.getState = typeof options.getState === 'function' ? options.getState : function () { return null; };
  this.applyState = typeof options.applyState === 'function' ? options.applyState : function () {};
  this.timing = Object.assign(
    { hb: 5000, drop: 20000, pong: 15000, away: 7000, migrate: 15000, awayMigrate: 8000 },
    options.timing || {});

  this._handlers = {};
  // Nome da opção -> nome do evento emitido. (Antes, 'onMemberJoined'
  // virava 'memberjoined' e nunca casava com o 'member-joined' emitido —
  // os callbacks de entrada/saída/troca de anfitrião nunca disparavam.)
  var cb = { onLobby: 'lobby', onStart: 'start', onState: 'state',
    onMemberJoined: 'member-joined', onMemberLeft: 'member-left',
    onHostChanged: 'host-changed', onReconnecting: 'reconnecting',
    onError: 'error', onEvent: 'event' };
  for (var cbName in cb) {
    if (typeof options[cbName] === 'function') this.on(cb[cbName], options[cbName]);
  }

  this.role = null;          // 'host' | 'client' | null
  this.peer = null;
  this.conns = new Map();    // host: conn -> { memberId, lastSeen }
  this.hostConn = null;      // client: conexão com o anfitrião
  this.connected = false;
  this.code = null;
  this.epoch = 0;
  this.myId = null;
  this.myToken = null;
  this.spectator = false;
  this.lobby = null;         // { code, epoch, phase: 'lobby'|'game', members: [...] }
  this.phase = 'lobby';      // fase do envelope de estado ('lobby'|'game'|'finished')
  this.gameId = null;
  this.version = 0;
  this.lastState = null;     // último envelope STATE recebido (para migração)
  this.closing = false;
  this.leaving = false;
  this.crashed = false;
  this.everConnected = false;
  this.lostAt = 0;
  this.hostAwayAt = 0;
  this.hostGone = false;
  this.successorId = null;
  this.retry = 0;
  this.queued = 0;
  this.resyncAt = 0;
  this.chain = Promise.resolve();
  this.hb = null;
  this.reconnTimer = null;
  this.joinTimer = null;
  this._joinResolve = null;
  this._joinReject = null;
  this._peerLoading = false;
  this._peerWaiters = [];
  this._onVisibility = null;
  this._installVisibility();
}

/* ---------- utilidades internas ---------- */
RoomNet.prototype._store = function () {
  if (this.storage) return this.storage;
  try { return root.localStorage; } catch (e) { return null; }
};
RoomNet.prototype._sget = function (k, def) {
  var s = this._store();
  if (!s) return def;
  try { var v = s.getItem(k); return v == null ? def : JSON.parse(v); } catch (e) { return def; }
};
RoomNet.prototype._sset = function (k, v) {
  var s = this._store();
  if (!s) return;
  try { s.setItem(k, JSON.stringify(v)); } catch (e) { /* sem armazenamento */ }
};
RoomNet.prototype._sdel = function (k) {
  var s = this._store();
  if (!s) return;
  try { s.removeItem(k); } catch (e) { /* idem */ }
};
RoomNet.prototype.on = function (name, fn) {
  (this._handlers[name] = this._handlers[name] || []).push(fn);
  return this;
};
RoomNet.prototype.off = function (name, fn) {
  var list = this._handlers[name];
  if (!list) return this;
  var i = list.indexOf(fn);
  if (i >= 0) list.splice(i, 1);
  return this;
};
RoomNet.prototype._emit = function (name, data, extra) {
  var list = (this._handlers[name] || []).slice();
  for (var i = 0; i < list.length; i++) {
    try { list[i](data, extra); } catch (e) { /* callback do jogo não pode derrubar a rede */ }
  }
};
RoomNet.prototype._enqueue = function (fn) {
  var self = this;
  self.queued++;
  self.chain = self.chain.then(fn).catch(function (e) { console.error(e); })
    .finally(function () { self.queued = Math.max(0, self.queued - 1); });
};
RoomNet.prototype._sendTo = function (conn, msg) {
  try { if (conn && conn.open) conn.send(msg); } catch (e) { /* conexão caiu */ }
};
RoomNet.prototype._sendAll = function (msg, exceptConn) {
  var self = this;
  this.conns.forEach(function (_, conn) { if (conn !== exceptConn) self._sendTo(conn, msg); });
};
RoomNet.prototype._sendToHost = function (msg) { this._sendTo(this.hostConn, msg); };
RoomNet.prototype.peerIdFor = function (code, epoch) {
  return this.peerPrefix + String(code || '').toLowerCase() + (epoch ? '-h' + epoch : '');
};
RoomNet.prototype.isHost = function () { return this.role === 'host'; };
RoomNet.prototype.getCode = function () { return this.code; };
RoomNet.prototype.getMyId = function () { return this.myId; };
RoomNet.prototype.getGameId = function () { return this.gameId; };
RoomNet.prototype.getVersion = function () { return this.version; };
RoomNet.prototype.isSpectator = function () { return !!this.spectator; };
RoomNet.prototype.getLobby = function () { return this.lobby ? clone(this.lobby) : null; };
RoomNet.prototype.getMembers = function () {
  return this.lobby ? this.lobby.members.map(function (m) {
    var copy = Object.assign({}, m); delete copy.token; return copy;
  }) : [];
};
RoomNet.prototype.getMember = function (id) {
  if (!this.lobby) return null;
  return this.lobby.members.find(function (m) { return m.id === id; }) || null;
};
RoomNet.prototype.getDroppedMembers = function () {
  if (!this.lobby) return [];
  return this.lobby.members.filter(function (m) { return !m.isBot && m.connected === false; });
};
RoomNet.prototype.setTiming = function (patch) {
  Object.assign(this.timing, patch || {});
  return this;
};
RoomNet.prototype.getInviteLink = function () {
  if (!this.code) return null;
  try {
    var u = new URL(root.location.href);
    u.search = ''; u.hash = ''; u.searchParams.set('room', this.code);
    return u.toString();
  } catch (e) { return root.location.href; }
};
RoomNet.prototype.readRoomFromUrl = function () {
  try {
    var room = (new URLSearchParams(root.location.search).get('room') || '').toUpperCase();
    return normalizeCode(room).length === 4 ? normalizeCode(room) : '';
  } catch (e) { return ''; }
};
RoomNet.prototype._setRoomUrl = function (code) {
  try {
    var u = new URL(root.location.href);
    u.searchParams.set('room', code);
    root.history.replaceState(null, '', u);
  } catch (e) { /* sem URL */ }
};
RoomNet.prototype._clearRoomUrl = function () {
  try {
    var u = new URL(root.location.href);
    u.searchParams.delete('room');
    root.history.replaceState(null, '', u);
  } catch (e) { /* idem */ }
};
RoomNet.prototype._playerKey = function () {
  var k = this._sget(this.prefix + 'pid', null);
  if (typeof k !== 'string' || k.length < 16) {
    k = makeRandomId();
    this._sset(this.prefix + 'pid', k);
  }
  return k;
};
RoomNet.prototype._publicLobby = function () {
  if (!this.lobby) return null;
  return Object.assign({}, this.lobby, {
    members: this.lobby.members.map(function (m) {
      var copy = Object.assign({}, m); delete copy.token; return copy;
    }),
  });
};
RoomNet.prototype._stateSignature = function (env) {
  if (!env) return null;
  var players = env.state && env.state.players;
  var parts = [env.gameId, env.version, env.phase];
  if (Array.isArray(players)) {
    players.forEach(function (p) {
      parts.push(p.id + ':' + (p.attempts || 0) + ':' + (p.progress || 0) + ':' + (p.solved ? 1 : 0));
    });
  }
  return parts.join('|');
};
RoomNet.prototype._envelope = function (phase) {
  return {
    gameId: this.gameId,
    version: this.version,
    phase: phase || this.phase,
    state: clone(this.getState()),
  };
};
RoomNet.prototype._saveHost = function () {
  if (this.role !== 'host' || !this.lobby) return;
  this._sset(this.prefix + 'host:' + this.code, {
    lobby: this.lobby,
    envelope: this.gameId ? this._envelope() : null,
    savedAt: Date.now(),
  });
  this._sset(this.prefix + 'lastHost', this.code);
};
RoomNet.prototype._clearHostSave = function () {
  if (this.code) this._sdel(this.prefix + 'host:' + this.code);
  this._sdel(this.prefix + 'lastHost');
};
RoomNet.prototype._reset = function () {
  this.peer = null;
  this.conns = new Map();
  this.hostConn = null;
  this.role = null;
  this.connected = false;
  this.code = null;
  this.epoch = 0;
  this.myId = null;
  this.myToken = null;
  this.spectator = false;
  this.lobby = null;
  this.phase = 'lobby';
  this.gameId = null;
  this.version = 0;
  this.lastState = null;
  this.closing = false;
  this.leaving = false;
  this.crashed = false;
  this.everConnected = false;
  this.lostAt = 0;
  this.hostAwayAt = 0;
  this.hostGone = false;
  this.successorId = null;
  this.retry = 0;
  this.queued = 0;
  this.resyncAt = 0;
  this.chain = Promise.resolve();
  clearTimeout(this.joinTimer);
  clearTimeout(this.reconnTimer);
  this.joinTimer = null;
  this.reconnTimer = null;
  this._joinResolve = null;
  this._joinReject = null;
};
RoomNet.prototype._shutdown = function (delay) {
  delay = delay == null ? 400 : delay;
  this.closing = true;
  clearInterval(this.hb);
  clearTimeout(this.reconnTimer);
  var peer = this.peer;
  setTimeout(function () { try { peer && peer.destroy(); } catch (e) { /* ignore */ } }, delay);
  this.role = null;
  this.hostConn = null;
  this.conns = new Map();
  this.connected = false;
};
RoomNet.prototype._fail = function (err) {
  this._shutdown();
  this._clearRoomUrl();
  var type = err && err.type;
  var msg = 'Não foi possível conectar.';
  if (type === 'browser-incompatible') msg = 'Este navegador não suporta salas online.';
  else if (['network', 'server-error', 'socket-error', 'socket-closed'].indexOf(type) >= 0) msg = 'Sem conexão com o servidor de salas.';
  else if (type === 'peer-unavailable') msg = 'Sala não encontrada. Confira o código.';
  else if (type === 'unavailable-id') msg = 'Não foi possível reabrir a sala agora. Tente de novo em instantes.';
  else if (err && /carregar/.test(err.message || '')) msg = 'Não foi possível carregar a biblioteca de rede.';
  var rej = this._joinReject;
  this._joinResolve = null;
  this._joinReject = null;
  if (rej) rej(new Error(msg));
  this._emit('error', { type: type || 'connect', message: msg });
  this._reset();
};
RoomNet.prototype._ensurePeer = function () {
  var self = this;
  return new Promise(function (resolve, reject) {
    if (self.PeerClass) return resolve(self.PeerClass);
    if (typeof Peer !== 'undefined') return resolve(Peer);
    if (self._peerLoading) { self._peerWaiters.push(function (ok) { ok ? resolve(Peer) : reject(new Error('PeerJS não carregou')); }); return; }
    self._peerLoading = true;
    var fin = false;
    var finish = function (ok) {
      if (fin) return;
      fin = true;
      self._peerLoading = false;
      var w = self._peerWaiters.splice(0);
      w.forEach(function (f) { try { f(ok); } catch (e) { /* ignore */ } });
      ok ? resolve(Peer) : reject(new Error('PeerJS não carregou'));
    };
    if (typeof document === 'undefined') return finish(false);
    loadScript(PEERJS_URL)
      .then(function () { finish(typeof Peer !== 'undefined'); })
      .catch(function () {
        loadScript(PEERJS_FALLBACK)
          .then(function () { finish(typeof Peer !== 'undefined'); })
          .catch(function () { finish(false); });
      });
    setTimeout(function () { finish(typeof Peer !== 'undefined'); }, 8000);
  });
};
RoomNet.prototype._probePeer = function (id, ms) {
  var self = this;
  ms = ms || 6000;
  return self._ensurePeer().then(function (PeerClass) {
    return new Promise(function (resolve) {
      var peer;
      try { peer = new PeerClass({ config: { iceServers: self.iceServers } }); } catch (e) { resolve(false); return; }
      var done = function (v) {
        clearTimeout(timer);
        try { peer.destroy(); } catch (e) { /* ignore */ }
        resolve(v);
      };
      var timer = setTimeout(function () { done(false); }, ms);
      peer.on('open', function () {
        var c = peer.connect(id, { reliable: true });
        c.on('open', function () { done(true); });
      });
      peer.on('error', function () { done(false); });
    });
  }).catch(function () { return false; });
};

/* ---------- lobby ---------- */
RoomNet.prototype._lobbyChanged = function () {
  if (!this.lobby) return;
  this._sendAll({ type: 'LOBBY', payload: { lobby: this._publicLobby() } });
  this._emit('lobby', this.getLobby());
  this._saveHost();
};
RoomNet.prototype.canStart = function () {
  if (this.role !== 'host' || !this.lobby) return false;
  var seated = this.lobby.members.filter(function (m) { return !m.isBot; });
  return seated.length >= 2 && seated.every(function (m) { return m.ready && m.connected !== false; });
};
RoomNet.prototype.toggleReady = function () {
  if (this.role !== 'client' || this.spectator) return false;
  var me = this.lobby && this.lobby.members.find(function (m) { return m.id === this.myId; }.bind(this));
  if (!me) return false;
  this._sendToHost({ type: 'READY', payload: { ready: !me.ready } });
  return true;
};

/* ---------- anfitrião ---------- */
RoomNet.prototype.createRoom = async function () {
  var self = this;
  await this._ensurePeer();
  this.leaveRoom();
  return this._hostRoom(null, {});
};
RoomNet.prototype._hostRoom = async function (restore, opts) {
  var self = this;
  opts = opts || {};
  var takeover = !!opts.takeover;
  var PeerClass = await this._ensurePeer().catch(function (e) { self._fail(e); return null; });
  if (!PeerClass) return null;
  if (this.role) this._shutdown();
  this._reset();
  this.role = 'host';
  var code = restore ? restore.lobby.code : makeCode(this.alphabet);
  var epoch = restore ? (restore.lobby.epoch || 0) : 0;
  this._emit('reconnecting', { status: takeover ? 'takeover' : restore ? 'reopen' : 'create', code: code });

  if (restore && !takeover) {
    var taken = await this._probePeer(this.peerIdFor(code, epoch + 1));
    if (taken) { this._becomeClientOf(restore.lobby, epoch + 1); return code; }
  }
  if (this.closing) return null;

  var openPeer = function () {
    return new Promise(function (resolve, reject) {
      var peer;
      try { peer = new PeerClass(self.peerIdFor(code, epoch), { config: { iceServers: self.iceServers } }); }
      catch (e) { reject(e); return; }
      var opened = false;
      peer.on('open', function () { opened = true; resolve(peer); });
      peer.on('error', function (err) {
        if (!opened) { try { peer.destroy(); } catch (e) { /* ignore */ } reject(err); return; }
        if (['network', 'server-error', 'socket-error', 'socket-closed', 'disconnected'].indexOf(err.type) >= 0) {
          self._emit('reconnecting', { status: 'unstable', error: err.type });
        }
      });
    });
  };
  for (var attempt = 0; ; attempt++) {
    try { this.peer = await openPeer(); break; }
    catch (err) {
      if (this.closing) return null;
      if (err && err.type === 'unavailable-id') {
        if (takeover) { this._becomeClientOf(restore.lobby, epoch); return code; }
        if (!restore && attempt < 5) { code = makeCode(this.alphabet); continue; }
        if (restore && attempt < 10) { await wait(3000); continue; }
      }
      this._fail(err);
      return null;
    }
  }
  if (this.closing) return null;
  this.code = code;
  this.epoch = epoch;
  this.leaving = false;
  this.peer.on('connection', function (conn) { self._hostAccept(conn); });
  this.peer.on('disconnected', function () {
    if (!self.closing) { try { self.peer.reconnect(); } catch (e) { /* ignore */ } }
  });

  if (restore) {
    this.lobby = restore.lobby;
    this.lobby.members.forEach(function (m) { if (!m.isBot && !m.isHost) m.connected = false; });
    var me = this.lobby.members.find(function (m) { return m.isHost; });
    this.myId = me ? me.id : null;
    this.phase = this.lobby.phase || 'lobby';
    if (restore.envelope && this.lobby.phase === 'game') {
      this.gameId = restore.envelope.gameId;
      this.version = restore.envelope.version || 0;
      this._applyEnvelope(restore.envelope, { restored: true });
      this._sendAll({ type: 'STATE', payload: { state: this._envelope() } });
    } else {
      this.lobby.phase = 'lobby';
    }
    /* Emite 'lobby' também ao restaurar no meio da partida: sem ele o
       jogo do novo anfitrião nunca espelha os flags do lobby novo (o
       antigo continuaria 'conectado' no estado da partida e nenhum
       bot-proxy seria criado para ele). Antes só o ramo 'lobby'
       emitia; a migração no meio do jogo ficava sem o evento. */
    this._emit('lobby', this.getLobby());
  } else {
    var token = makeRandomId();
    var prof = this.getProfile() || {};
    var hostMember = {
      id: makeRandomId(8), token: token,
      tokenHash: await sha256hex(token),
      pidHash: await sha256hex(this._playerKey()),
      name: String(prof.name || 'Anfitrião').slice(0, 12),
      icon: prof.icon || '🎮', photo: prof.photo || null,
      isHost: true, isBot: false, ready: true, connected: true,
    };
    this.myId = hostMember.id;
    this.myToken = token;
    this.lobby = { code: code, epoch: 0, phase: 'lobby', members: [hostMember] };
    this.phase = 'lobby';
    this._emit('lobby', this.getLobby());
  }
  this._setRoomUrl(code);
  clearInterval(this.hb);
  var self2 = this;
  this.hb = setInterval(function () { self2._hostHeartbeat(); }, this.timing.hb);
  this._saveHost();
  return code;
};
RoomNet.prototype._hostAccept = function (conn) {
  var self = this;
  conn.on('data', function (msg) { try { self._hostHandle(conn, msg); } catch (e) { console.error(e); } });
  conn.on('close', function () { self._hostDrop(conn, false); });
  conn.on('error', function () { self._hostDrop(conn, false); });
};
RoomNet.prototype._hostHeartbeat = function () {
  var now = Date.now();
  var self = this;
  this.conns.forEach(function (info, conn) {
    if (now - info.lastSeen > self.timing.drop) self._hostDrop(conn, false);
  });
};
RoomNet.prototype._hostHandle = function (conn, msg) {
  if (!msg || typeof msg.type !== 'string') return;
  // Instância morrendo (leaveRoom/_reset já rodou, peer ainda registrado
  // por até 400 ms): ignora tudo, senão um JOIN tardio derruba o jogo
  // com lobby null.
  if (!this.lobby || this.role !== 'host') return;
  var info = this.conns.get(conn);
  if (info) info.lastSeen = Date.now();
  var p = (msg.payload && typeof msg.payload === 'object') ? msg.payload : {};
  if (msg.type === 'PING') {
    var env = this.gameId ? this._envelope() : null;
    this._sendTo(conn, { type: 'PONG', payload: { t: p.t, hostTime: Date.now(), sig: env ? this._stateSignature(env) : null } });
    return;
  }
  if (msg.type === 'JOIN' || msg.type === 'REJOIN') {
    this._hostJoin(conn, msg.type, p).catch(function (e) { console.error(e); });
    return;
  }
  if (!info) return;
  var L = this.lobby;
  var member = info.memberId ? L.members.find(function (m) { return m.id === info.memberId; }) : null;
  switch (msg.type) {
    case 'SYNC_REQUEST':
      this._sendTo(conn, { type: 'LOBBY', payload: { lobby: this._publicLobby() } });
      if (this.gameId) this._sendTo(conn, { type: 'STATE', payload: { state: this._envelope() } });
      break;
    case 'READY':
      if (member && L.phase === 'lobby') { member.ready = !!p.ready; this._lobbyChanged(); }
      break;
    case 'LEAVE':
      this._hostDrop(conn, true);
      break;
    case 'PROGRESS':
      if (member) this._handleProgress(member, p);
      break;
    case 'CUSTOM':
      this._emit('event', Object.assign({ type: p.type || 'custom' }, p.payload || {}, { from: member ? member.id : null, fromName: member ? member.name : '?' }));
      this._sendAll({ type: 'CUSTOM', payload: p }, conn);
      break;
  }
};
RoomNet.prototype._findReturningMember = async function (p) {
  var L = this.lobby;
  if (!L) return null;
  var now = Date.now();
  var self = this;
  var isFree = function (m) {
    return !m.connected || !Array.from(self.conns.values()).some(function (i) {
      return i.memberId === m.id && now - i.lastSeen < 8000;
    });
  };
  var others = L.members.filter(function (m) { return !m.isBot && m.id !== self.myId; });
  var member = null;
  if (typeof p.pid === 'string' && p.pid.length >= 16) {
    var hash = await sha256hex(p.pid);
    member = hash ? others.find(function (m) { return m.pidHash === hash; }) || null : null;
  }
  if (!member && L.phase === 'game' && this.gameId) {
    var name = String(p.name || '').trim().toLowerCase();
    var matches = name ? others.filter(function (m) { return isFree(m) && (m.name || '').toLowerCase() === name; }) : [];
    if (matches.length === 1) member = matches[0];
  }
  if (!member) return null;
  member.token = makeRandomId();
  member.tokenHash = await sha256hex(member.token);
  if (typeof p.pid === 'string') member.pidHash = await sha256hex(p.pid);
  return member;
};
RoomNet.prototype._hostJoin = async function (conn, type, p) {
  var L = this.lobby;
  if (!L) return;
  var member = null;
  if (type === 'REJOIN' && typeof p.token === 'string') {
    var others = L.members.filter(function (m) { return !m.isBot && m.id !== this.myId; }.bind(this));
    member = others.find(function (m) { return m.token && m.token === p.token; }) || null;
    if (!member) {
      var hash = await sha256hex(p.token);
      member = hash ? others.find(function (m) { return m.tokenHash === hash; }) || null : null;
      if (member) member.token = p.token;
    }
  }
  if (!member) member = await this._findReturningMember(p);
  var rejoined = !!member;
  if (!member) {
    var humans = L.members.filter(function (m) { return !m.isBot; }).length;
    if (L.phase === 'lobby' && humans < this.maxPlayers) {
      var token = makeRandomId();
      member = {
        id: makeRandomId(8), token: token,
        tokenHash: await sha256hex(token),
        pidHash: typeof p.pid === 'string' ? await sha256hex(p.pid) : null,
        name: String(p.name || '').trim().slice(0, 12) || ('Jogador ' + (humans + 1)),
        icon: p.icon || '🎮', photo: p.photo || null,
        isHost: false, isBot: false, ready: false, connected: true,
      };
      L.members.push(member);
    } else {
      this.conns.set(conn, { memberId: null, lastSeen: Date.now() });
      this._sendTo(conn, { type: 'WELCOME', payload: { id: null, token: null, spectator: true, reason: L.phase === 'lobby' ? 'ROOM_FULL' : 'IN_PROGRESS' } });
      this._sendTo(conn, { type: 'LOBBY', payload: { lobby: this._publicLobby() } });
      if (this.gameId) this._sendTo(conn, { type: 'STATE', payload: { state: this._envelope() } });
      return;
    }
  }
  var self = this;
  this.conns.forEach(function (_, c) {
    var inf = self.conns.get(c);
    if (inf && inf.memberId === member.id && c !== conn) {
      self.conns.delete(c);
      try { c.close(); } catch (e) { /* ignore */ }
    }
  });
  this.conns.set(conn, { memberId: member.id, lastSeen: Date.now() });
  member.connected = true;
  this._sendTo(conn, { type: 'WELCOME', payload: { id: member.id, token: member.token, spectator: false } });
  this._lobbyChanged();
  this._emit('member-joined', Object.assign({}, member, { token: undefined }), { rejoined: rejoined });
  if (this.gameId) this._sendTo(conn, { type: 'STATE', payload: { state: this._envelope() } });
};
RoomNet.prototype._handleProgress = function (member, p) {
  if (!this.gameId) return;
  if (p.gameId && p.gameId !== this.gameId) return;
  if (member.lastVersion != null && p.version != null && p.version < member.lastVersion) return; // progresso velho
  if (p.version != null) member.lastVersion = p.version;
  this._emit('event', { type: 'progress', member: Object.assign({}, member, { token: undefined }), data: p, version: p.version });
};
RoomNet.prototype._hostDrop = function (conn, leaving) {
  var info = this.conns.get(conn);
  if (!info) return;
  this.conns.delete(conn);
  try { conn.close(); } catch (e) { /* ignore */ }
  var L = this.lobby;
  if (!L) return;
  var member = info.memberId ? L.members.find(function (m) { return m.id === info.memberId; }) : null;
  if (!member) return;
  var self = this;
  if (Array.from(this.conns.values()).some(function (i) { return i.memberId === member.id; })) return;
  if (L.phase === 'lobby') {
    L.members = L.members.filter(function (m) { return m !== member; });
    this._lobbyChanged();
    this._emit('member-left', Object.assign({}, member, { token: undefined }), { reason: leaving ? 'left' : 'dropped', dropped: !leaving });
  } else {
    member.connected = false;
    this._lobbyChanged();
    if (this.gameId) this._sendAll({ type: 'STATE', payload: { state: this._envelope() } });
    // O jogo decide o que fazer com quem caiu (ex.: bot-proxy no lugar).
    this._emit('member-left', Object.assign({}, member, { token: undefined }), { reason: leaving ? 'left' : 'dropped', dropped: !leaving });
  }
};
RoomNet.prototype._hostLeaveGraceful = function () {
  if (this.role !== 'host' || !this.lobby) return;
  var successor = this.lobby.members.find(function (m) { return !m.isBot && !m.isHost && m.connected; });
  if (this.gameId) this._sendAll({ type: 'STATE', payload: { state: this._envelope() } });
  if (successor) this._sendAll({ type: 'HOST_LEFT', payload: { successor: successor.id } });
  else this._sendAll({ type: 'ROOM_CLOSED', payload: {} });
  this._clearHostSave();
};
RoomNet.prototype._becomeClientOf = function (lobby, epoch) {
  var me = lobby.members.find(function (m) { return m.id === this.myId; }.bind(this)) ||
    lobby.members.find(function (m) { return m.isHost; });
  this._clearHostSave();
  if (me && me.token) this._sset(this.prefix + 'session:' + lobby.code, { token: me.token, epoch: epoch });
  try { this.peer && this.peer.destroy(); } catch (e) { /* ignore */ }
  this.peer = null;
  this.role = null;
  this.conns = new Map();
  this.hostConn = null;
  this.leaving = false;
  this._emit('reconnecting', { status: 'become-client', code: lobby.code });
  // O join é fire-and-forget: se falhar, _fail já emite 'error' para o
  // jogo; o catch aqui só evita rejeição sem handler (que derrubaria
  // um teste Node e poluiria o console no navegador).
  this.joinRoom(lobby.code, epoch).catch(function () {});
};
RoomNet.prototype._promoteToHost = function () {
  var lobby = clone(this.lobby);
  var env = this.lastState ? clone(this.lastState) : null;
  lobby.epoch = (lobby.epoch || 0) + 1;
  var self = this;
  lobby.members.forEach(function (m) {
    if (m.isHost) { m.isHost = false; m.connected = false; }
    if (m.id === self.myId) { m.isHost = true; m.token = self.myToken; m.ready = true; m.connected = true; }
  });
  var inGame = lobby.phase === 'game' && env && env.phase !== 'finished';
  this._sdel(this.prefix + 'session:' + lobby.code);
  var reason = this.hostGone ? 'host-left' : 'host-lost';
  /* 'host-changed' só depois que _hostRoom instalar o novo papel e o
     novo lobby: antes disso isHost() ainda é false e getLobby() devolve
     o lobby velho de cliente, e o jogo espelharia flags erradas (ex.:
     o anfitrião caído continuaria 'conectado' no estado da partida). */
  this._hostRoom({ lobby: lobby, envelope: inGame ? env : null }, { takeover: true }).then(function (code) {
    if (code && self.role === 'host') self._emit('host-changed', { isHost: true, reason: reason, successorId: self.myId });
  }).catch(function () { /* _hostRoom já trata o erro por dentro (_fail/'error') */ });
};

/* ---------- convidado ---------- */
RoomNet.prototype.joinRoom = async function (code, epoch) {
  var self = this;
  code = normalizeCode(code);
  if (code.length !== 4) throw new Error('O código tem 4 caracteres.');
  await this._ensurePeer();
  this.leaveRoom();
  this._reset();
  this.role = 'client';
  this.code = code;
  this.leaving = false;
  var session = this._sget(this.prefix + 'session:' + code, null) || {};
  this.myToken = session.token || null;
  this.epoch = epoch != null ? epoch : (session.epoch || 0);
  this._setRoomUrl(code);
  this._emit('reconnecting', { status: 'connecting', code: code });
  this._clientConnect();
  clearInterval(this.hb);
  var self2 = this;
  this.hb = setInterval(function () { self2._clientHeartbeat(); }, this.timing.hb);
  return new Promise(function (resolve, reject) {
    self._joinResolve = resolve;
    self._joinReject = reject;
    self.joinTimer = setTimeout(function () {
      if (self._joinReject) { self._joinReject(new Error('Tempo esgotado ao conectar na sala.')); self._joinResolve = null; self._joinReject = null; }
    }, 15000);
  });
};
RoomNet.prototype._clientConnect = function () {
  var self = this;
  if (this.closing || this.role !== 'client') return;
  this.reconnTimer = null;
  if (this.everConnected && this.lostAt && this.lobby && !this.spectator) {
    var lostFor = Date.now() - this.lostAt;
    var successors = this.lobby.members.filter(function (m) { return !m.isBot && !m.isHost && m.connected; });
    var rank = successors.findIndex(function (m) { return m.id === self.myId; });
    var step = this.hostAwayAt ? this.timing.awayMigrate : this.timing.migrate;
    if (rank >= 0 && lostFor > step * (rank + 1)) { this._promoteToHost(); return; }
  }
  var target = (this.hostGone || (this.lostAt && this.retry % 2 === 1)) ? this.epoch + 1 : this.epoch;
  try { this.peer && this.peer.destroy(); } catch (e) { /* ignore */ }
  var PeerClass = this.PeerClass || (typeof Peer !== 'undefined' ? Peer : null);
  if (!PeerClass) { this._fail(new Error('PeerJS não carregou')); return; }
  var peer;
  try { peer = new PeerClass({ config: { iceServers: this.iceServers } }); }
  catch (e) { this._fail(e); return; }
  this.peer = peer;
  peer.on('open', function () {
    if (self.peer !== peer) return;
    var conn = peer.connect(self.peerIdFor(self.code, target), { reliable: true });
    self.hostConn = conn;
    var timeout = setTimeout(function () {
      if (self.hostConn === conn && !conn.open) self._clientLost();
    }, 12000);
    conn.on('open', function () {
      clearTimeout(timeout);
      self.connected = true;
      self.lastPong = Date.now();
      self.retry = 0;
      self.lostAt = 0;
      self.hostAwayAt = 0;
      self.hostGone = false;
      self.successorId = null;
      self.epoch = target;
      var prof = self.getProfile() || {};
      var who = {
        name: String(prof.name || 'Você').slice(0, 12),
        icon: prof.icon || '🎮', photo: prof.photo || null,
        pid: self._playerKey(),
      };
      self._sendToHost(self.myToken
        ? { type: 'REJOIN', payload: Object.assign({ token: self.myToken }, who) }
        : { type: 'JOIN', payload: who });
      self._sendToHost({ type: 'PING', payload: { t: Date.now() } });
    });
    conn.on('data', function (m) { self._clientHandle(m); });
    conn.on('close', function () { if (self.hostConn === conn) self._clientLost(); });
    conn.on('error', function (err) { if (self.hostConn === conn) self._clientLost(err && err.type); });
  });
  peer.on('error', function (err) {
    if (self.peer !== peer) return;
    if (!self.everConnected && err.type === 'browser-incompatible') { self._fail(err); return; }
    // O resto (inclusive 'peer-unavailable') passa por _clientLost, que
    // conta a tentativa e decide o próximo epoch — um só caminho, para
    // o erro do peer e o da conexão não somarem dois avanços de epoch.
    self._clientLost(err && err.type);
  });
};
RoomNet.prototype._clientLost = function (errType) {
  if (this.closing || this.role !== 'client' || this.reconnTimer) return;
  this.connected = false;
  this.hostConn = null;
  if (this.everConnected && !this.lostAt) this.lostAt = Date.now();
  if (this.everConnected) this._emit('reconnecting', { status: 'lost', attempt: this.retry + 1 });
  if (this.hostGone && this.successorId === this.myId && !this.spectator) return;
  this.retry++;
  if (!this.everConnected && this.retry > 3) { this._fail({ type: 'peer-unavailable' }); return; }
  // Nunca conectou e a sala não está neste epoch (o anfitrião migrou e
  // o peer agora é -h1, -h2...): tenta o próximo epoch. Só para
  // 'peer-unavailable' — erro de rede ou timeout tenta o mesmo epoch.
  if (!this.everConnected && errType === 'peer-unavailable' && this.epoch < MAX_JOIN_EPOCH) this.epoch++;
  var self = this;
  this.reconnTimer = setTimeout(function () { self._clientConnect(); }, Math.min(1000 * this.retry, 5000));
};
RoomNet.prototype._clientHeartbeat = function () {
  if (this.role !== 'client' || !this.connected) return;
  if (Date.now() - this.lastPong > (this.hostAwayAt ? this.timing.away : this.timing.pong)) {
    try { this.hostConn && this.hostConn.close(); } catch (e) { /* ignore */ }
    this._clientLost();
    return;
  }
  this._sendToHost({ type: 'PING', payload: { t: Date.now() } });
};
RoomNet.prototype._clientHandle = function (msg) {
  if (!msg || typeof msg.type !== 'string') return;
  var p = msg.payload || {};
  var self = this;
  if (msg.type === 'WELCOME') {
    this.everConnected = true;
    this.spectator = !!p.spectator;
    this.myId = p.id;
    if (p.token) {
      this.myToken = p.token;
      this._sset(this.prefix + 'session:' + this.code, { token: p.token, epoch: this.epoch });
    }
    clearTimeout(this.joinTimer);
    var res = this._joinResolve;
    this._joinResolve = null;
    this._joinReject = null;
    if (res) res({ spectator: this.spectator, reason: p.reason || null });
    return;
  }
  if (msg.type === 'PONG') {
    var now = Date.now();
    this.lastPong = now;
    if (p.sig && this.gameId && this.queued === 0 &&
      this._stateSignature(this._envelope()) !== p.sig && now - this.resyncAt > 3000) {
      this.resyncAt = now;
      this._sendToHost({ type: 'SYNC_REQUEST', payload: {} });
    }
    return;
  }
  this._enqueue(function () {
    switch (msg.type) {
      case 'LOBBY':
        self.lobby = p.lobby;
        self.epoch = p.lobby.epoch || 0;
        if (self.myToken) self._sset(self.prefix + 'session:' + self.code, { token: self.myToken, epoch: self.epoch });
        self._emit('lobby', self.getLobby());
        break;
      case 'STATE':
        self._applyEnvelope(p.state, {});
        break;
      case 'CUSTOM':
        self._emit('event', Object.assign({ type: p.type || 'custom' }, p.payload || {}, { from: p.from || null }));
        break;
      case 'HOST_LEFT':
        self.hostGone = true;
        self.successorId = p.successor || null;
        if (self.role !== 'client') break;
        if (self.successorId === self.myId && !self.spectator) { self._promoteToHost(); break; }
        var c = self.hostConn;
        self._clientLost();
        try { c && c.close(); } catch (e) { /* ignore */ }
        break;
      case 'HOST_AWAY':
        self.hostAwayAt = Date.now();
        break;
      case 'HOST_BACK':
        self.hostAwayAt = 0;
        break;
      case 'ROOM_CLOSED':
        self._shutdown();
        self._clearRoomUrl();
        self._sdel(self.prefix + 'session:' + self.code);
        self._emit('error', { type: 'room-closed', message: 'O anfitrião encerrou a sala.' });
        self._reset();
        break;
      case 'ERROR':
        self._emit('error', { type: 'room', message: p.msg || 'Erro na sala.' });
        break;
    }
  });
};
RoomNet.prototype._applyEnvelope = function (env, opts) {
  if (!env) return;
  opts = opts || {};
  this.lastState = clone(env);
  if (env.phase === 'lobby') {
    this.phase = 'lobby';
    this.gameId = null;
    this.version = 0;
    this._emit('lobby', this.getLobby());
    return;
  }
  if (this.gameId && env.gameId === this.gameId) {
    if (env.version < this.version) return; // STATE velho: ignora
    this.version = env.version;
    this.phase = env.phase;
    this.applyState(clone(env.state), { gameId: env.gameId, version: env.version, phase: env.phase });
    this._emit('state', clone(env.state), { gameId: env.gameId, version: env.version, phase: env.phase });
    return;
  }
  // Partida nova (ou retomada com outro gameId)
  this.gameId = env.gameId;
  this.version = env.version || 0;
  this.phase = env.phase;
  this.applyState(clone(env.state), { gameId: env.gameId, version: env.version, phase: env.phase });
  this._emit('start', clone(env.state), { gameId: env.gameId, version: env.version, phase: env.phase });
};

/* ---------- ações do jogo ---------- */
RoomNet.prototype.startMatch = function (initialState) {
  if (this.role !== 'host' || !this.lobby) return null;
  this.gameId = makeRandomId(6);
  this.version = 0;
  this.phase = 'game';
  this.lobby.phase = 'game';
  var meta = { gameId: this.gameId, version: 0, phase: 'game' };
  if (initialState !== undefined) this.applyState(clone(initialState), meta);
  this._lobbyChanged();
  this._sendAll({ type: 'STATE', payload: { state: this._envelope() } });
  this._saveHost();
  this._emit('start', clone(this.getState()), meta);
  return meta;
};
RoomNet.prototype.publishState = function (phase) {
  if (this.role !== 'host' || !this.gameId) return false;
  if (phase) this.phase = phase;
  this.version++;
  this._sendAll({ type: 'STATE', payload: { state: this._envelope() } });
  this._saveHost();
  return true;
};
RoomNet.prototype.finishMatch = function () {
  return this.publishState('finished');
};
RoomNet.prototype.endMatch = function () {
  if (this.role !== 'host' || !this.lobby) return false;
  this.phase = 'lobby';
  this.gameId = null;
  this.version = 0;
  this.lobby.phase = 'lobby';
  this.lobby.members.forEach(function (m) { m.ready = m.isHost || m.isBot; });
  this._lobbyChanged();
  return true;
};
RoomNet.prototype.sendProgress = function (data) {
  if (!this.gameId) return false;
  var payload = Object.assign({}, data || {}, { gameId: this.gameId, version: this.version });
  if (this.role === 'host') {
    var me = this.getMember(this.myId);
    this._handleProgress(me || { id: this.myId, name: (this.getProfile() || {}).name || 'Você' }, payload);
    return true;
  }
  if (this.role !== 'client') return false;
  this._sendToHost({ type: 'PROGRESS', payload: payload });
  return true;
};
RoomNet.prototype.sendCustom = function (type, payload) {
  var msg = { type: 'CUSTOM', payload: { type: type, payload: payload || {}, from: this.myId } };
  if (this.role === 'host') {
    this._emit('event', Object.assign({ type: type }, payload || {}, { from: this.myId }));
    this._sendAll(msg);
    return true;
  }
  if (this.role !== 'client') return false;
  this._sendToHost(msg);
  return true;
};
RoomNet.prototype.requestSync = function () {
  if (this.role !== 'client') return false;
  this._sendToHost({ type: 'SYNC_REQUEST', payload: {} });
  return true;
};

/* ---------- sair / retomar / destruir ---------- */
RoomNet.prototype.leaveRoom = function () {
  if (!this.peer && !this.role) return;
  this.leaving = true;
  clearTimeout(this.joinTimer);
  if (this.role === 'host') this._hostLeaveGraceful();
  else if (this.role === 'client') {
    try { this._sendToHost({ type: 'LEAVE', payload: {} }); } catch (e) { /* ignore */ }
    if (this.code) this._sdel(this.prefix + 'session:' + this.code);
  }
  this._shutdown(400);
  this._reset();
  this._clearRoomUrl();
};
RoomNet.prototype.crash = function () {
  // Simula o app sendo morto (sem HOST_LEFT, sem ROOM_CLOSED): o outro
  // lado só percebe pelo heartbeat. Útil para testes e para a demo.
  clearInterval(this.hb);
  clearTimeout(this.reconnTimer);
  try { this.peer && this.peer.destroy(); } catch (e) { /* ignore */ }
  this.peer = null;
  this.hostConn = null;
  this.conns = new Map();
  this.connected = false;
  this.crashed = true;
  this.closing = true;
};
RoomNet.prototype.resumeSavedRoom = async function () {
  var code = this._sget(this.prefix + 'lastHost', null);
  if (!code) return false;
  var save = this._sget(this.prefix + 'host:' + code, null);
  if (!save || !save.lobby) return false;
  await this._ensurePeer();
  await this._hostRoom(save, {});
  return this.role === 'host' || this.role === 'client';
};
RoomNet.prototype.destroy = function () {
  this._shutdown(0);
  this._reset();
  if (this._onVisibility && typeof document !== 'undefined') {
    document.removeEventListener('visibilitychange', this._onVisibility);
    this._onVisibility = null;
  }
};
RoomNet.prototype._installVisibility = function () {
  var self = this;
  if (typeof document === 'undefined' || !document.addEventListener) return;
  this._onVisibility = function () {
    if (document.visibilityState !== 'visible') {
      if (self.role === 'host' && self.lobby) {
        self._sendAll({ type: 'HOST_AWAY', payload: {} });
        self._saveHost();
      }
      return;
    }
    if (self.role === 'host' && self.lobby) {
      self._probePeer(self.peerIdFor(self.code, (self.epoch || 0) + 1), 4000).then(function (ok) {
        if (ok && self.role === 'host') { self._becomeClientOf(self.lobby, (self.epoch || 0) + 1); return; }
        if (self.role === 'host') {
          self._sendAll({ type: 'HOST_BACK', payload: {} });
          if (self.gameId) self._sendAll({ type: 'STATE', payload: { state: self._envelope() } });
        }
      });
      return;
    }
    if (self.role !== 'client') return;
    if (self.connected) self._sendToHost({ type: 'SYNC_REQUEST', payload: {} });
    else { clearTimeout(self.reconnTimer); self.reconnTimer = null; self._clientConnect(); }
  };
  document.addEventListener('visibilitychange', this._onVisibility);
};

/* ---------- fábrica ---------- */
function create(options) { return new RoomNet(options); }

return {
  create: create,
  RoomNet: RoomNet,
  makeCode: makeCode,
  normalizeCode: normalizeCode,
  VERSION: '0.1.2',
};
});
