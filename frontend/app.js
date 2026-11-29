(function () {
  "use strict";

  var STORAGE_GAME = "dixit_game_id";
  var STORAGE_PLAYER = "dixit_player_id";
  var STORAGE_TOKEN = "dixit_recovery_token";

  var WS_CONNECTING = 0;
  var WS_OPEN = 1;
  var WS_CLOSING = 2;
  var WS_CLOSED = 3;

  // How often the client heartbeat fires. Must stay comfortably below
  // HEARTBEAT_TIMEOUT_S (45s) on the server.
  var PING_INTERVAL_MS = 15000;

  var state = {
    game: null,
    gameId: null,
    playerId: null,
    recoveryToken: null,
    reconnecting: false, // true between ws.onopen and first game_state
    ws: null,
    newRoomCode: null,
    newQrCode: null,       // base64 PNG data URI returned by /create_game
    _pendingJoinId: null,  // game_id extracted from /join/{id} deep-link URL
    rejoinInfo: null,      // host-only: {nick, qr, url, expiresAt} of the last rejoin QR
    hostMenuId: null,      // host-only: id of the player whose ⋮ action list is open
    _qrStream: null,       // active MediaStream while QR scanner is open
    reconnectTimer: null,
    pingTimer: null,
  };

  // Transient UI-only vote state — never serialised or sent over the wire.
  // pendingVote: null = idle; number[] = cards being staged in the grid.
  // previewReady: true when the player has confirmed their grid selection and
  //   we should render VOTE_PREVIEW rather than the grid.
  var pendingVote = null;
  var previewReady = false;
  var voteNumbersHidden = true;
  var lastBannerScreen = null;

  function resetPendingVote() {
    pendingVote = null;
    previewReady = false;
    voteNumbersHidden = true;
  }

  // Ogni cambio di schermata riparte con i numeri nascosti.
  function syncBannerScreen(screenId) {
    if (lastBannerScreen !== screenId) {
      lastBannerScreen = screenId;
      voteNumbersHidden = true;
    }
  }

  // Banner della carta giocata, nascosta di default, con occhio opzionale.
  function declaredCardBanner(card, label, screenId, withToggle) {
    syncBannerScreen(screenId);
    if (card == null) return "";
    var num = voteNumbersHidden ? "••" : escapeHtml(String(card));
    var eye = "";
    if (withToggle) {
      eye = '<button type="button" id="btn-toggle-card" title="' +
        (voteNumbersHidden ? "Show numbers" : "Hide numbers") + '" ' +
        'style="background:none;border:none;cursor:pointer;font-size:1.1rem;padding:0;margin-left:0.5rem;line-height:1;vertical-align:middle">' +
        (voteNumbersHidden ? "&#128584;" : "&#128065;") + "</button>";
    }
    return '<div class="declared-card-banner">' +
      '<div class="card-number">' + num + eye + '</div>' +
      '<div class="card-label">' + label + '</div></div>';
  }

  function bindCardToggle() {
    var btn = document.getElementById("btn-toggle-card");
    if (btn) {
      btn.onclick = function() {
        voteNumbersHidden = !voteNumbersHidden;
        render();
      };
    }
  }

  function $(id) {
    return document.getElementById(id);
  }

  function showError(msg) {
    var el = $("error");
    if (!msg) {
      el.textContent = "";
      el.classList.add("hidden");
      return;
    }
    el.textContent = msg;
    el.classList.remove("hidden");
  }

  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function phaseIs(expected) {
    return !!(state.game && state.game.phase === expected);
  }

  function api(path, body) {
    return fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    }).then(function (res) {
      return res.json().then(function (data) {
        if (!res.ok) {
          var d = data.detail;
          throw new Error(typeof d === "string" ? d : JSON.stringify(d));
        }
        return data;
      });
    });
  }

  // My role in a game snapshot: "host" | "cohost" | "player" | null (no game).
  function roleIn(game) {
    if (!game || !state.playerId) return null;
    if (game.host_id === state.playerId) return "host";
    if ((game.cohost_ids || []).indexOf(state.playerId) !== -1) return "cohost";
    return "player";
  }

  function notifyRoleChange(prev, next) {
    if (!prev || !next || prev === next || state.leaving) return;
    var msg = null;
    if (next === "host") msg = "Ora sei l'host della partita.";
    else if (prev === "host" && next === "cohost") msg = "L'host è tornato: ora sei co-host.";
    else if (prev === "host") msg = "Non sei più l'host della partita.";
    else if (next === "cohost") msg = "Sei stato nominato co-host.";
    if (msg) {
      try { window.alert(msg); } catch (e) {}
    }
  }

  function applyServerGame(msg) {
    if (msg.event === "error") {
      // The server rejects a bad recovery_token with detail "recovery_failed"
      // and immediately closes the socket. Clear the stored session so the
      // join screen can be shown.
      if (msg.detail === "recovery_failed") {
        clearSession();
        showError("Your previous session could not be restored. Please re-join.");
        render();
        return;
      }
      showError(msg.detail || "Error");
      return;
    }
    if (msg.event === "pong") {
      // Server-only liveness signal, nothing to render.
      return;
    }
    if (msg.event === "game_error") {
      // Server has already reset the relevant state (e.g. PLAY_CARDS round on
      // duplicate cards). Render the new state, then surface the error to the
      // user as a popup so it can't be missed.
      if (msg.game) state.game = msg.game;
      showError("");
      render();
      try {
        window.alert(msg.message || "An error occurred. The round has been reset.");
      } catch (e) {}
      return;
    }
    if (msg.game) {
      // The host removed this player: drop the local session.
      if (
        state.playerId &&
        !state.leaving &&
        msg.game.players &&
        !msg.game.players.some(function (p) { return p.id === state.playerId; })
      ) {
        clearSession();
        showError("Sei stato rimosso dalla partita dall'host.");
        render();
        return;
      }
      var prevRole = roleIn(state.game);
      state.game = msg.game;
      state.reconnecting = false;
      showError("");
      render();
      notifyRoleChange(prevRole, roleIn(state.game));
    }
  }

  function saveSession() {
    if (state.gameId && state.playerId && state.recoveryToken) {
      localStorage.setItem(STORAGE_GAME, state.gameId);
      localStorage.setItem(STORAGE_PLAYER, state.playerId);
      localStorage.setItem(STORAGE_TOKEN, state.recoveryToken);
    }
  }

  function clearSession() {
    if (state.reconnectTimer) {
      clearTimeout(state.reconnectTimer);
      state.reconnectTimer = null;
    }
    if (state.pingTimer) {
      clearInterval(state.pingTimer);
      state.pingTimer = null;
    }
    localStorage.removeItem(STORAGE_GAME);
    localStorage.removeItem(STORAGE_PLAYER);
    localStorage.removeItem(STORAGE_TOKEN);
    state.gameId = null;
    state.playerId = null;
    state.recoveryToken = null;
    state.game = null;
    state.reconnecting = false;
    if (state.ws) {
      try {
        state.ws.close();
      } catch (e) {}
      state.ws = null;
    }
  }

  // True for the host AND the co-host: both can advance the game, skip and
  // remove players. Start game / narrator ordering use isMainHost().
  function isHost() {
    return !!(
      state.game &&
      (state.playerId === state.game.host_id ||
        (state.game.cohost_ids || []).indexOf(state.playerId) !== -1)
    );
  }

  function isMainHost() {
    return !!(state.game && state.playerId === state.game.host_id);
  }

  function me() {
    if (!state.game || !state.playerId) return null;
    return state.game.players.find(function (p) {
      return p.id === state.playerId;
    });
  }

  // Return the available_actions array sent by the backend.
  // Never empty: the backend always sends at least [] so the frontend
  // never needs to infer which actions are legal.
  function actions() {
    return (state.game && state.game.available_actions) || [];
  }

  // Card bounds from the backend; fallback only for the instant before
  // the first game_state arrives.
  function cardRange() {
    return (state.game && state.game.card_range) || { min: 1, max: 84 };
  }

  function startPings() {
    if (state.pingTimer) clearInterval(state.pingTimer);
    state.pingTimer = setInterval(function () {
      if (
        !state.ws ||
        state.ws.readyState !== WS_OPEN ||
        !state.playerId
      ) {
        return;
      }
      try {
        state.ws.send(
          JSON.stringify({ event: "ping", data: { player_id: state.playerId } })
        );
      } catch (e) {}
    }, PING_INTERVAL_MS);
  }

  function connectWs() {
    if (!state.gameId) return;
    if (
      state.ws &&
      (state.ws.readyState === WS_CONNECTING || state.ws.readyState === WS_OPEN)
    ) {
      return;
    }
    if (state.ws) {
      try {
        state.ws.close();
      } catch (e) {}
      state.ws = null;
    }

    var proto = location.protocol === "https:" ? "wss" : "ws";
    var url = proto + "://" + location.host + "/ws/" + encodeURIComponent(state.gameId);
    var ws = new WebSocket(url);
    state.ws = ws;

    ws.onopen = function () {
      try {
        // If we have a recovery_token, attempt reconnect first. The server
        // answers with a full game_state on success, or "recovery_failed" +
        // close(1008) on mismatch. If we don't have a token we fall back to
        // the passive join_room event (works for already-joined sessions
        // from older clients).
        if (state.playerId && state.recoveryToken) {
          state.reconnecting = true;
          ws.send(
            JSON.stringify({
              event: "reconnect",
              data: {
                player_id: state.playerId,
                recovery_token: state.recoveryToken,
              },
            })
          );
        } else {
          ws.send(JSON.stringify({ event: "join_room", data: {} }));
        }
      } catch (e) {}
      startPings();
    };

    ws.onmessage = function (ev) {
      try {
        applyServerGame(JSON.parse(ev.data));
      } catch (e) {
        showError("Bad message from server");
      }
    };

    ws.onclose = function () {
      if (state.ws === ws) {
        state.ws = null;
      }
      if (state.pingTimer) {
        clearInterval(state.pingTimer);
        state.pingTimer = null;
      }
      if (!state.gameId || !state.playerId) return;
      if (state.reconnectTimer) {
        clearTimeout(state.reconnectTimer);
      }
      state.reconnectTimer = setTimeout(function () {
        state.reconnectTimer = null;
        if (state.gameId && state.playerId) {
          connectWs();
          render();
        }
      }, 2000);
    };
  }

  function renderPhasePill() {
    var pill = $("phase-pill");
    if (!state.game) {
      pill.classList.add("hidden");
      return;
    }
    var phaseText = state.game.phase.replace(/_/g, " ");
    // Show submission step for TURN_SUBMISSION phase
    if (state.game.phase === "TURN_SUBMISSION" && state.game.submission_step) {
      phaseText = state.game.submission_step === "declaration"
        ? "TURN: DECLARE CARD"
        : "TURN: VOTE";
    }
    pill.textContent = phaseText;
    pill.classList.remove("hidden");
  }

  function renderRoomId() {
    var el = $("room-id");
    if (!state.gameId) {
      el.classList.add("hidden");
      return;
    }
    el.textContent = "Stanza " + state.gameId;
    el.classList.remove("hidden");
  }

  // ---------------------------------------------------------------------------
  // QR scanner helpers
  // ---------------------------------------------------------------------------

  function _stopQrStream() {
    if (state._qrStream) {
      state._qrStream.getTracks().forEach(function (t) { t.stop(); });
      state._qrStream = null;
    }
    var vid = $("qr-video");
    if (vid) { vid.srcObject = null; vid.style.display = "none"; }
  }

  function startQrScan(onResult) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      showError("Camera access not supported in this browser.");
      return;
    }
    // Show the video element inside the panel (positioned in the page flow)
    var scanPanel = $("qr-scan-panel");
    if (scanPanel) { scanPanel.style.display = ""; }
    navigator.mediaDevices
      .getUserMedia({ video: { facingMode: "environment" } })
      .then(function (stream) {
        state._qrStream = stream;
        var vid = $("qr-video");
        var canvas = $("qr-canvas");
        vid.srcObject = stream;
        vid.style.display = "block";
        vid.setAttribute("playsinline", true);
        vid.play();

        var ctx = canvas.getContext("2d");
        var scanning = true;

        function tick() {
          if (!scanning) return;
          if (vid.readyState === vid.HAVE_ENOUGH_DATA) {
            canvas.width = vid.videoWidth;
            canvas.height = vid.videoHeight;
            ctx.drawImage(vid, 0, 0, canvas.width, canvas.height);
            var imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
            var code = window.jsQR && window.jsQR(imageData.data, imageData.width, imageData.height, {
              inversionAttempts: "dontInvert",
            });
            if (code) {
              scanning = false;
              _stopQrStream();
              onResult(code.data);
              return;
            }
          }
          requestAnimationFrame(tick);
        }
        requestAnimationFrame(tick);
      })
      .catch(function (err) {
        _stopQrStream();
        showError("Camera error: " + err.message);
      });
  }

  // ---------------------------------------------------------------------------
  // Create screen (host enters nickname before creating a game)
  // ---------------------------------------------------------------------------

  var _rulesetOptions = [
    { value: 'standard',  label: 'Standard',  desc: 'Regole classiche Dixit' },
    { value: 'casual',    label: 'Casual',     desc: 'Più permissivo, per principianti' },
    { value: 'high_risk', label: 'High Risk',  desc: 'Premi alti, penalità severe' },
    { value: 'odyssey',   label: 'Odyssey',    desc: 'Vota 1 o 2 carte, premi diversi' },
  ];

  function renderCreate() {
    var rulesetRadios = _rulesetOptions.map(function(opt) {
      var checked = opt.value === 'standard' ? ' checked' : '';
      return (
        '<label style="display:flex;align-items:flex-start;gap:0.5rem;margin-bottom:0.4rem;cursor:pointer">' +
        '<input type="radio" name="ruleset" value="' + opt.value + '"' + checked + ' style="margin-top:0.2rem">' +
        '<span><strong class="keyword">' + opt.label + '</strong> <span class="muted" style="font-size:0.85em">— ' + opt.desc + '</span></span>' +
        '</label>'
      );
    }).join('');

    $('main').innerHTML =
      '<div class="panel">' +
      '<h2 style="font-size:1rem;margin:0 0 0.75rem">Crea nuova partita</h2>' +
      '<label>Nickname</label>' +
      '<input type="text" id="create-nick" maxlength="16" autocomplete="nickname" />' +
      '<p style="margin:0.75rem 0 0.3rem;font-weight:600">Modalità di gioco</p>' +
      rulesetRadios +
      '<button type="button" class="primary" id="btn-do-create" style="margin-top:0.75rem">Crea</button>' +
      '<button type="button" class="ghost" id="btn-back-join" style="margin-top:0.5rem">Indietro</button>' +
      '</div>';

    $('btn-do-create').onclick = function () {
      showError('');
      var nick = $('create-nick').value.trim();
      if (!nick) {
        showError('Inserisci un nickname.');
        return;
      }
      var selectedRuleset = 'standard';
      document.querySelectorAll('input[name="ruleset"]').forEach(function(r) {
        if (r.checked) selectedRuleset = r.value;
      });
      api('/create_game', {
        nickname: nick,
        ruleset: selectedRuleset,
        votes_per_player: selectedRuleset === 'odyssey' ? 2 : 1,
      })
        .then(function (data) {
          state.gameId = data.game_id;
          state.playerId = data.player_id;
          state.recoveryToken = data.recovery_token;
          state.newQrCode = data.qr_code || null;
          state.newRoomCode = null;
          saveSession();
          connectWs();
          render();
        })
        .catch(function (e) {
          showError(e.message);
        });
    };
    $('btn-back-join').onclick = function () {
      showError('');
      renderJoin();
    };
  }

  // ---------------------------------------------------------------------------
  // Join screen
  // ---------------------------------------------------------------------------

  function renderJoin() {
    var prefillCode = state._pendingJoinId || state.newRoomCode || "";
    $("main").innerHTML =
      '<div class="panel">' +
      "<label>Nickname</label>" +
      '<input type="text" id="nick" maxlength="16" autocomplete="nickname" />' +
      "<label>Room code</label>" +
      '<input type="text" id="room" maxlength="32" pattern="[0-9a-fA-F]*" autocomplete="off" value="' + escapeHtml(prefillCode) + '" />' +
      '<button type="button" class="primary" id="btn-join">Join game</button>' +
      '<button type="button" class="ghost" id="btn-scan-qr">Scansiona QR</button>' +
      '<button type="button" class="ghost" id="btn-create">Crea nuova partita</button>' +
      '<div id="qr-scan-panel" style="display:none;margin-top:0.75rem"></div>' +
      "</div>";
    $("btn-join").onclick = function () {
      showError("");
      var nick = $("nick").value.trim();
      var room = $("room").value.trim();
      if (!nick || !room) {
        showError("Enter nickname and room code.");
        return;
      }
      api("/join_game", { game_id: room, nickname: nick })
        .then(function (data) {
          state.gameId = data.game_id;
          state.playerId = data.player_id;
          state.recoveryToken = data.recovery_token;
          state.game = data.game;
          state.newRoomCode = null;
          state._pendingJoinId = null;
          saveSession();
          connectWs();
          render();
        })
        .catch(function (e) {
          showError(e.message);
        });
    };
    $("btn-scan-qr").onclick = function () {
      showError("");
      $("qr-scan-panel").style.display = "";
      startQrScan(function (decoded) {
        // Extract game_id from URL like https://host/join/GAMEID
        var rejoin = decoded.match(/\/rejoin\/([0-9a-fA-F]{1,64})(?:[/?#]|$)/);
        if (rejoin) {
          location.assign("/rejoin/" + rejoin[1]); // host-generated rejoin QR
          return;
        }
        var match = decoded.match(/\/join\/([0-9a-fA-F]{1,32})(?:[/?#]|$)/);
        if (match) {
          state._pendingJoinId = match[1].toUpperCase();
        } else {
          state._pendingJoinId = decoded; // fallback: treat whole string as room code
        }
        renderJoin();
      });
    };
    $("btn-create").onclick = function () {
      showError("");
      renderCreate();
    };
  }

  function renderWaiting(msg) {
    $("main").innerHTML =
      '<div class="panel"><p class="muted">' +
      escapeHtml(msg) +
      '</p><ul class="list" id="plist"></ul><button type="button" class="ghost" id="btn-leave">Leave</button></div>';
    renderPlayerList($("plist"));
    $("btn-leave").onclick = function () {
      clearSession();
      render();
    };
  }

  function renderPlayerList(ul) {
    if (!state.game) return;
    state.game.players.forEach(function (p) {
      var li = document.createElement("li");
      var tag = p.id === state.game.host_id ? " (host)" : "";
      if ((state.game.cohost_ids || []).indexOf(p.id) !== -1) tag = " (co-host)";
      if (p.id === state.playerId) tag += " — you";
      if (p.connected === false) tag += " — offline";
      li.textContent = p.nickname + tag;
      ul.appendChild(li);
    });
  }

  function renderLobby() {
    if (isMainHost()) {
      var canStart = actions().indexOf("start_game") !== -1;
      var joinUrl = location.protocol + "//" + location.host + "/join/" + encodeURIComponent(state.gameId);
      var qrHtml = state.newQrCode
        ? '<img src="' + state.newQrCode + '" alt="QR code" style="width:100%;max-width:180px;display:block;margin:0.75rem auto;border-radius:8px;" />'
        : "";
      $('main').innerHTML =
        '<div class="panel">' +
        '<p class="muted">You are the host. When everyone has joined, start the game.</p>' +
        qrHtml +
        '<p class="muted" style="text-align:center;margin:0 0 0.25rem">Room code: <strong class="keyword">' + escapeHtml(state.gameId) + '</strong></p>' +
        '<button type="button" class="ghost" id="btn-copy-link" style="margin-bottom:0.75rem">Copia link</button>' +
        '<ul class="list" id="plist"></ul>' +
        '<button type="button" class="primary" id="btn-start"' +
        (canStart ? '' : ' disabled') +
        '>Start game</button>' +
        '<button type="button" class="ghost" id="btn-leave">Leave</button>' +
        '</div>';
      renderPlayerList($('plist'));
      $('btn-copy-link').onclick = function () {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(joinUrl).then(function () {
            $('btn-copy-link').textContent = 'Copiato!';
            setTimeout(function () {
              if ($('btn-copy-link')) $('btn-copy-link').textContent = 'Copia link';
            }, 2000);
          }).catch(function () { showError('Copia manualmente: ' + joinUrl); });
        } else {
          showError('Copia manualmente: ' + joinUrl);
        }
      };
      $('btn-start').onclick = function () {
        if (actions().indexOf('start_game') === -1) return;
        showError('');
        api('/start_game', { game_id: state.gameId, player_id: state.playerId })
          .then(function (data) {
            state.game = data.game;
            render();
          })
          .catch(function (e) { showError(e.message); });
      };
      $('btn-leave').onclick = function () {
        clearSession();
        render();
      };
    } else {
      renderWaiting('Waiting for the host to start…');
    }
  }

  function renderNarratorOrdering() {
    var game = state.game;
    var players = game.players.slice();
    var isHostPlayer = isMainHost();

    var items = players
      .map(function (p, idx) {
        return (
          '<li class="narrator-item" draggable="true" data-player-id="' +
          escapeHtml(p.id) +
          '"><span class="narrator-rank">' +
          (idx + 1) +
          '</span><span class="narrator-name">' +
          escapeHtml(p.nickname) +
          '</span>' +
          (isHostPlayer
            ? '<span class="move-btns">' +
              '<button type="button" class="ghost move-btn" data-move="up" aria-label="Sposta su">&#9650;</button>' +
              '<button type="button" class="ghost move-btn" data-move="down" aria-label="Sposta giù">&#9660;</button>' +
              '</span>'
            : '') +
          '<span class="drag-handle">&#9776;</span></li>'
        );
      })
      .join("");

    var actionArea = isHostPlayer
      ? '<button type="button" class="primary" id="btn-confirm-order">Confirm order</button>'
      : '<p class="muted">Waiting for the host to set narrator order&hellip;</p>';

    $('main').innerHTML =
      '<div class="panel">' +
      '<p class="muted">Drag to set the narrator order (Round 1 &rarr; 2 &rarr; 3&hellip;)</p>' +
      '<ul class="narrator-list" id="narrator-list">' + items + '</ul>' +
      actionArea +
      '<button type="button" class="ghost" id="btn-leave">Leave</button>' +
      '</div>';

    if (isHostPlayer) {
      attachDragListeners();
      attachMoveButtons();
      $('btn-confirm-order').onclick = function () {
        confirmNarratorOrder();
      };
    }

    $('btn-leave').onclick = function () {
      clearSession();
      render();
    };
  }

  function attachDragListeners() {
    var list = $('narrator-list');
    if (!list) return;
    var draggedItem = null;

    list.addEventListener('dragstart', function (e) {
      draggedItem = e.target.closest('.narrator-item');
      if (draggedItem) draggedItem.classList.add('dragging');
    });

    list.addEventListener('dragover', function (e) {
      e.preventDefault();
      if (!draggedItem) return;
      var afterEl = _getDragAfterElement(list, e.clientY);
      if (afterEl == null) {
        list.appendChild(draggedItem);
      } else {
        list.insertBefore(draggedItem, afterEl);
      }
      // Update rank numbers
      var items = list.querySelectorAll('.narrator-item');
      items.forEach(function (item, idx) {
        var rank = item.querySelector('.narrator-rank');
        if (rank) rank.textContent = idx + 1;
      });
    });

    list.addEventListener('dragend', function (e) {
      if (draggedItem) draggedItem.classList.remove('dragging');
      draggedItem = null;
      refreshMoveButtons(list);
    });
  }

  // Pulsanti su/giù per ordinare col tocco (il drag HTML5 non funziona su mobile).
  function refreshMoveButtons(list) {
    var items = list.querySelectorAll('.narrator-item');
    items.forEach(function (item, idx) {
      var rank = item.querySelector('.narrator-rank');
      if (rank) rank.textContent = idx + 1;
      var up = item.querySelector('[data-move="up"]');
      var down = item.querySelector('[data-move="down"]');
      if (up) up.disabled = idx === 0;
      if (down) down.disabled = idx === items.length - 1;
    });
  }

  function attachMoveButtons() {
    var list = $('narrator-list');
    if (!list) return;
    refreshMoveButtons(list);
    list.addEventListener('click', function (e) {
      var btn = e.target.closest('.move-btn');
      if (!btn || btn.disabled) return;
      var item = btn.closest('.narrator-item');
      if (btn.getAttribute('data-move') === 'up') {
        if (item.previousElementSibling) list.insertBefore(item, item.previousElementSibling);
      } else if (item.nextElementSibling) {
        list.insertBefore(item.nextElementSibling, item);
      }
      refreshMoveButtons(list);
    });
  }

  function _getDragAfterElement(container, y) {
    var draggables = Array.prototype.slice.call(
      container.querySelectorAll('.narrator-item:not(.dragging)')
    );
    return draggables.reduce(function (closest, child) {
      var box = child.getBoundingClientRect();
      var offset = y - box.top - box.height / 2;
      if (offset < 0 && offset > closest.offset) {
        return { offset: offset, element: child };
      }
      return closest;
    }, { offset: Number.NEGATIVE_INFINITY }).element;
  }

  function confirmNarratorOrder() {
    var list = $('narrator-list');
    if (!list) return;
    var narrator_ids = Array.prototype.slice
      .call(list.querySelectorAll('.narrator-item'))
      .map(function (el) { return el.getAttribute('data-player-id'); });

    showError('');
    api('/set_narrator_queue', {
      game_id: state.gameId,
      player_id: state.playerId,
      narrator_ids: narrator_ids,
    })
      .then(function (data) {
        state.game = data.game;
        render();
      })
      .catch(function (e) {
        showError(e.message);
      });
  }

  function renderSelectNarrator() {
    var narId = state.game.narrator_id;
    var confirmed = state.game.narrator_confirmed;
    var amNarrator = narId === state.playerId;

    // ── Narrator who hasn't confirmed yet ──────────────────────────────────
    if (amNarrator && !confirmed) {
      $("main").innerHTML =
        '<div class="panel">' +
        "<label>You have been chosen as storyteller!</label>" +
        '<p style="margin:0.5rem 0 1rem">Accept your role to let the host start the round.</p>' +
        '<button type="button" class="primary" id="btn-confirm-narrator">Accept as storyteller</button>' +
        "</div>";
      $("btn-confirm-narrator").onclick = function () {
        showError("");
        api("/confirm_narrator", {
          game_id: state.gameId,
          player_id: state.playerId,
        })
          .then(function (data) {
            state.game = data.game;
            render();
          })
          .catch(function (e) {
            showError(e.message);
          });
      };
      return;
    }

    // ── Host view ───────────────────────────────────────────────────────────
    if (isMainHost()) {
      var canPick = actions().indexOf("select_narrator") !== -1;
      var canAdvance = actions().indexOf("next_phase") !== -1;

      if (narId === null || canPick) {
        // No narrator picked yet (or can still pick) — show dropdown
        var opts = state.game.players
          .map(function (p) {
            return (
              '<option value="' +
              escapeHtml(p.id) +
              '">' +
              escapeHtml(p.nickname) +
              "</option>"
            );
          })
          .join("");
        $("main").innerHTML =
          '<div class="panel"><label>Choose the storyteller for this round</label>' +
          '<select id="narr"' +
          (canPick ? "" : " disabled") +
          ">" +
          opts +
          '</select><button type="button" class="primary" id="btn-narr"' +
          (canPick ? "" : " disabled") +
          ">Choose storyteller</button>" +
          '<button type="button" class="ghost" id="btn-leave">Leave</button></div>';
        $("btn-narr").onclick = function () {
          if (actions().indexOf("select_narrator") === -1) return;
          showError("");
          var nid = $("narr").value;
          api("/select_narrator", {
            game_id: state.gameId,
            player_id: state.playerId,
            narrator_id: nid,
          })
            .then(function (data) {
              state.game = data.game;
              render();
            })
            .catch(function (e) {
              showError(e.message);
            });
        };
        $("btn-leave").onclick = function () {
          clearSession();
          render();
        };
      } else if (!confirmed) {
        // Narrator selected but hasn't confirmed yet
        var narNick = escapeHtml(
          (state.game.players.find(function (p) { return p.id === narId; }) || {}).nickname || "?"
        );
        $("main").innerHTML =
          '<div class="panel">' +
          "<label>Waiting for " + narNick + " to accept the storyteller role…</label>" +
          "</div>";
      } else {
        // Narrator confirmed — host can advance
        var narNick2 = escapeHtml(
          (state.game.players.find(function (p) { return p.id === narId; }) || {}).nickname || "?"
        );
        $("main").innerHTML =
          '<div class="panel">' +
          "<label>" + narNick2 + " accepted as storyteller.</label>" +
          '<button type="button" class="primary" id="btn-next"' +
          (canAdvance ? "" : " disabled") +
          ">Continue to card phase</button>" +
          "</div>";
        $("btn-next").onclick = function () {
          if (!canAdvance) return;
          showError("");
          api("/next_phase", { game_id: state.gameId, player_id: state.playerId })
            .then(function (data) {
              state.game = data.game;
              render();
            })
            .catch(function (e) {
              showError(e.message);
            });
        };
      }
      return;
    }

    // ── Non-host, non-narrator ──────────────────────────────────────────────
    if (narId === null) {
      renderWaiting("Waiting for the host to pick the storyteller…");
    } else if (!confirmed) {
      var narNick3 = escapeHtml(
        (state.game.players.find(function (p) { return p.id === narId; }) || {}).nickname || "?"
      );
      renderWaiting("Waiting for " + narNick3 + " to accept the storyteller role…");
    } else {
      var narNick4 = escapeHtml(
        (state.game.players.find(function (p) { return p.id === narId; }) || {}).nickname || "?"
      );
      renderWaiting(narNick4 + " accepted. Waiting for the host to start the round…");
    }
  }

  function renderPlayCards() {
    // Legacy function - redirects to new turn submission flow
    renderTurnSubmission();
  }

  // ---------------------------------------------------------------------------
  // TURN SUBMISSION - Unified declaration + voting wizard
  // ---------------------------------------------------------------------------

  function renderTurnSubmission() {
    var p = me();
    if (!p) {
      renderWaiting("Loading…");
      return;
    }

    var step = state.game.submission_step; // "declaration" or "voting"
    var isNarrator = state.playerId === state.game.narrator_id;

    // Build wizard step indicator
    var declarationStepClass = step === "declaration" ? "active" : "completed";
    var votingStepClass = step === "voting" ? "active" : "";
    var stepIndicator =
      '<div class="wizard-steps">' +
      '<div class="wizard-step ' + declarationStepClass + '">1. Declare card</div>' +
      '<div class="wizard-step ' + votingStepClass + '">2. Vote</div>' +
      '</div>';

    if (step === "declaration") {
      renderDeclarationStep(p, isNarrator, stepIndicator);
    } else if (step === "voting") {
      renderVotingStep(p, isNarrator, stepIndicator);
    } else {
      renderWaiting("Waiting for turn submission to begin…");
    }
  }

  // Declaration sub-step: player declares which card they played
  function renderDeclarationStep(p, isNarrator, stepIndicator) {
    // Role banner: big title for the storyteller, small note for the others
    var roleBanner = "";
    if (isNarrator) {
      roleBanner =
        '<p style="margin:0 0 1rem;font-size:1.4rem;font-weight:700;text-align:center">You are the storyteller</p>';
    } else {
      var narrator = state.game.players.find(function (pl) {
        return pl.id === state.game.narrator_id;
      });
      if (narrator) {
        roleBanner =
          '<p class="muted" style="margin:0 0 0.75rem;font-size:0.85rem">The storyteller is ' +
          escapeHtml(narrator.nickname) + '</p>';
      }
    }

    // Already declared - waiting for others
    if (p.card_played != null) {
      var live = state.game.players.filter(function(pl) { return pl.connected && !pl.skipped; });
      var declared = live.filter(function(pl) { return pl.card_played != null; });
      var waiting = live.length - declared.length;
      
      var statusMsg = waiting > 0
        ? "Waiting for " + waiting + " player" + (waiting === 1 ? "" : "s") + " to declare their card…"
        : "All cards declared! Validating…";

      $("main").innerHTML =
        '<div class="panel">' + stepIndicator + roleBanner +
        '<p class="muted">' + escapeHtml(statusMsg) + '</p>' +
        declaredCardBanner(p.card_played, "Your declared card", "declared", true) +
        '<button type="button" class="ghost" id="btn-leave">Leave</button></div>';
      bindCardToggle();
      $("btn-leave").onclick = function() { clearSession(); render(); };
      return;
    }

    // Show card picker grid
    var range = cardRange();
    var canDeclare = actions().indexOf("submit_card") !== -1;

    // Create grid of card numbers (7 columns)
    var gridBtns = "";
    for (var n = range.min; n <= range.max; n++) {
      gridBtns +=
        '<button type="button" data-card="' + n + '"' +
        (canDeclare ? "" : " disabled") +
        '>' + n + '</button>';
    }

    $("main").innerHTML =
      '<div class="panel">' + stepIndicator + roleBanner +
      '<p class="muted">Select the card number you played:</p>' +
      '<div class="card-picker-grid">' + gridBtns + '</div>' +
      '<button type="button" class="ghost" id="btn-leave">Leave</button></div>';

    document.querySelectorAll(".card-picker-grid button").forEach(function(btn) {
      btn.onclick = function() {
        if (btn.disabled) return;
        var cardNum = parseInt(btn.getAttribute("data-card"), 10);
        submitCardDeclaration(cardNum);
      };
    });

    $("btn-leave").onclick = function() { clearSession(); render(); };
  }

  function submitCardDeclaration(cardNumber) {
    showError("");
    api("/submit_card", {
      game_id: state.gameId,
      player_id: state.playerId,
      card_number: cardNumber,
    })
      .then(function(data) {
        state.game = data.game;
        render();
      })
      .catch(function(e) {
        showError(e.message);
      });
  }

  // Voting sub-step: player votes for narrator's card
  function renderVotingStep(p, isNarrator, stepIndicator) {
    var votesPerPlayer = state.game.votes_per_player || 1;
    var myVotes = p.votes || [];
    var myDeclaredCard = p.card_played;

    // Narrator doesn't vote
    if (isNarrator) {
      renderNarratorVotingWait(stepIndicator);
      return;
    }

    // Player already voted and not editing
    if (myVotes.length > 0 && pendingVote === null) {
      renderVoteSubmittedWithBanner(myVotes, myDeclaredCard, stepIndicator);
      return;
    }

    // Vote preview (before confirming)
    if (pendingVote !== null && previewReady) {
      renderVotePreviewWithBanner(myDeclaredCard, stepIndicator);
      return;
    }

    // Show vote grid
    renderVoteGridWithBanner(p, myDeclaredCard, stepIndicator, votesPerPlayer);
  }

  function renderNarratorVotingWait(stepIndicator) {
    var canAdvance = isHost() && actions().indexOf("next_phase") !== -1;
    var label = isHost()
      ? (canAdvance ? "All votes are in — continue when ready." : "Waiting for all players to vote…")
      : "You are the storyteller — waiting for votes.";

    var html = '<div class="panel">' + stepIndicator +
      '<p class="muted">' + escapeHtml(label) + '</p>';

    if (canAdvance) {
      html += '<button type="button" class="primary" id="btn-next" style="margin-top:0.75rem">Continue to reveal</button>';
    }

    html += '<button type="button" class="ghost" id="btn-leave">Leave</button></div>';
    $("main").innerHTML = html;

    var btnNext = $("btn-next");
    if (btnNext) {
      btnNext.onclick = function() {
        if (!isHost() || actions().indexOf("next_phase") === -1) return;
        showError("");
        api("/next_phase", { game_id: state.gameId, player_id: state.playerId })
          .then(function(data) { state.game = data.game; render(); })
          .catch(function(e) { showError(e.message); });
      };
    }

    $("btn-leave").onclick = function() { clearSession(); render(); };
  }

  function renderVoteSubmittedWithBanner(votes, declaredCard, stepIndicator) {
    var canAdvance = isHost() && actions().indexOf("next_phase") !== -1;
    var voteWord = votes.length === 1 ? "vote" : "votes";

    syncBannerScreen("vote-submitted");
    var eyeIcon = voteNumbersHidden ? '&#128584;' : '&#128065;';
    var toggleTitle = voteNumbersHidden ? 'Show numbers' : 'Hide numbers';
    var toggleBtn = '<button type="button" id="btn-toggle-nums" title="' + toggleTitle + '" ' +
      'style="background:none;border:none;cursor:pointer;font-size:1.1rem;padding:0;line-height:1;vertical-align:middle">' +
      eyeIcon + '</button>';

    var tiles = votes.map(function(c) {
      var display = voteNumbersHidden ? '\u2022\u2022' : escapeHtml(String(c));
      return '<div class="vote-preview-card" style="min-width:8rem;">' + display + '</div>';
    }).join("");

    var declaredBanner = declaredCardBanner(declaredCard, "Your played card", "vote-submitted", false);

    var html = '<div class="panel">' + stepIndicator +
      declaredBanner +
      '<p class="muted">Your ' + voteWord + ' (submitted)</p>' +
      '<div style="display:flex;align-items:center;justify-content:center;gap:0.75rem;">' +
      '<div class="vote-preview" style="margin:0;flex-shrink:0;">' + tiles + '</div>' +
      toggleBtn +
      '</div>' +
      '<button type="button" class="ghost" id="btn-change-vote" style="margin-top:0.75rem">Change vote</button>';

    if (canAdvance) {
      html += '<button type="button" class="primary" id="btn-next" style="margin-top:0.75rem">Continue to reveal</button>';
    }

    html += '<button type="button" class="ghost" id="btn-leave">Leave</button></div>';
    $("main").innerHTML = html;

    $("btn-change-vote").onclick = function() {
      pendingVote = votes.slice();
      previewReady = false;
      render();
    };

    var btnToggle = $("btn-toggle-nums");
    if (btnToggle) {
      btnToggle.onclick = function() {
        voteNumbersHidden = !voteNumbersHidden;
        render();
      };
    }

    var btnNext = $("btn-next");
    if (btnNext) {
      btnNext.onclick = function() {
        if (!isHost() || actions().indexOf("next_phase") === -1) return;
        showError("");
        api("/next_phase", { game_id: state.gameId, player_id: state.playerId })
          .then(function(data) { state.game = data.game; render(); })
          .catch(function(e) { showError(e.message); });
      };
    }

    $("btn-leave").onclick = function() { clearSession(); render(); };
  }

  function renderVotePreviewWithBanner(declaredCard, stepIndicator) {
    var selection = pendingVote || [];
    var canSubmit = actions().indexOf("update_vote") !== -1 ||
                    actions().indexOf("submit_vote") !== -1;

    var tiles = selection.map(function(c) {
      return '<div class="vote-preview-card">' + escapeHtml(String(c)) + '</div>';
    }).join("");

    var voteWord = selection.length === 1 ? "vote" : "votes";

    var declaredBanner = declaredCardBanner(declaredCard, "Your played card", "vote-preview", true);

    $("main").innerHTML =
      '<div class="panel">' + stepIndicator +
      declaredBanner +
      '<p class="muted">Confirm your ' + voteWord + '?</p>' +
      '<div class="vote-preview">' + tiles + '</div>' +
      '<button type="button" class="primary" id="btn-confirm"' +
      (canSubmit ? "" : " disabled") + '>Confirm</button>' +
      '<button type="button" class="ghost" id="btn-change">Change</button></div>';

    bindCardToggle();

    $("btn-confirm").onclick = function() {
      showError("");
      api("/update_vote", {
        game_id: state.gameId,
        player_id: state.playerId,
        card_numbers: pendingVote,
      })
        .then(function(data) {
          resetPendingVote();
          state.game = data.game;
          render();
        })
        .catch(function(e) { showError(e.message); });
    };

    $("btn-change").onclick = function() {
      previewReady = false;
      render();
    };
  }

  function renderVoteGridWithBanner(p, declaredCard, stepIndicator, votesPerPlayer) {
    var game = state.game;
    var isOdyssey = votesPerPlayer === 2 && game.ruleset === 'odyssey';

    var cards = game.cards_on_table || [];
    if (!cards.length) {
      renderWaiting("No cards on the table yet.");
      return;
    }

    if (pendingVote === null) pendingVote = [];

    var canVote = actions().indexOf("submit_vote") !== -1 ||
                  actions().indexOf("update_vote") !== -1;
    var myCard = p.card_played;
    var selected = pendingVote;

    var maxSelectable = isOdyssey ? 2 : votesPerPlayer;

    var gridInstruction;
    if (isOdyssey) {
      gridInstruction = "Seleziona 1 carta (rischio +4) o 2 carte (+3 se corretto)" +
        (selected.length > 0 ? " — " + selected.length + " selezionata/e" : "") + ":";
    } else if (votesPerPlayer === 1) {
      gridInstruction = "Vote for the storyteller's card:";
    } else {
      gridInstruction = "Vote for up to " + votesPerPlayer + " cards" +
        (selected.length > 0 ? " (" + selected.length + " selected):" : ":");
    }

    syncBannerScreen("vote-grid");
    var btns = cards.map(function(c) {
      var isOwnCard = c === myCard;
      var isSelected = selected.indexOf(c) !== -1;
      var isDisabled = !canVote || isOwnCard ||
                       (!isSelected && selected.length >= maxSelectable);
      var cls = "vote-btn" +
                (isOwnCard ? " own-card" : "") +
                (isSelected ? " selected" : "");
      var label = isOwnCard ? (voteNumbersHidden ? "\u2022\u2022" : c) + "\u00a0(yours)" : String(c);
      return (
        '<button type="button" class="' + cls + '" data-card="' + c + '"' +
        (isDisabled ? " disabled" : "") + '>' + label + '</button>'
      );
    }).join("");

    var declaredBanner = declaredCardBanner(declaredCard, "Your played card", "vote-grid", true);

    var actionBtns;
    if (isOdyssey) {
      var btn1Disabled = selected.length !== 1 || !canVote;
      var btn2Disabled = selected.length !== 2 || !canVote;
      actionBtns =
        '<div style="display:flex;gap:0.5rem;margin-top:1rem;flex-wrap:wrap">' +
        '<button type="button" class="primary" id="btn-odyssey-1"' +
        (btn1Disabled ? ' disabled' : '') + ' style="flex:1;min-width:140px">' +
        'Punta tutto: vota 1 carta (+4)</button>' +
        '<button type="button" class="primary" id="btn-odyssey-2"' +
        (btn2Disabled ? ' disabled' : '') + ' style="flex:1;min-width:140px">' +
        'Gioca sicuro: vota 2 carte (+3)</button>' +
        '</div>';
    } else {
      actionBtns = '';
    }

    $("main").innerHTML =
      '<div class="panel">' + stepIndicator +
      declaredBanner +
      '<p class="muted">' + escapeHtml(gridInstruction) + '</p>' +
      '<div class="vote-grid">' + btns + '</div>' +
      actionBtns +
      '<button type="button" class="ghost" id="btn-leave" style="margin-top:1rem">Leave</button></div>';

    bindCardToggle();

    document.querySelectorAll(".vote-btn").forEach(function(btn) {
      btn.onclick = function() {
        if (btn.disabled) return;
        var card = parseInt(btn.getAttribute("data-card"), 10);
        var idx = pendingVote.indexOf(card);
        if (idx !== -1) {
          pendingVote.splice(idx, 1);
        } else {
          pendingVote.push(card);
        }
        if (isOdyssey) {
          // In Odyssey the player must explicitly press one of the two buttons.
          render();
          return;
        }
        // Auto-submit as soon as the player has selected enough cards
        if (pendingVote.length >= votesPerPlayer) {
          showError("");
          var votesToSend = pendingVote.slice();
          api("/update_vote", {
            game_id: state.gameId,
            player_id: state.playerId,
            card_numbers: votesToSend,
          })
            .then(function(data) {
              resetPendingVote();
              state.game = data.game;
              render();
            })
            .catch(function(e) {
              showError(e.message);
              render();
            });
          return;
        }
        render();
      };
    });

    function submitOdysseyVote() {
      if (!canVote || pendingVote.length < 1) return;
      showError("");
      var votesToSend = pendingVote.slice();
      api("/update_vote", {
        game_id: state.gameId,
        player_id: state.playerId,
        card_numbers: votesToSend,
      })
        .then(function(data) {
          resetPendingVote();
          state.game = data.game;
          render();
        })
        .catch(function(e) {
          showError(e.message);
          render();
        });
    }

    if (isOdyssey) {
      var btnOd1 = $("btn-odyssey-1");
      if (btnOd1) btnOd1.onclick = function() { if (!btnOd1.disabled) submitOdysseyVote(); };
      var btnOd2 = $("btn-odyssey-2");
      if (btnOd2) btnOd2.onclick = function() { if (!btnOd2.disabled) submitOdysseyVote(); };
    }

    $("btn-leave").onclick = function() { clearSession(); render(); };
  }

  // ---------------------------------------------------------------------------
  // Legacy renderVote - kept for backwards compatibility if needed
  // ---------------------------------------------------------------------------

  function renderVote() {
    var p = me();
    if (!p) {
      renderWaiting("Loading…");
      return;
    }

    var votesPerPlayer = state.game.votes_per_player || 1;
    var isOdyssey = votesPerPlayer === 2 && state.game.ruleset === 'odyssey';
    var myVotes = p.votes || [];

    // The narrator never votes; show waiting / host-advance panel.
    if (state.playerId === state.game.narrator_id) {
      renderVoteWaiting();
      return;
    }

    // Player already has at least one confirmed vote and is not editing.
    if (myVotes.length > 0 && pendingVote === null) {
      renderVoteSubmitted(myVotes);
      return;
    }

    // VOTE_PREVIEW: selection staged and player confirmed it in the grid.
    if (pendingVote !== null && previewReady) {
      renderVotePreview();
      return;
    }

    // Vote grid (fresh or mid-selection for multi-vote).
    var cards = state.game.cards_on_table || [];
    if (!cards.length) {
      renderWaiting("No cards on the table yet.");
      return;
    }

    // Initialise selection from existing votes when entering "change" mode.
    if (pendingVote === null) pendingVote = [];

    var canVote = actions().indexOf("submit_vote") !== -1 ||
                  actions().indexOf("update_vote") !== -1;
    var myCard = p.card_played;
    var selected = pendingVote; // array (may be empty)

    var maxSelectable = isOdyssey ? 2 : votesPerPlayer;

    var gridInstruction;
    if (isOdyssey) {
      gridInstruction = "Seleziona 1 carta (rischio +4) o 2 carte (+3 se corretto)" +
        (selected.length > 0 ? " — " + selected.length + " selezionata/e" : "") + ".";
    } else if (votesPerPlayer === 1) {
      gridInstruction = "Vote for one card.";
    } else {
      gridInstruction = "Vote for up to " + votesPerPlayer + " cards" +
        (selected.length > 0 ? " (" + selected.length + " selected)." : ".");
    }

    var btns = cards
      .map(function (c) {
        var isOwnCard = c === myCard;
        var isSelected = selected.indexOf(c) !== -1;
        var isDisabled = !canVote || isOwnCard ||
                         (!isSelected && selected.length >= maxSelectable);
        var cls = "vote-btn" +
                  (isOwnCard ? " own-card" : "") +
                  (isSelected ? " selected" : "");
        var label = isOwnCard ? c + "\u00a0(yours)" : String(c);
        return (
          '<button type="button" class="' + cls + '" data-card="' + c + '"' +
          (isDisabled ? " disabled" : "") +
          ">" + label + "</button>"
        );
      })
      .join("");

    var actionBtns;
    if (isOdyssey) {
      var btn1Disabled = selected.length !== 1 || !canVote;
      var btn2Disabled = selected.length !== 2 || !canVote;
      actionBtns =
        '<div style="display:flex;gap:0.5rem;margin-top:1rem;flex-wrap:wrap">' +
        '<button type="button" class="primary" id="btn-odyssey-1"' +
        (btn1Disabled ? ' disabled' : '') + ' style="flex:1;min-width:140px">' +
        'Punta tutto: vota 1 carta (+4)</button>' +
        '<button type="button" class="primary" id="btn-odyssey-2"' +
        (btn2Disabled ? ' disabled' : '') + ' style="flex:1;min-width:140px">' +
        'Gioca sicuro: vota 2 carte (+3)</button>' +
        '</div>';
    } else {
      // "Confirm selection" button — appears for multi-vote once ≥1 card chosen.
      actionBtns = (votesPerPlayer > 1 && selected.length >= 1)
        ? '<button type="button" class="primary" id="btn-confirm-sel" style="margin-top:1rem">' +
          "Confirm " + selected.length + " vote" + (selected.length !== 1 ? "s" : "") +
          "</button>"
        : "";
    }

    $("main").innerHTML =
      '<div class="panel"><p class="muted">' + escapeHtml(gridInstruction) + "</p>" +
      '<div class="vote-grid">' + btns + "</div>" +
      actionBtns +
      '<button type="button" class="ghost" id="btn-leave" style="margin-top:1rem">Leave</button></div>';

    document.querySelectorAll(".vote-btn").forEach(function (btn) {
      btn.onclick = function () {
        if (btn.disabled) return;
        var card = parseInt(btn.getAttribute("data-card"), 10);
        var idx = pendingVote.indexOf(card);
        if (idx !== -1) {
          // Deselect.
          pendingVote.splice(idx, 1);
        } else {
          pendingVote.push(card);
        }
        if (isOdyssey) {
          // Odyssey: player uses explicit buttons to confirm, not auto-advance.
          render();
          return;
        }
        // For single-vote, immediately advance to VOTE_PREVIEW on selection.
        if (votesPerPlayer === 1 && pendingVote.length === 1) {
          previewReady = true;
        }
        // For multi-vote, auto-advance when the maximum is reached.
        if (votesPerPlayer > 1 && pendingVote.length >= votesPerPlayer) {
          previewReady = true;
        }
        render();
      };
    });

    function submitOdysseyVoteLegacy() {
      if (!canVote || pendingVote.length < 1) return;
      showError("");
      api("/update_vote", {
        game_id: state.gameId,
        player_id: state.playerId,
        card_numbers: pendingVote.slice(),
      })
        .then(function (data) {
          resetPendingVote();
          state.game = data.game;
          render();
        })
        .catch(function (e) { showError(e.message); });
    }

    if (isOdyssey) {
      var btnOd1 = $("btn-odyssey-1");
      if (btnOd1) btnOd1.onclick = function() { if (!btnOd1.disabled) submitOdysseyVoteLegacy(); };
      var btnOd2 = $("btn-odyssey-2");
      if (btnOd2) btnOd2.onclick = function() { if (!btnOd2.disabled) submitOdysseyVoteLegacy(); };
    }

    var confirmSel = $("btn-confirm-sel");
    if (confirmSel) {
      confirmSel.onclick = function () {
        if (pendingVote.length >= 1) {
          previewReady = true;
          render();
        }
      };
    }

    $("btn-leave").onclick = function () {
      clearSession();
      render();
    };
  }

  // Shown to a non-narrator player whose vote is confirmed. Keeps the selected
  // card(s) visible in large format so the player knows what they voted for.
  function renderVoteSubmitted(votes) {
    var canAdvance = isHost() && actions().indexOf("next_phase") !== -1;
    var voteWord = votes.length === 1 ? "vote" : "votes";

    var tiles = votes
      .map(function (c) {
        return '<div class="vote-preview-card">' + escapeHtml(String(c)) + "</div>";
      })
      .join("");

    var html =
      '<div class="panel">' +
      '<p class="muted">Your ' + voteWord + " (submitted)</p>" +
      '<div class="vote-preview">' + tiles + "</div>" +
      '<button type="button" class="ghost" id="btn-change-vote" style="margin-top:0.75rem">Change vote</button>';

    if (canAdvance) {
      html +=
        '<button type="button" class="primary" id="btn-next" style="margin-top:0.75rem">Continue</button>';
    }

    html += '<button type="button" class="ghost" id="btn-leave">Leave</button></div>';
    $("main").innerHTML = html;

    $("btn-change-vote").onclick = function () {
      pendingVote = votes.slice();
      previewReady = false;
      render();
    };

    var btnNext = $("btn-next");
    if (btnNext) {
      btnNext.onclick = function () {
        if (!isHost() || actions().indexOf("next_phase") === -1) return;
        showError("");
        api("/next_phase", { game_id: state.gameId, player_id: state.playerId })
          .then(function (data) { state.game = data.game; render(); })
          .catch(function (e) { showError(e.message); });
      };
    }

    $("btn-leave").onclick = function () {
      clearSession();
      render();
    };
  }

  // Waiting panel for the narrator (who never votes) during the VOTE phase.
  // Host sees Continue when all active voters have voted.
  function renderVoteWaiting() {
    var canAdvance = isHost() && actions().indexOf("next_phase") !== -1;

    var label = isHost()
      ? (canAdvance ? "All votes are in — continue when ready." : "Waiting for all players to vote…")
      : "You are the storyteller — waiting for the host.";

    var html = '<div class="panel"><p class="muted">' + escapeHtml(label) + "</p>";

    if (canAdvance) {
      html += '<button type="button" class="primary" id="btn-next" style="margin-top:0.75rem">Continue</button>';
    }

    html += '<button type="button" class="ghost" id="btn-leave">Leave</button></div>';
    $("main").innerHTML = html;

    var btnNext = $("btn-next");
    if (btnNext) {
      btnNext.onclick = function () {
        if (!isHost() || actions().indexOf("next_phase") === -1) return;
        showError("");
        api("/next_phase", { game_id: state.gameId, player_id: state.playerId })
          .then(function (data) { state.game = data.game; render(); })
          .catch(function (e) { showError(e.message); });
      };
    }

    $("btn-leave").onclick = function () {
      clearSession();
      render();
    };
  }

  // Renders the VOTE_PREVIEW UI state: selected card(s) shown large with
  // Confirm (submits via update_vote) and Change (back to grid) actions.
  function renderVotePreview() {
    var selection = pendingVote || [];
    var canSubmit = actions().indexOf("update_vote") !== -1 ||
                    actions().indexOf("submit_vote") !== -1;
    var tiles = selection
      .map(function (c) {
        return '<div class="vote-preview-card">' + escapeHtml(String(c)) + "</div>";
      })
      .join("");
    var voteWord = selection.length === 1 ? "vote" : "votes";
    $("main").innerHTML =
      '<div class="panel">' +
      '<p class="muted">Confirm your ' + voteWord + '?</p>' +
      '<div class="vote-preview">' + tiles + "</div>" +
      '<button type="button" class="primary" id="btn-confirm"' +
      (canSubmit ? "" : " disabled") +
      ">Confirm</button>" +
      '<button type="button" class="ghost" id="btn-change">Change</button>' +
      "</div>";

    $("btn-confirm").onclick = function () {
      showError("");
      // update_vote replaces the vote list atomically (works for both first
      // submission and editing). Requires at least one card selected.
      api("/update_vote", {
        game_id: state.gameId,
        player_id: state.playerId,
        card_numbers: pendingVote,
      })
        .then(function (data) {
          resetPendingVote();
          state.game = data.game;
          render();
        })
        .catch(function (e) {
          showError(e.message);
        });
    };

    $("btn-change").onclick = function () {
      // Return to the grid, keeping the current selection visible.
      previewReady = false;
      render();
    };
  }

  function renderRevealVotes() {
    var game = state.game;
    var narratorId = game.narrator_id;

    // One block per card on the table (ascending), with its voters stacked.
    // The narrator does not vote and their card is not revealed until
    // REVEAL_NARRATOR, so no card is highlighted here.
    var cards = (game.cards_on_table || []).slice();
    if (cards.length === 0) {
      var range = cardRange();
      for (var n = range.min; n <= range.max; n++) cards.push(n);
    }
    cards.sort(function (a, b) { return a - b; });

    var rows = cards
      .map(function (card) {
        var voters = game.players
          .filter(function (p) {
            return p.id !== narratorId && (p.votes || []).indexOf(card) !== -1;
          })
          .map(function (p) {
            var isMe = p.id === state.playerId;
            return '<span class="reveal-voter' + (isMe ? " my-vote" : "") + '">' +
              escapeHtml(p.nickname) +
              (isMe ? ' <span class="muted">(you)</span>' : "") + "</span>";
          })
          .join("");
        if (!voters) voters = '<span class="muted">—</span>';

        return (
          '<div class="reveal-block"><span class="reveal-num">' +
          escapeHtml(String(card)) +
          '</span><span class="reveal-voters">' +
          voters +
          "</span></div>"
        );
      })
      .join("");

    var canAdvance = isHost() && actions().indexOf("next_phase") !== -1;
    var hostBtn = isHost()
      ? '<button type="button" class="primary" id="btn-next"' +
        (canAdvance ? "" : " disabled") +
        ">Continue</button>"
      : "";

    $("main").innerHTML =
      '<div class="panel"><p class="muted">Who voted what</p>' +
      rows +
      hostBtn +
      '<button type="button" class="ghost" id="btn-leave">Leave</button></div>';

    var btnNext = $("btn-next");
    if (btnNext) {
      btnNext.onclick = function () {
        if (!isHost() || actions().indexOf("next_phase") === -1) return;
        showError("");
        api("/next_phase", { game_id: state.gameId, player_id: state.playerId })
          .then(function (data) {
            state.game = data.game;
            render();
          })
          .catch(function (e) {
            showError(e.message);
          });
      };
    }
    $("btn-leave").onclick = function () {
      clearSession();
      render();
    };
  }

  function renderScoring() {
    var game = state.game;
    var baseDeltas = game.last_base_delta || {};
    var bonusDeltas = game.last_bonus_delta || {};

    // One row per player: start points, base gained, bonus gained.
    // Start = current score minus this round's deltas (computed client-side).
    function ptsCell(cls, value, signed) {
      var txt = signed && value > 0 ? "+" + value : String(value);
      return '<span class="pts-cell ' + cls + (signed && value === 0 ? " zero" : "") +
        '">' + txt + "</span>";
    }
    var pointsRows = game.players
      .slice()
      .sort(function (a, b) {
        var ga = (baseDeltas[a.id] || 0) + (bonusDeltas[a.id] || 0);
        var gb = (baseDeltas[b.id] || 0) + (bonusDeltas[b.id] || 0);
        return gb - ga || a.id.localeCompare(b.id);
      })
      .map(function (p) {
        var base = baseDeltas[p.id] || 0;
        var bonus = bonusDeltas[p.id] || 0;
        var isMe = p.id === state.playerId;
        return (
          '<div class="pts-row' + (isMe ? " me" : "") + '"><span class="pts-name">' +
          escapeHtml(p.nickname) + (isMe ? " (you)" : "") + "</span>" +
          ptsCell("start", p.score - base - bonus, false) +
          ptsCell("base", base, true) +
          ptsCell("bonus", bonus, true) +
          "</div>"
        );
      })
      .join("");

    var pointsLegend =
      '<div class="pts-legend">' +
      '<span><i class="pts-dot start"></i>Inizio</span>' +
      '<span><i class="pts-dot base"></i>Base</span>' +
      '<span><i class="pts-dot bonus"></i>Bonus</span></div>';

    var canNext = isHost() && actions().indexOf("next_phase") !== -1;
    var hostBtn = isHost()
      ? '<button type="button" class="primary" id="btn-next"' +
        (canNext ? "" : " disabled") +
        ">Continue to Leaderboard</button>"
      : "";

    $("main").innerHTML =
      '<div class="panel">' +
      '<div class="scoring-section">' +
      '<p class="muted">Points this round</p>' +
      pointsLegend +
      pointsRows +
      '</div>' +
      hostBtn +
      '<button type="button" class="ghost" id="btn-leave">Leave</button></div>';

    var btnNext = $("btn-next");
    if (btnNext) {
      btnNext.onclick = function () {
        if (!isHost() || actions().indexOf("next_phase") === -1) return;
        showError("");
        api("/next_phase", { game_id: state.gameId, player_id: state.playerId })
          .then(function (data) {
            state.game = data.game;
            render();
          })
          .catch(function (e) {
            showError(e.message);
          });
      };
    }
    $("btn-leave").onclick = function () {
      clearSession();
      render();
    };
  }

  function renderHostContinue(label, canAdvanceOverride) {
    // The backend tells us whether next_phase is available; the frontend
    // only adds the identity check (is this player the host?).
    var phaseAllowed = isHost() && actions().indexOf("next_phase") !== -1;
    var canAdvance =
      phaseAllowed &&
      (typeof canAdvanceOverride === "boolean" ? canAdvanceOverride : true);
    if (isHost()) {
      $("main").innerHTML =
        '<div class="panel"><p class="muted">' +
        escapeHtml(label) +
        '</p><button type="button" class="primary" id="btn-next"' +
        (canAdvance ? "" : " disabled") +
        ">Continue</button>" +
        '<button type="button" class="ghost" id="btn-leave">Leave</button></div>';
      $("btn-next").onclick = function () {
        if (!isHost() || actions().indexOf("next_phase") === -1) return;
        showError("");
        api("/next_phase", { game_id: state.gameId, player_id: state.playerId })
          .then(function (data) {
            state.game = data.game;
            render();
          })
          .catch(function (e) {
            showError(e.message);
          });
      };
      $("btn-leave").onclick = function () {
        clearSession();
        render();
      };
    } else {
      renderWaiting(label);
    }
  }

  // Position per player id; equal scores share the position (1,1,1,4,4,6,7,7).
  function sharedRanks(players, scoreOf) {
    var sorted = players.slice().sort(function (a, b) {
      return scoreOf(b) - scoreOf(a);
    });
    var ranks = {};
    sorted.forEach(function (p, i) {
      ranks[p.id] =
        i > 0 && scoreOf(p) === scoreOf(sorted[i - 1]) ? ranks[sorted[i - 1].id] : i + 1;
    });
    return ranks;
  }

  function renderLeaderboard() {
    var baseDeltas = state.game.last_base_delta || {};
    var bonusDeltas = state.game.last_bonus_delta || {};
    // Previous scores = current minus this round's deltas (computed client-side).
    var prevRanks = sharedRanks(state.game.players, function (p) {
      return p.score - (baseDeltas[p.id] || 0) - (bonusDeltas[p.id] || 0);
    });
    var currRanks = sharedRanks(state.game.players, function (p) {
      return p.score;
    });
    function rankMove(p) {
      var change = prevRanks[p.id] - currRanks[p.id];
      if (change > 0) return '<span class="rank-move up">▲ ' + change + "</span>";
      if (change < 0) return '<span class="rank-move down">▼ ' + -change + "</span>";
      return '<span class="rank-move same">–</span>';
    }
    var rows = state.game.players
      .slice()
      .sort(function (a, b) {
        return b.score - a.score || a.id.localeCompare(b.id);
      })
      .map(function (p) {
        return (
          '<div class="score-row' + (p.id === state.playerId ? " me" : "") + '"><span>' +
          '<span class="rank-pos">' + currRanks[p.id] + "</span>" +
          rankMove(p) +
          escapeHtml(p.nickname) +
          (p.id === state.playerId ? " (you)" : "") +
          "</span><strong class=\"keyword\">" +
          p.score +
          "</strong></div>"
        );
      })
      .join("");
    var canNext = isHost() && actions().indexOf("next_phase") !== -1;
    var hostBtn = isHost()
      ? '<button type="button" class="primary" id="btn-next"' +
        (canNext ? "" : " disabled") +
        ">Next</button>"
      : "";
    $("main").innerHTML =
      '<div class="panel"><p class="muted">Scores this game</p>' +
      rows +
      hostBtn +
      '<button type="button" class="ghost" id="btn-leave">Leave</button></div>';
    var next = $("btn-next");
    if (next) {
      next.onclick = function () {
        if (!isHost() || actions().indexOf("next_phase") === -1) return;
        showError("");
        api("/next_phase", { game_id: state.gameId, player_id: state.playerId })
          .then(function (data) {
            state.game = data.game;
            render();
          })
          .catch(function (e) {
            showError(e.message);
          });
      };
    }
    $("btn-leave").onclick = function () {
      clearSession();
      render();
    };
  }

  function renderReconnecting() {
    $("main").innerHTML =
      '<div class="panel"><p class="muted">Reconnecting…</p>' +
      '<button type="button" class="ghost" id="btn-leave">Leave</button></div>';
    $("btn-leave").onclick = function () {
      clearSession();
      render();
    };
  }

  // Host-only tools: skip a player for the current round / remove for good.
  // Lives in #host-tools (outside #main) so no per-phase render needs changes.
  var HOST_TOOLS_PHASES = [
    "TURN_SUBMISSION", "REVEAL_VOTES", "REVEAL_NARRATOR",
    "SCORING", "LEADERBOARD", "NEXT_ROUND",
  ];

  function hostToolAction(path, extraBody) {
    var body = { game_id: state.gameId, player_id: state.playerId };
    Object.keys(extraBody || {}).forEach(function (k) { body[k] = extraBody[k]; });
    api(path, body)
      .then(function (data) {
        if (data && data.game) {
          state.game = data.game;
          state.hostMenuId = null;
          showError("");
          render();
        }
      })
      .catch(function (e) { showError(e.message); });
  }

  // Rejoin QR block shown at the top of the host-tools panel (see /create_rejoin_link).
  function rejoinHtml() {
    var r = state.rejoinInfo;
    if (!r) return "";
    if (Date.now() > r.expiresAt) {
      state.rejoinInfo = null;
      return "";
    }
    return (
      '<div class="host-tools-row" style="justify-content:center;text-align:center">' +
      '<span class="host-tools-name">QR di rientro per <strong>' + escapeHtml(r.nick) + "</strong></span>" +
      '<img src="' + r.qr + '" alt="QR rientro" style="width:100%;max-width:200px;margin:0.5rem auto;border-radius:8px;" />' +
      '<span class="host-tools-tag">Monouso, scade alle ' +
      escapeHtml(new Date(r.expiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })) +
      "</span>" +
      '<button type="button" data-act="rejoin-copy">Copia link</button>' +
      '<button type="button" data-act="rejoin-close">Nascondi QR</button>' +
      "</div>"
    );
  }

  function createRejoinLink(targetId, nick) {
    api("/create_rejoin_link", {
      game_id: state.gameId,
      player_id: state.playerId,
      target_id: targetId,
    })
      .then(function (data) {
        state.rejoinInfo = {
          nick: nick,
          qr: data.qr_code,
          url: data.rejoin_url,
          expiresAt: Date.now() + data.expires_in * 1000,
        };
        state.hostMenuId = null;
        showError("");
        renderHostTools();
      })
      .catch(function (e) { showError(e.message); });
  }

  function renderHostTools() {
    var box = $("host-tools");
    var g = state.game;
    var show = g && state.playerId && isHost();
    if (!show) {
      state.hostToolsOpen = false;
      state.hostMenuId = null;
      box.innerHTML = "";
      box.onclick = null;
      return;
    }
    if (!state.hostToolsOpen) {
      box.innerHTML =
        '<button type="button" class="host-tools-toggle" data-act="open">Gestisci giocatori</button>';
    } else {
      var main = isMainHost();
      var canRemoveNow =
        HOST_TOOLS_PHASES.indexOf(g.phase) !== -1 || g.phase === "LOBBY";
      var rows = g.players
        .filter(function (p) { return p.id !== g.host_id && p.id !== state.playerId; })
        .map(function (p) {
          var idAttr = ' data-id="' + escapeHtml(p.id) + '" data-nick="' + escapeHtml(p.nickname) + '"';
          var tags = [];
          var isCoHost = (g.cohost_ids || []).indexOf(p.id) !== -1;
          if (isCoHost) tags.push("co-host");
          if (p.id === g.narrator_id) tags.push("narratore");
          if (p.skipped) tags.push("saltato");
          if (p.connected === false) tags.push("offline");
          var canSkip =
            g.phase === "TURN_SUBMISSION" && p.id !== g.narrator_id && !p.skipped;
          var btns = "";
          if (main) {
            btns += isCoHost
              ? '<button type="button" data-act="cohost-clear"' + idAttr + '>Togli co-host</button>'
              : '<button type="button" data-act="cohost-set"' + idAttr + '>Rendi co-host</button>';
            btns += '<button type="button" data-act="make-host"' + idAttr + '>Rendi host</button>';
          }
          btns += '<button type="button" data-act="rejoin"' + idAttr + '>QR rientro</button>';
          if (canSkip) btns += '<button type="button" data-act="skip"' + idAttr + '>Salta</button>';
          if (canRemoveNow) {
            btns += '<button type="button" class="danger" data-act="remove"' + idAttr + '>Rimuovi</button>';
          }
          var menuOpen = state.hostMenuId === p.id;
          return (
            '<div class="host-tools-player">' +
            '<div class="host-tools-head">' +
            '<span class="host-tools-pname">' + escapeHtml(p.nickname) +
            (tags.length
              ? ' <span class="host-tools-tag">(' + escapeHtml(tags.join(", ")) + ")</span>"
              : "") +
            "</span>" +
            '<button type="button" class="host-tools-more" data-act="menu"' + idAttr +
            ' aria-label="Azioni per ' + escapeHtml(p.nickname) + '" aria-expanded="' + menuOpen + '">&#8942;</button>' +
            "</div>" +
            (menuOpen ? '<div class="host-tools-actions">' + btns + "</div>" : "") +
            "</div>"
          );
        })
        .join("");
      box.innerHTML =
        '<div class="host-tools-panel">' +
        '<p class="muted">"Salta" esclude il giocatore solo dal round corrente. ' +
        '"Rimuovi" lo toglie dalla partita. "QR rientro" genera un QR monouso (valido 5 minuti) ' +
        'con cui una persona può rientrare come quel giocatore; il vecchio dispositivo viene scollegato.</p>' +
        rejoinHtml() +
        rows +
        (main
          ? ""
          : '<button type="button" data-act="cohost-stepdown" style="margin-top:0.6rem">Lascia il ruolo di co-host</button>') +
        '<button type="button" data-act="close" style="margin-top:0.6rem">Chiudi</button>' +
        "</div>";
    }
    box.onclick = function (ev) {
      var b = ev.target.closest ? ev.target.closest("button[data-act]") : null;
      if (!b) return;
      var act = b.getAttribute("data-act");
      var id = b.getAttribute("data-id");
      if (act === "open") { state.hostToolsOpen = true; renderHostTools(); }
      else if (act === "close") {
        state.hostToolsOpen = false;
        state.hostMenuId = null;
        renderHostTools();
      }
      else if (act === "menu") {
        // One player menu open at a time; tapping the same ⋮ again closes it.
        state.hostMenuId = state.hostMenuId === id ? null : id;
        renderHostTools();
      }
      else if (act === "rejoin") { createRejoinLink(id, b.getAttribute("data-nick")); }
      else if (act === "rejoin-close") { state.rejoinInfo = null; renderHostTools(); }
      else if (act === "rejoin-copy") {
        var link = state.rejoinInfo && state.rejoinInfo.url;
        if (link && navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(link).catch(function () { showError("Copia manualmente: " + link); });
        } else if (link) {
          showError("Copia manualmente: " + link);
        }
      }
      else if (act === "skip") { hostToolAction("/skip_player", { target_id: id }); }
      else if (act === "remove") {
        if (window.confirm("Rimuovere " + b.getAttribute("data-nick") +
            " dalla partita? Non potrà più rientrare.")) {
          hostToolAction("/remove_player", { target_id: id });
        }
      }
      else if (act === "cohost-set") {
        hostToolAction("/set_cohost", { target_id: id, enabled: true });
      }
      else if (act === "cohost-clear") {
        hostToolAction("/set_cohost", { target_id: id, enabled: false });
      }
      else if (act === "cohost-stepdown") {
        hostToolAction("/set_cohost", { target_id: state.playerId, enabled: false });
      }
      else if (act === "make-host") {
        if (window.confirm("Cedere il ruolo di host a " + b.getAttribute("data-nick") +
            "? Resterai un giocatore normale.")) {
          hostToolAction("/transfer_host", { target_id: id });
        }
      }
    };
  }

  // Overlay: (1) "are you still there?" popup for the host while a liveness
  // check is pending, (2) new-host chooser when the host presses Leave.
  function leaveAndTransferHost(newHostId) {
    state.leaving = true;
    api("/transfer_host", {
      game_id: state.gameId,
      player_id: state.playerId,
      target_id: newHostId,
      leave: true,
    })
      .then(function () {
        state.leaveChooserOpen = false;
        clearSession();
        state.leaving = false;
        render();
      })
      .catch(function (e) {
        state.leaving = false;
        state.leaveChooserOpen = false;
        showError(e.message);
        render();
      });
  }

  // Phases in which the leaderboard panel can be opened (LEADERBOARD itself already shows it).
  var LEADERBOARD_BTN_PHASES = [
    "TURN_SUBMISSION", "REVEAL_VOTES", "SCORING", "REVEAL_NARRATOR", "NEXT_ROUND",
  ];

  function canShowLeaderboardPanel() {
    return !!(state.gameId && state.playerId && state.game &&
      LEADERBOARD_BTN_PHASES.indexOf(state.game.phase) !== -1);
  }

  function renderLeaderboardButton() {
    var btn = $("btn-leaderboard");
    if (!canShowLeaderboardPanel()) state.leaderboardOpen = false;
    btn.classList.toggle("hidden", !canShowLeaderboardPanel());
    btn.onclick = function () {
      state.leaderboardOpen = true;
      renderOverlay();
    };
  }

  function renderLeaderboardPanel(el) {
    var rows = state.game.players
      .slice()
      .sort(function (a, b) {
        return b.score - a.score || a.id.localeCompare(b.id);
      })
      .map(function (p) {
        return (
          '<div class="score-row"><span>' +
          escapeHtml(p.nickname) +
          (p.id === state.playerId ? " (you)" : "") +
          '</span><strong class="keyword">' +
          p.score +
          "</strong></div>"
        );
      })
      .join("");
    el.innerHTML =
      '<div class="overlay-panel"><p><strong>Classifica</strong></p>' +
      '<div class="lb-list">' + rows + "</div>" +
      '<button type="button" data-act="close-lb">Indietro</button></div>';
    el.className = "overlay";
    el.onclick = function (ev) {
      var b = ev.target.closest ? ev.target.closest("button[data-act]") : null;
      if (b || ev.target === el) {
        state.leaderboardOpen = false;
        renderOverlay();
      }
    };
  }

  function renderOverlay() {
    var el = $("overlay");
    var g = state.game;
    var main = isMainHost();
    if (!g || !main) state.leaveChooserOpen = false;
    if (g && main && state.leaveChooserOpen) {
      var others = g.players.filter(function (p) { return p.id !== state.playerId; });
      var coIds = g.cohost_ids || [];
      others.sort(function (a, b) {
        return (coIds.indexOf(b.id) !== -1 ? 1 : 0) - (coIds.indexOf(a.id) !== -1 ? 1 : 0);
      });
      el.innerHTML =
        '<div class="overlay-panel"><p><strong>Scegli il nuovo host</strong></p>' +
        '<p class="muted">Poi uscirai dalla partita.</p>' +
        others.map(function (p) {
          var isCo = coIds.indexOf(p.id) !== -1;
          return '<button type="button" class="overlay-choice' + (isCo ? " highlight" : "") +
            '" data-act="pick" data-id="' + escapeHtml(p.id) + '">' +
            (isCo ? "★ " : "") + escapeHtml(p.nickname) +
            (isCo ? " — co-host (consigliato)" : "") + "</button>";
        }).join("") +
        '<button type="button" data-act="cancel-leave">Annulla</button></div>';
      el.className = "overlay";
      el.onclick = function (ev) {
        var b = ev.target.closest ? ev.target.closest("button[data-act]") : null;
        if (!b) return;
        if (b.getAttribute("data-act") === "cancel-leave") {
          state.leaveChooserOpen = false;
          renderOverlay();
        } else {
          leaveAndTransferHost(b.getAttribute("data-id"));
        }
      };
    } else if (g && main && g.host_check_deadline) {
      el.innerHTML =
        '<div class="overlay-panel"><p><strong>Sei ancora qui?</strong></p>' +
        '<p class="muted">Non ho notizie da te da un po\'. Se non rispondi entro 90 ' +
        "secondi il ruolo di host passerà a un altro giocatore.</p>" +
        '<button type="button" class="primary" data-act="alive">Sono qui</button></div>';
      el.className = "overlay";
      el.onclick = function (ev) {
        var b = ev.target.closest ? ev.target.closest("button[data-act]") : null;
        if (b && b.getAttribute("data-act") === "alive") hostToolAction("/host_alive", {});
      };
    } else if (state.leaderboardOpen && canShowLeaderboardPanel()) {
      renderLeaderboardPanel(el);
    } else {
      el.className = "hidden";
      el.innerHTML = "";
      el.onclick = null;
    }
  }

  function render() {
    renderPhasePill();
    renderRoomId();
    renderLeaderboardButton();
    renderHostTools();
    renderOverlay();
    if (!state.gameId || !state.playerId) {
      renderJoin();
      return;
    }
    if (
      !state.ws ||
      state.ws.readyState === WS_CLOSING ||
      state.ws.readyState === WS_CLOSED
    ) {
      connectWs();
    }
    if (!state.game) {
      if (state.reconnecting || state.recoveryToken) {
        renderReconnecting();
      } else {
        $("main").innerHTML =
          '<div class="panel"><p class="muted">Connecting…</p>' +
          '<button type="button" class="ghost" id="btn-leave">Leave</button></div>';
        $("btn-leave").onclick = function () {
          clearSession();
          render();
        };
      }
      return;
    }

    var ph = state.game.phase;
    // Reset pending vote when leaving TURN_SUBMISSION or when step changes
    if (ph !== "TURN_SUBMISSION") resetPendingVote();
    if (ph === "LOBBY") {
      renderLobby();
    } else if (ph === "NARRATOR_ORDERING") {
      renderNarratorOrdering();
    } else if (ph === "TURN_SUBMISSION") {
      renderTurnSubmission();
    } else if (ph === "REVEAL_VOTES") {
      renderRevealVotes();
    } else if (ph === "SCORING") {
      renderScoring();
    } else if (
      ph === "REVEAL_NARRATOR" ||
      ph === "NEXT_ROUND"
    ) {
      renderWaiting("Loading…");
    } else if (ph === "LEADERBOARD") {
      renderLeaderboard();
    } else {
      renderWaiting("This phase is not shown in the companion yet.");
    }
  }

  // Ask for confirmation before any "Leave" button runs its own handler.
  // Capture phase on document fires before the button's onclick; stopping
  // propagation there cancels the leave.
  document.addEventListener(
    "click",
    function (ev) {
      var t = ev.target;
      if (!t || t.id !== "btn-leave") return;
      // The host must hand over the role before leaving: show the chooser.
      if (isMainHost() && state.game.players.length > 1) {
        ev.stopPropagation();
        ev.preventDefault();
        state.leaveChooserOpen = true;
        renderOverlay();
        return;
      }
      if (!window.confirm("Vuoi davvero uscire dalla partita?")) {
        ev.stopPropagation();
        ev.preventDefault();
      }
    },
    true
  );

  function boot() {
    // Check for deep-link path /join/{game_id} (from a scanned QR code).
    // Pre-fill the room code field and clean the URL so that a refresh
    // or share no longer re-triggers the join flow.
    var pathMatch = location.pathname.match(/^\/join\/([0-9a-fA-F]{1,32})(?:\/|$)/);
    if (pathMatch) {
      state._pendingJoinId = pathMatch[1].toUpperCase();
      history.replaceState(null, "", "/");
    }

    // Deep-link /rejoin/{code} (host-generated QR): redeem the single-use code
    // and take over that player's seat. Any session stored in this browser is
    // replaced. On failure fall through to the normal flow and show the error.
    var rejoinMatch = location.pathname.match(/^\/rejoin\/([0-9a-fA-F]{1,64})(?:\/|$)/);
    if (rejoinMatch) {
      history.replaceState(null, "", "/");
      api("/claim_rejoin", { code: rejoinMatch[1] })
        .then(function (data) {
          clearSession();
          state.gameId = data.game_id;
          state.playerId = data.player_id;
          state.recoveryToken = data.recovery_token;
          state.game = data.game;
          saveSession();
          render();
        })
        .catch(function (e) {
          showError(e.message);
          render();
        });
      return;
    }

    var gid = localStorage.getItem(STORAGE_GAME);
    var pid = localStorage.getItem(STORAGE_PLAYER);
    var tok = localStorage.getItem(STORAGE_TOKEN);
    if (gid && pid) {
      state.gameId = gid;
      state.playerId = pid;
      state.recoveryToken = tok;
      state.game = null;
      state.reconnecting = !!tok;
    }
    render();
  }

  boot();
})();
