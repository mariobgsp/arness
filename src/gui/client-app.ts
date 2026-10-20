/**
 * The cockpit client, as a string.
 *
 * A string rather than a module because there is no bundler and no build step:
 * the server inlines this into the page. That is the honest shape for a
 * no-build front-end — one file, fully readable, nothing generated.
 *
 * Hard constraints, all deliberate:
 *   - no framework, no import, no external request. The CSP forbids it and the
 *     code does not attempt it.
 *   - no `eval` / `new Function`, so the CSP needs no `unsafe-eval`.
 *   - colour only ever via `var(--a-*)`, so the server's theme is the only
 *     source of colour and omarchy themes this like any other application.
 *   - the token is read from the URL FRAGMENT and immediately cleared with
 *     `history.replaceState`, so it does not linger in a bookmark or a
 *     screenshot of the address bar.
 */

export const CLIENT_JS = String.raw`
(function () {
  "use strict";

  // ---- token handshake -----------------------------------------------------
  // The authed flag gates every /api read. The server answers 404 to an
  // unauthenticated caller, so a read that runs before the cookie lands gets a
  // JSON error body where it expected state — which is how the header came to
  // render "undefined" and the transcript came up empty on a fresh launch.
  var authed = false;
  var pending = [];
  function releaseAuth() {
    authed = true;
    var queued = pending;
    pending = [];
    for (var i = 0; i < queued.length; i++) queued[i]();
  }
  var token = (location.hash || "").replace(/^#/, "");
  if (token) {
    history.replaceState(null, "", location.pathname);
    fetch("/auth", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: token }),
    }).then(function () { releaseAuth(); })
      .catch(function () { setStatus("authentication failed"); });
  } else {
    // Already authenticated (a reload keeps the cookie, the fragment is gone).
    releaseAuth();
  }

  // ---- tiny DOM helpers ----------------------------------------------------
  function $(id) { return document.getElementById(id); }
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = String(text);
    return n;
  }
  function setStatus(s) { $("status").textContent = s; }

  // Inline code spans and **bold**, the two marks that carry most of the
  // meaning in a transcript. Built as spans from text nodes — the same shape as
  // the <<>> highlight in search results, and for the same reason: server text
  // is text, never markup, so nothing here can inject an element. A tick is
  // written \x60 because this whole client is a template literal.
  var TICK = String.fromCharCode(96);
  function rich(node, text) {
    var parts = String(text).split(new RegExp("(\\x60[^\\x60\\n]+\\x60|\\*\\*[^*\\n]+\\*\\*)", "g"));
    for (var i = 0; i < parts.length; i++) {
      var p = parts[i];
      if (p === "") continue;
      if (p.charAt(0) === TICK && p.length > 2)
        node.appendChild(el("code", null, p.slice(1, -1)));
      else if (p.slice(0, 2) === "**" && p.length > 4)
        node.appendChild(el("strong", null, p.slice(2, -2)));
      else
        node.appendChild(document.createTextNode(p));
    }
  }

  var stream = null;
  var state = null;
  var view = "chat";

  // ---- tabs ----------------------------------------------------------------
  function show(name) {
    view = name;
    $("pane-chat").hidden = name !== "chat";
    $("pane-graph").hidden = name !== "graph";
    $("pane-sessions").hidden = name !== "sessions";
    $("pane-connect").hidden = name !== "connect";
    $("tab-chat").setAttribute("aria-pressed", String(name === "chat"));
    $("tab-graph").setAttribute("aria-pressed", String(name === "graph"));
    $("tab-sessions").setAttribute("aria-pressed", String(name === "sessions"));
    $("tab-connect").setAttribute("aria-pressed", String(name === "connect"));
    if (name === "graph") refreshGraph();
    if (name === "sessions") refreshSessions();
    if (name === "connect") initConnect();
  }
  $("tab-chat").onclick = function () { show("chat"); };
  $("tab-graph").onclick = function () { show("graph"); };
  $("tab-sessions").onclick = function () { show("sessions"); };
  $("tab-connect").onclick = function () { show("connect"); };

  // ---- window chrome (desktop shell only) --------------------------------
  // The server renders these buttons only when the desktop shell started it,
  // so the browser cockpit never carries controls it cannot act on. The Tauri
  // bridge is injected before any page script, which is why a page CSP of
  // default-src none does not gate it; the guard below exists so that if that
  // ever stops being true the buttons go visibly dead instead of quietly so.
  //
  // Every control goes through one Rust command rather than the JS window API,
  // so the crate stays the only place a window is ever touched. That also
  // settles decoration state: Tauri has set_decorations with no getter, so
  // "frameless or not" is a fact only the shell can hold.
  var WINDOW_ACTIONS = ["minimize", "maximize", "close", "decorations"];
  var bridge = window.__TAURI__ && window.__TAURI__.core;

  function windowAction(action) {
    return bridge.invoke("window_action", { action: action });
  }

  function bindWindowButton(button) {
    var name = button.getAttribute("data-window");
    // The name comes from markup, so it is matched against a fixed list
    // rather than handed straight to the bridge.
    if (WINDOW_ACTIONS.indexOf(name) < 0) return;
    if (!bridge) { button.disabled = true; return; }
    button.onclick = function () { windowAction(name); };
  }

  var chromeButtons = document.querySelectorAll("#chrome [data-window]");
  for (var w = 0; w < chromeButtons.length; w++) bindWindowButton(chromeButtons[w]);

  // The way back out of frameless: a frameless window gives up the
  // compositor's own resize and snap behaviour, so ctrl-shift-d restores the
  // real titlebar. Without it there is no path back once the buttons work.
  if (bridge) {
    document.addEventListener("keydown", function (e) {
      if (!e.ctrlKey || !e.shiftKey || e.key.toLowerCase() !== "d") return;
      e.preventDefault();
      windowAction("decorations");
    });
  }

  // ---- transcript ----------------------------------------------------------
  function appendMsg(kind, text, ok) {
    var box = $("transcript");
    var cls = "msg " + kind;
    var node = el("p", cls);
    if (kind === "tool") {
      node.appendChild(el("span", ok ? "ok" : "bad", (ok ? "✓ " : "✗ ") + text));
    } else {
      rich(node, text);
    }
    box.appendChild(node);
    box.scrollTop = box.scrollHeight;
  }

  // A streamed reply is plain text while it streams: re-parsing on every delta
  // would reflow a half-written mark and flicker the line. Once the turn ends
  // it is marked up like every other message.
  function settleStream() {
    var live = $("transcript").querySelectorAll(".msg[data-stream]");
    for (var i = 0; i < live.length; i++) {
      var raw = live[i].textContent;
      live[i].textContent = "";
      rich(live[i], raw);
      live[i].removeAttribute("data-stream");
    }
  }

  // ---- graph ---------------------------------------------------------------
  function svgEl(tag, attrs) {
    var n = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (var k in attrs) if (attrs.hasOwnProperty(k)) n.setAttribute(k, attrs[k]);
    return n;
  }
  function fmt(n) {
    if (n === null || n === undefined) return "—";
    var v = Math.round(n);
    if (v < 1000) return String(v);
    if (v < 100000) return (v / 1000).toFixed(1) + "k";
    return Math.round(v / 1000) + "k";
  }

  function drawGraph(payload) {
    var layout = payload.layout, model = payload.model;
    var svg = $("graph");
    while (svg.firstChild) svg.removeChild(svg.firstChild);
    svg.setAttribute("viewBox", "0 0 " + layout.width + " " + layout.height);
    svg.setAttribute("height", String(Math.min(layout.height, 320)));

    var byId = {};
    for (var i = 0; i < layout.nodes.length; i++) byId[layout.nodes[i].id] = layout.nodes[i];

    for (var e = 0; e < layout.edges.length; e++) {
      var ed = layout.edges[e];
      var a = byId[ed.from], b = byId[ed.to];
      if (!a || !b) continue;
      var x1 = a.x + a.w, y1 = ed.y1, x2 = b.x, y2 = ed.y2;
      var cls = "edge";
      if (ed.expected) cls += " expected";
      else if (ed.weight > 0) cls += " reread";
      var path = svgEl("path", {
        class: cls,
        d: "M" + x1 + "," + y1 + " C" + (x1 + 20) + "," + y1 + " " + (x2 - 20) + "," + y2 + " " + x2 + "," + y2,
      });
      svg.appendChild(path);
      if (ed.weight > 0) {
        var lbl = svgEl("text", { x: (x1 + x2) / 2, y: (y1 + y2) / 2 - 3, "text-anchor": "middle" });
        lbl.setAttribute("class", "sub");
        lbl.textContent = "−" + fmt(ed.weight);
        svg.appendChild(lbl);
      }
    }

    for (var n = 0; n < layout.nodes.length; n++) {
      var nd = layout.nodes[n];
      var g = svgEl("g", { class: "node" });
      if (nd.cacheMiss && !nd.figureSwitch) g.setAttribute("class", "node miss");
      else if (nd.figureSwitch) g.setAttribute("class", "node switch");
      g.appendChild(svgEl("rect", { x: nd.x, y: nd.y, width: nd.w, height: nd.h }));

      var t1 = svgEl("text", { x: nd.x + 6, y: nd.y + 13 });
      t1.textContent = "#" + nd.seq + (nd.scope === "turn" ? " turn" : "");
      g.appendChild(t1);

      var t2 = svgEl("text", { x: nd.x + 6, y: nd.y + 25, class: "sub" });
      t2.textContent = fmt(nd.cachedRead) + " cached / " + fmt(nd.missed) + " missed";
      g.appendChild(t2);

      // The cache-hit proportion, drawn as a filled bar: the single number the
      // whole optimizer exists to move.
      var ratio = nd.input > 0 ? nd.cachedRead / nd.input : 0;
      if (ratio > 0) {
        g.appendChild(svgEl("rect", {
          class: "hit", x: nd.x + 2, y: nd.y + nd.h - 4,
          width: Math.max(1, (nd.w - 4) * ratio), height: 2,
        }));
      }
      var title = svgEl("title", {});
      title.textContent =
        "call #" + nd.seq + "\nmodel " + nd.model +
        "\ninput " + nd.input + " (cached " + nd.cachedRead + ", missed " + nd.missed + ")" +
        "\noutput " + nd.output + " (reasoning " + nd.reasoning + ")" +
        "\ncompression " + fmt(nd.rtkSavedTokens) + " tokens" +
        (nd.reason ? "\ncache: " + nd.reason : "");
      g.appendChild(title);
      svg.appendChild(g);
    }

    var t = model.totals, tb = $("graph-totals");
    while (tb.firstChild) tb.removeChild(tb.firstChild);
    var rows = [
      ["provider calls", fmt(t.calls)],
      ["input tokens", fmt(t.input)],
      ["served from cache", fmt(t.cachedRead)],
      ["missed", fmt(t.missed)],
      ["compression saved", fmt(t.rtkSavedTokens) + " tok"],
      ["cache misses", fmt(t.cacheMisses)],
      ["figure switches", fmt(t.figureSwitches)]
    ];
    for (var r = 0; r < rows.length; r++) {
      var tr = document.createElement("tr");
      var th = el("th", null, rows[r][0]);
      var td = el("td", "num", rows[r][1]);
      tr.appendChild(th); tr.appendChild(td);
      tb.appendChild(tr);
    }
  }

  function refreshGraph() {
    fetch("/api/graph").then(function (r) { return r.json(); })
      .then(drawGraph).catch(function () {});
  }

  // ---- sessions & search ---------------------------------------------------
  function refreshSessions() {
    fetch("/api/sessions").then(function (r) { return r.json(); })
      .then(function (d) {
        var tb = $("sessions");
        while (tb.firstChild) tb.removeChild(tb.firstChild);
        if (!d.sessions.length) {
          tb.appendChild(el("tr")).appendChild(
            el("td", "empty", "no sessions indexed yet — run arness reindex"));
          return;
        }
        for (var i = 0; i < d.sessions.length; i++) {
          var s = d.sessions[i];
          var tr = document.createElement("tr");
          tr.appendChild(el("td", null, s.figure || "(no figure)"));
          var td2 = el("td", "num", s.turns + "t / " + s.eventCount + "e");
          tr.appendChild(td2);
          tr.appendChild(el("td", null, (s.lastEventAt || "").slice(0, 19).replace("T", " ")));
          tb.appendChild(tr);
        }
      }).catch(function () {});
  }

  var searchTimer = null;
  $("search").addEventListener("input", function () {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(function () {
      var q = $("search").value.trim();
      var box = $("hits");
      while (box.firstChild) box.removeChild(box.firstChild);
      if (!q) return;
      fetch("/api/search?q=" + encodeURIComponent(q))
        .then(function (r) { return r.json(); })
        .then(function (d) {
          if (!d.hits.length) { box.appendChild(el("div", "empty", "no matches")); return; }
          for (var i = 0; i < d.hits.length; i++) {
            var h = d.hits[i];
            var div = el("div", "hit");
            div.appendChild(el("div", "meta",
              h.kind + " · " + (h.figure || "no figure") + " · " + h.branch));
            var snip = el("div", null);
            // The server marks matches with << >>; render them as <mark> without
            // ever assigning server HTML to innerHTML.
            var parts = String(h.snip).split(/(<<|>>)/);
            var open = false;
            for (var p = 0; p < parts.length; p++) {
              if (parts[p] === "<<") { open = true; continue; }
              if (parts[p] === ">>") { open = false; continue; }
              if (open) snip.appendChild(el("mark", null, parts[p]));
              else snip.appendChild(document.createTextNode(parts[p]));
            }
            div.appendChild(snip);
            box.appendChild(div);
          }
        }).catch(function () {});
    }, 120);
  });

  // ---- send ----------------------------------------------------------------
  function send() {
    var input = $("input");
    var text = input.value.trim();
    if (!text) return;
    input.value = "";
    appendMsg("user", text);
    $("send").disabled = true;
    fetch("/api/turn", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: text }),
    }).catch(function (err) {
      appendMsg("error", String(err));
      $("send").disabled = false;
    });
  }
  $("send").onclick = send;
  // The composer grows with the turn instead of scrolling inside a fixed box.
  function grow() {
    var box = $("input");
    box.style.height = "auto";
    box.style.height = Math.min(box.scrollHeight, 260) + "px";
  }
  $("input").addEventListener("input", grow);
  $("input").addEventListener("keydown", function (e) {
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); }
  });

  // ---- status line ---------------------------------------------------------
  function renderStatus(s) {
    if (!s) return;
    var parts = [];
    if (s.model) parts.push(s.model);
    if (s.figure) parts.push("figure:" + s.figure);
    parts.push("ctx " + (s.contextPercent || 0) + "%");
    if (s.totals) parts.push(fmt(s.totals.input) + " in / " + fmt(s.totals.output) + " out");
    if (s.totals && s.totals.cachedRead > 0) parts.push(fmt(s.totals.cachedRead) + " cached");
    if (s.turnLine) parts.push(s.turnLine);
    if (s.optimizerLine) parts.push(s.optimizerLine);
    setStatus(parts.join(" · "));
  }

  // ---- event stream --------------------------------------------------------
  function connect() {
    if (stream) stream.close();
    stream = new EventSource("/events");
    stream.addEventListener("delta", function (e) {
      var d = JSON.parse(e.data);
      var box = $("transcript");
      var last = box.lastElementChild;
      if (last && last.dataset.stream === "1") {
        last.textContent += d.text;
      } else {
        var p = el("p", "msg assistant", d.text);
        p.dataset.stream = "1";
        box.appendChild(p);
      }
      box.scrollTop = box.scrollHeight;
    });
    stream.addEventListener("transcript", function (e) {
      var d = JSON.parse(e.data);
      if (d.append && d.append.kind === "tool_result")
        appendMsg("tool", d.append.name, d.append.ok);
      else if (d.events) {
        var box = $("transcript");
        while (box.firstChild) box.removeChild(box.firstChild);
        for (var i = 0; i < d.events.length; i++) {
          var ev = d.events[i];
          if (ev.kind === "user_message") appendMsg("user", ev.text);
          else if (ev.kind === "assistant_message") appendMsg("assistant", ev.text);
          else if (ev.kind === "tool_result") appendMsg("tool", ev.text, ev.ok);
          else if (ev.kind === "error") appendMsg("error", ev.text);
        }
      }
    });
    stream.addEventListener("status", function (e) { renderStatus(JSON.parse(e.data)); });
    stream.addEventListener("graph", function (e) {
      var d = JSON.parse(e.data);
      if (view === "graph") drawGraph(d);
    });
    stream.addEventListener("notice", function (e) {
      appendMsg("notice", JSON.parse(e.data).message);
    });
    stream.addEventListener("error", function (e) {
      if (e.data) appendMsg("error", JSON.parse(e.data).message);
    });
    stream.addEventListener("done", function () {
      settleStream();
      $("send").disabled = false;
    });
  }

  // ---- connect ------------------------------------------------------------
  // Two steps against one endpoint, so a wrong key is proven before anything
  // is written: the first POST sends the key and gets a model list back, the
  // second names a model and commits both the key and the config.
  // Colour comes from a class, never an inline style: the old form reached for a
  // --warn custom property that does not exist — the theme spells it --a-warning
  // — so every failure fell back to a hardcoded colour.
  function connectMsg(text, ok) {
    var box = $("connect-msg");
    box.textContent = text;
    box.className = ok ? "ok" : "bad";
  }

  function postConnect(body) {
    return fetch("/api/connect", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
      .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); })
      .then(function (res) {
        if (!res.ok) throw new Error(res.d && res.d.error ? res.d.error : "request failed");
        return res.d;
      });
  }

  var connectLoaded = false;

  function initConnect() {
    if (connectLoaded) return;
    connectLoaded = true;
    fetch("/api/connect").then(function (r) { return r.json(); }).then(function (d) {
      var sel = $("connect-provider");
      sel.textContent = "";
      var names = Object.keys(d.presets || {});
      names.push("custom");
      for (var i = 0; i < names.length; i++) {
        var opt = document.createElement("option");
        opt.value = names[i];
        opt.textContent = names[i] === "custom" ? "custom (needs a base URL)" : names[i];
        sel.appendChild(opt);
      }
      if (d.current && d.current.provider) sel.value = d.current.provider;
      $("connect-now").textContent =
        "now: " + (d.current.provider || "none") + " / " + (d.current.model || "no model") +
        (d.hasKey && d.hasKey.length ? " · keys stored: " + d.hasKey.join(", ") : " · no key stored");
    }).catch(function () { connectMsg("could not reach the server", false); });
  }

  $("connect-list").onclick = function () {
    var provider = $("connect-provider").value;
    var baseUrl = $("connect-url").value.trim();
    var key = $("connect-key").value.trim();
    if (provider === "custom" && baseUrl === "") {
      connectMsg("a custom provider needs a base URL", false);
      return;
    }
    if (key === "") { connectMsg("an API key is required", false); return; }
    $("connect-list").disabled = true;
    connectMsg("asking the provider…", true);
    postConnect({ provider: provider, baseUrl: baseUrl, key: key })
      .then(function (d) {
        var sel = $("connect-model");
        sel.textContent = "";
        for (var i = 0; i < d.models.length; i++) {
          var opt = document.createElement("option");
          opt.value = d.models[i];
          opt.textContent = d.models[i];
          sel.appendChild(opt);
        }
        $("connect-go").disabled = false;
        connectMsg(d.models.length + " models · choose one, then activate", true);
      })
      .catch(function (err) { connectMsg(err.message, false); })
      .finally(function () { $("connect-list").disabled = false; });
  };

  $("connect-go").onclick = function () {
    var provider = $("connect-provider").value;
    var model = $("connect-model").value;
    var key = $("connect-key").value.trim();
    $("connect-go").disabled = true;
    postConnect({ provider: provider, baseUrl: $("connect-url").value.trim(), key: key, model: model })
      .then(function (d) {
        // The key leaves the DOM the moment it is stored: the server keeps it,
        // this page must not keep a second copy in a form field.
        $("connect-key").value = "";
        connectMsg("connected " + d.provider + " → " + d.model, true);
      })
      .catch(function (err) { connectMsg(err.message, false); })
      .finally(function () { $("connect-go").disabled = false; });
  };

  // ---- boot ----------------------------------------------------------------
  // The token handshake and the first fetches race each other: the cookie is
  // only set once POST /auth resolves, and the API answers 404 to an
  // unauthenticated caller. So the boot reads go through afterAuth, which waits
  // for the handshake instead of racing it. Without that wait the header
  // rendered the literal string "undefined" and the transcript came back empty.
  function afterAuth(fn) {
    if (!authed) { pending.push(fn); return; }
    fn();
  }
  afterAuth(function () {
    fetch("/api/state").then(function (r) { return r.json(); }).then(function (s) {
      if (!s || typeof s.cwd !== "string") return; // not the state payload
      state = s;
      $("who").textContent =
        (s.figure ? "figure " + s.figure + " · " : "") + s.cwd;
      renderStatus(s.status);
      setStatus("ready · enter to send");
    }).catch(function () { setStatus("could not reach the server"); });
  });
  afterAuth(function () {
    fetch("/api/session").then(function (r) { return r.json(); }).then(function (d) {
      if (!d || !d.events) return;
      for (var i = 0; i < d.events.length; i++) {
        var ev = d.events[i];
        if (ev.kind === "user_message") appendMsg("user", ev.text);
        else if (ev.kind === "assistant_message") appendMsg("assistant", ev.text);
        else if (ev.kind === "tool_result") appendMsg("tool", ev.text, ev.ok);
      }
    }).catch(function () {});
  });
  // The event stream is a GET like any other, so it waits for the cookie too.
  afterAuth(connect);
})();
`;
