(function () {
  "use strict";
  var csrf = (document.querySelector('meta[name="csrf"]') || {}).content || "";
  function headers() {
    return { "X-CSRF-Token": csrf, "Content-Type": "application/json" };
  }
  function post(url, body) {
    return fetch(url, { method: "POST", credentials: "same-origin", headers: headers(), body: JSON.stringify(body || {}) });
  }
  async function readResponse(response) {
    var data = {};
    try { data = await response.json(); } catch (_) {}
    if (!response.ok) throw new Error(data.error || data.message || "Request failed");
    return data;
  }
  function setMessage(text) {
    var status = document.getElementById("flow-status");
    if (status) status.textContent = text;
  }
  var pollTimer = null;
  var pollStarted = 0;
  var pollErrors = 0;
  var polling = false;
  var currentKind = "";
  function stopPolling() {
    if (pollTimer) clearTimeout(pollTimer);
    pollTimer = null;
    polling = false;
  }
  function showFlow(flow) {
    var panel = document.getElementById("flow");
    if (!panel || !flow) return;
    panel.hidden = false;
    panel.dataset.flow = JSON.stringify(flow);
    currentKind = flow.kind;
    var step = document.getElementById("flow-step");
    if (step) step.textContent = flow.kind === "register" ? "Step 1 of 2: create the Lark app" : "Step 2 of 2: authorize access";
    var link = document.getElementById("flow-link");
    if (!link && typeof flow.verificationUrl === "string" && flow.verificationUrl.indexOf("https://") === 0) {
      link = document.createElement("a");
      link.id = "flow-link";
      link.className = "button primary";
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      panel.insertBefore(link, panel.children[1]);
    }
    if (link) {
      if (typeof flow.verificationUrl === "string" && flow.verificationUrl.indexOf("https://") === 0) {
        link.href = flow.verificationUrl;
        link.hidden = false;
        link.textContent = "Open Lark";
      } else {
        link.hidden = true;
      }
    }
    var code = document.getElementById("flow-code");
    var wrap = document.getElementById("flow-code-wrap");
    if (code) code.textContent = flow.userCode || "";
    if (wrap) wrap.hidden = !flow.userCode;
  }
  function schedule(delay) {
    if (!polling) return;
    if (pollTimer) clearTimeout(pollTimer);
    pollTimer = setTimeout(poll, delay);
  }
  // Keeps polling while the tab is in the background (the owner is approving in the Lark tab);
  // the server rate-limits upstream polls, so this is cheap.
  async function poll() {
    pollTimer = null;
    if (!polling) return;
    if (Date.now() - pollStarted >= 30 * 60 * 1000) {
      stopPolling();
      setMessage("This connection attempt timed out. Start again.");
      return;
    }
    try {
      var data = await readResponse(await post("/api/lark/poll", {}));
      pollErrors = 0;
      if (data.state === "connected" || data.state === "idle") {
        stopPolling();
        setMessage("Connected. Reloading…");
        location.reload();
        return;
      }
      if (data.state === "failed") {
        stopPolling();
        setMessage(data.message || "Authorization failed");
        return;
      }
      if (data.state === "pending") {
        var previous = currentKind;
        showFlow(data.flow);
        if (previous === "register" && data.flow.kind === "authorize") {
          setMessage("Lark app created. Click “Open Lark” again and approve access (step 2 of 2).");
        } else if (data.note) {
          setMessage("Waiting for approval in Lark… (" + data.note + ")");
        }
      }
    } catch (error) {
      pollErrors++;
      if (pollErrors > 10) {
        stopPolling();
        setMessage("Lost contact with the server. Reload the page to continue.");
        return;
      }
      setMessage((error.message || "Network error") + " — retrying…");
    }
    schedule(3000);
  }
  function startPolling(flow) {
    stopPolling();
    polling = true;
    pollStarted = Date.now();
    pollErrors = 0;
    showFlow(flow);
    setMessage(flow.kind === "register"
      ? "Click “Open Lark”, sign in if asked and approve creating the app. This page updates by itself."
      : "Click “Open Lark” and approve access. This page updates by itself.");
    schedule(3000);
  }
  async function beginConnect(button) {
    button.disabled = true;
    var opt = document.getElementById("opt-in");
    var body = { include_opt_in: !!(opt && opt.checked) };
    if (button.id === "connect") {
      var brand = document.getElementById("brand");
      body.brand = brand ? brand.value : "lark";
    } else {
      body.reauthorize = true;
      var scopes = (button.dataset.addScopes || "").trim();
      body.add_scopes = scopes ? scopes.split(/\s+/) : [];
    }
    try {
      var data = await readResponse(await post("/api/lark/connect", body));
      startPolling(data.flow);
    } catch (error) {
      setMessage(error.message || "Network error");
    } finally {
      button.disabled = false;
    }
  }
  var connect = document.getElementById("connect");
  if (connect) connect.addEventListener("click", function () { beginConnect(connect); });
  document.querySelectorAll("#reauthorize").forEach(function (button) {
    button.addEventListener("click", function () { beginConnect(button); });
  });
  var cancel = document.getElementById("cancel");
  if (cancel) cancel.addEventListener("click", async function () {
    try { await readResponse(await post("/api/lark/cancel", {})); location.reload(); }
    catch (error) { setMessage(error.message || "Network error"); }
  });
  var disconnect = document.getElementById("disconnect");
  if (disconnect) disconnect.addEventListener("click", async function () {
    if (!confirm("Disconnect Lark?")) return;
    try { await readResponse(await post("/api/lark/disconnect", {})); location.reload(); }
    catch (error) { setMessage(error.message || "Network error"); }
  });
  document.querySelectorAll("[data-revoke]").forEach(function (button) {
    button.addEventListener("click", async function () {
      if (!confirm("Revoke this client?")) return;
      try {
        await readResponse(await post("/api/clients/revoke", { client_id: button.dataset.revoke }));
        location.reload();
      } catch (_) {}
    });
  });
  async function copyText(text, button) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) await navigator.clipboard.writeText(text);
      else {
        var area = document.createElement("textarea");
        area.value = text;
        document.body.appendChild(area);
        area.select();
        document.execCommand("copy");
        area.remove();
      }
      var old = button.textContent;
      button.textContent = "Copied";
      setTimeout(function () { button.textContent = old; }, 1500);
    } catch (_) {}
  }
  document.querySelectorAll("[data-copy]").forEach(function (button) {
    button.addEventListener("click", function () {
      var selector = button.dataset.copy;
      var target;
      if (selector === "next") target = button.parentElement && button.parentElement.querySelector("code");
      else target = document.querySelector(selector);
      copyText(target ? (target.value !== undefined ? target.value : target.textContent) : "", button);
    });
  });
  function relative(diff) {
    var abs = Math.abs(diff);
    var units = [[86400000, "day"], [3600000, "hour"], [60000, "minute"]];
    for (var i = 0; i < units.length; i++) {
      var amount = Math.round(abs / units[i][0]);
      if (amount >= 1) return (diff >= 0 ? "in " : "") + amount + " " + units[i][1] + (amount === 1 ? "" : "s") + (diff < 0 ? " ago" : "");
    }
    return "just now";
  }
  document.querySelectorAll("[data-ts]").forEach(function (element) {
    var seconds = Number(element.dataset.ts);
    if (!Number.isFinite(seconds)) return;
    var date = new Date(seconds * 1000);
    var full = date.toLocaleString();
    var diff = date.getTime() - Date.now();
    if (element.dataset.tsStyle === "relative") {
      element.textContent = relative(diff);
      element.title = full;
      return;
    }
    var days = Math.abs(diff) / 86400000;
    element.textContent = days < 365 ? full + " (" + relative(diff) + ")" : full;
  });
  document.querySelectorAll("form").forEach(function (form) {
    form.addEventListener("submit", function (event) {
      var password = form.elements.namedItem("password");
      var confirm = form.elements.namedItem("confirm");
      if (password && confirm && password.value !== confirm.value) {
        event.preventDefault();
        confirm.setCustomValidity("Passwords do not match");
        confirm.reportValidity();
      } else if (confirm) confirm.setCustomValidity("");
    });
  });
  var setupToken = document.querySelector("#setup_token");
  if (setupToken && location.hash.indexOf("#token=") === 0) {
    setupToken.value = decodeURIComponent(location.hash.slice(7));
    history.replaceState(null, "", location.pathname + location.search);
  }
  // When the owner comes back from the Lark tab, check immediately.
  document.addEventListener("visibilitychange", function () {
    if (!document.hidden && polling) schedule(0);
  });
  var initial = document.getElementById("flow");
  if (initial && initial.dataset.flow) {
    try { startPolling(JSON.parse(initial.dataset.flow)); } catch (_) {}
  }
})();
