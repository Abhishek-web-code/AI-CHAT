const API = "/api";
const $ = (id) => document.getElementById(id);
// Ids are numbers from the API but strings in <select> values and data-* attributes.
const sameId = (a, b) => a != null && b != null && a !== "" && b !== "" && String(a) === String(b);

const state = {
  token: localStorage.getItem("token"),
  user: null,
  sessions: [],
  current: null,
  kbs: [],
  currentKb: null,
  mode: "login",
  busy: false,
  pollTimer: null,
  pending: [], // images waiting to be sent: { dataUrl }
  pendingDocs: [], // files waiting to be sent: { name, status: "uploading" | "ready" | "error", info?, error? }
};

const DOC_EXT = [".pdf", ".docx", ".pptx", ".txt", ".md", ".csv", ".xlsx"];
const MAX_DOCS = 5;
const isDocFile = (f) => DOC_EXT.some((e) => f.name.toLowerCase().endsWith(e));

const MAX_IMAGES = 4;
const MAX_SIDE = 1600; // downscale big photos/screenshots before upload
const blobCache = new Map(); // attachment url -> object URL

const BOT_ICON = '<svg viewBox="0 0 24 24"><path d="M12 3l2 5.5L19.5 10.5 14 12.5 12 18l-2-5.5L4.5 10.5 10 8.5z"/></svg>';
const COPY_ICON = '<svg viewBox="0 0 24 24" class="ico"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg>';

// ================= Theme =================
function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  localStorage.setItem("theme", theme);
}
applyTheme(localStorage.getItem("theme") || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"));
$("theme-toggle").onclick = () => applyTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark");

// ================= Helpers =================
async function api(path, options = {}) {
  const isForm = options.body instanceof FormData;
  const res = await fetch(API + path, {
    ...options,
    headers: {
      ...(!isForm && { "Content-Type": "application/json" }),
      ...(state.token && { Authorization: "Bearer " + state.token }),
      ...options.headers,
    },
  });
  if (res.status === 401 && state.token) {
    const msg = (await res.json().catch(() => ({}))).message || "Session expired, please login again";
    logout(msg);
    throw new Error(msg);
  }
  if (res.status === 204) return null;
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const fieldErrors = body.errors?.fieldErrors;
    const detail = fieldErrors ? Object.values(fieldErrors).flat().join(", ") : "";
    throw new Error(detail || body.message || "Request failed (" + res.status + ")");
  }
  return body.data;
}

const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
};
const fmtSize = (b) => (b < 1024 ? b + " B" : b < 1048576 ? (b / 1024).toFixed(1) + " KB" : (b / 1048576).toFixed(1) + " MB");
const initials = (u) => (u?.name || u?.email || "?").split(/[\s@.]+/).filter(Boolean).slice(0, 2).map((p) => p[0].toUpperCase()).join("");
const firstName = (u) => (u?.name ? u.name.split(" ")[0] : (u?.email || "").split("@")[0]);

// ================= Markdown (safe: HTML is escaped first) =================
const escapeHtml = (s) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

function inline(s) {
  const codes = [];
  s = s.replace(/`([^`]+)`/g, (_, c) => { codes.push(c); return "\u0000" + (codes.length - 1) + "\u0000"; });
  s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  s = s.replace(/(^|[^*\w])\*([^*\n]+)\*(?!\w)/g, "$1<em>$2</em>");
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
  s = s.replace(/ ?\[V\d+\]/g, ""); // verified-answer markers (shown as a ✅ source instead)
  s = s.replace(/\[(\d{1,2})\]/g, '<sup class="cite">$1</sup>');
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => "<code>" + codes[i] + "</code>");
}

const isTableRow = (l) => /^\s*\|.*\|\s*$/.test(l);
const isTableSep = (l) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(l);
const isBullet = (l) => /^\s*[-*•]\s+/.test(l);
const isNumbered = (l) => /^\s*\d+[.)]\s+/.test(l);
const isBlockStart = (l, next) =>
  /^```/.test(l) || /^#{1,4}\s/.test(l) || isBullet(l) || isNumbered(l) || /^&gt;\s?/.test(l) || (isTableRow(l) && next != null && isTableSep(next));
const cells = (l) => l.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => inline(c.trim()));

// ---- Math: $...$, $$...$$, \(...\), \[...\] rendered with KaTeX ----
function renderMath(tex, display) {
  if (!window.katex) return escapeHtml(display ? "$$" + tex + "$$" : "$" + tex + "$");
  try {
    return katex.renderToString(tex, { displayMode: display, throwOnError: false, output: "html", strict: "ignore" });
  } catch {
    return escapeHtml(tex);
  }
}

/** Replaces math with placeholders (outside code blocks) so markdown parsing doesn't touch it. */
function extractMath(src, store) {
  const put = (tex, display) => {
    store.push(renderMath(tex.trim(), display));
    return "\u0001" + (store.length - 1) + "\u0001";
  };
  return src
    .split(/(```[\s\S]*?(?:```|$))/)
    .map((part, i) => {
      if (i % 2) return part; // fenced code: leave as-is
      return part
        .replace(/\$\$([\s\S]+?)\$\$/g, (_, t) => put(t, true))
        .replace(/\\\[([\s\S]+?)\\\]/g, (_, t) => put(t, true))
        .replace(/\\\(([\s\S]+?)\\\)/g, (_, t) => put(t, false))
        // inline $...$: no space just inside the $, and no digit right after the closing $ (so "$5 and $10" stays text)
        .replace(/(^|[^\\$\w])\$(?!\s)([^$\n]+?)(?<!\s)\$(?![\w$])/g, (m, pre, t) => pre + put(t, false));
    })
    .join("");
}

function md(src) {
  const math = [];
  return mdText(extractMath(src.replace(/\r/g, ""), math)).replace(/\u0001(\d+)\u0001/g, (_, i) => math[i]);
}

function mdText(src) {
  const lines = escapeHtml(src).split("\n");
  let html = "";
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (/^```/.test(line)) {
      const buf = [];
      i++;
      while (i < lines.length && !/^```/.test(lines[i])) buf.push(lines[i++]);
      i++;
      html += "<pre><code>" + buf.join("\n") + "</code></pre>";
      continue;
    }
    if (!line.trim()) { i++; continue; }
    let m;
    if ((m = line.match(/^(#{1,4})\s+(.*)/))) {
      const level = Math.min(m[1].length + 2, 6);
      html += `<h${level}>${inline(m[2])}</h${level}>`;
      i++;
      continue;
    }
    if (/^(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) { html += "<hr>"; i++; continue; }
    if (isTableRow(line) && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      const head = cells(line);
      i += 2;
      let body = "";
      while (i < lines.length && isTableRow(lines[i])) {
        body += "<tr>" + cells(lines[i]).map((c) => "<td>" + c + "</td>").join("") + "</tr>";
        i++;
      }
      html += '<div class="table-wrap"><table><thead><tr>' + head.map((c) => "<th>" + c + "</th>").join("") + "</tr></thead><tbody>" + body + "</tbody></table></div>";
      continue;
    }
    if (isBullet(line) || isNumbered(line)) {
      const ordered = isNumbered(line);
      const test = ordered ? isNumbered : isBullet;
      let items = "";
      while (i < lines.length && test(lines[i])) {
        items += "<li>" + inline(lines[i].replace(ordered ? /^\s*\d+[.)]\s+/ : /^\s*[-*•]\s+/, "")) + "</li>";
        i++;
      }
      html += ordered ? "<ol>" + items + "</ol>" : "<ul>" + items + "</ul>";
      continue;
    }
    if (/^&gt;\s?/.test(line)) {
      const buf = [];
      while (i < lines.length && /^&gt;\s?/.test(lines[i])) buf.push(inline(lines[i++].replace(/^&gt;\s?/, "")));
      html += "<blockquote>" + buf.join("<br>") + "</blockquote>";
      continue;
    }
    const buf = [];
    while (i < lines.length && lines[i].trim() && !(buf.length && isBlockStart(lines[i], lines[i + 1]))) buf.push(inline(lines[i++]));
    html += "<p>" + buf.join("<br>") + "</p>";
  }
  return html;
}

// ================= Auth =================
// Modes: login | register | forgot (ask for a reset link) | reset (set a new password with a link)
const AUTH_TEXT = {
  login: ["Welcome back", "Log in to continue to your workspace.", "Login"],
  register: ["Create your account", "It takes less than a minute.", "Create account"],
  forgot: ["Forgot your password?", "Enter your account e-mail and we'll help you set a new password.", "Send reset link"],
  reset: ["Set a new password", "Choose a new password for your account.", "Save new password"],
};
function setMode(mode) {
  state.mode = mode;
  const [heading, sub, submit] = AUTH_TEXT[mode];
  $("auth-tabs").classList.toggle("hidden", mode === "forgot" || mode === "reset");
  $("tab-login").classList.toggle("active", mode === "login");
  $("tab-register").classList.toggle("active", mode === "register");
  $("name-field").classList.toggle("hidden", mode !== "register");
  $("email-field").classList.toggle("hidden", mode === "reset");
  $("email").required = mode !== "reset";
  $("password-field").classList.toggle("hidden", mode === "forgot");
  $("password").required = mode !== "forgot";
  $("password-label").textContent = mode === "reset" ? "New password" : "Password";
  $("password").autocomplete = mode === "login" ? "current-password" : "new-password";
  $("confirm-field").classList.toggle("hidden", mode !== "reset");
  $("password2").required = mode === "reset";
  $("forgot-row").classList.toggle("hidden", mode !== "login");
  $("back-login").classList.toggle("hidden", mode !== "forgot" && mode !== "reset");
  $("auth-submit").textContent = submit;
  $("auth-submit").disabled = false;
  $("auth-heading").textContent = heading;
  $("auth-sub").textContent = sub;
  $("auth-error").textContent = "";
  $("auth-info").classList.add("hidden");
  if (mode === "reset") { $("password").value = ""; $("password2").value = ""; }
}
$("tab-login").onclick = () => setMode("login");
$("tab-register").onclick = () => setMode("register");
$("forgot-link").onclick = () => setMode("forgot");
$("back-login").onclick = () => { state.resetToken = null; setMode("login"); };

function authInfo(text) {
  $("auth-info").textContent = text;
  $("auth-info").classList.remove("hidden");
}

/** Opened from a reset link (?reset=…): show the new-password form for it. */
async function openResetLink(token) {
  state.resetToken = token;
  // Keep the secret out of the address bar, history and Referer headers.
  history.replaceState(null, "", location.pathname);
  setMode("reset");
  $("auth-view").classList.remove("hidden");
  try {
    const info = await api("/auth/reset-password/check", { method: "POST", body: JSON.stringify({ token }) });
    $("auth-sub").textContent = "Choose a new password for " + info.email + ".";
  } catch (err) {
    state.resetToken = null;
    $("auth-error").textContent = err.message;
    $("password-field").classList.add("hidden");
    $("confirm-field").classList.add("hidden");
    $("password").required = false;
    $("password2").required = false;
    $("auth-submit").textContent = "Ask for a new link";
  }
}

$("auth-form").onsubmit = async (e) => {
  e.preventDefault();
  const btn = $("auth-submit");
  btn.disabled = true;
  $("auth-error").textContent = "";
  if (state.mode === "reset" && !state.resetToken) { setMode("forgot"); return; }
  try {
    if (state.mode === "forgot") {
      const r = await api("/auth/forgot-password", { method: "POST", body: JSON.stringify({ email: $("email").value }) });
      authInfo(r.message);
      btn.textContent = "Send again";
      return;
    }
    if (state.mode === "reset") {
      if ($("password").value !== $("password2").value) throw new Error("The two passwords are not the same.");
      const data = await api("/auth/reset-password", { method: "POST", body: JSON.stringify({ token: state.resetToken, newPassword: $("password").value }) });
      state.resetToken = null;
      state.token = data.token;
      localStorage.setItem("token", data.token);
      setMode("login");
      await enterApp();
      return;
    }
    const payload = { email: $("email").value, password: $("password").value };
    if (state.mode === "register" && $("name").value.trim()) payload.name = $("name").value.trim();
    const data = await api("/auth/" + state.mode, { method: "POST", body: JSON.stringify(payload) });
    state.token = data.token;
    localStorage.setItem("token", data.token);
    await enterApp();
  } catch (err) {
    $("auth-error").textContent = err.message;
  } finally {
    btn.disabled = false;
  }
};

function logout(message) {
  closeEntityPanel();
  state.token = null; state.user = null; state.current = null; state.sessions = [];
  $("auth-error").textContent = typeof message === "string" ? message : "";
  if ($("pw-dialog").open) $("pw-dialog").close();
  if ($("rp-dialog").open) $("rp-dialog").close();
  localStorage.removeItem("token");
  clearInterval(state.pollTimer);
  $("app-view").classList.add("hidden");
  $("auth-view").classList.remove("hidden");
  $("password").value = "";
}
$("logout").onclick = () => logout();

// ================= Change password =================
$("pw-open").onclick = () => {
  $("pw-form").reset();
  $("pw-error").textContent = "";
  $("pw-dialog").showModal();
  $("pw-current").focus();
};
$("pw-cancel").onclick = () => $("pw-dialog").close();
$("pw-form").onsubmit = async (e) => {
  e.preventDefault();
  const err = $("pw-error");
  err.textContent = "";
  if ($("pw-new").value !== $("pw-confirm").value) { err.textContent = "The new passwords do not match"; return; }
  const btn = $("pw-save");
  btn.disabled = true;
  try {
    const data = await api("/auth/change-password", {
      method: "POST",
      body: JSON.stringify({ currentPassword: $("pw-current").value, newPassword: $("pw-new").value }),
    });
    state.token = data.token; // old tokens stop working; keep this device logged in
    localStorage.setItem("token", data.token);
    $("pw-dialog").close();
    alert("Password changed. Other devices have been logged out.");
  } catch (e2) {
    err.textContent = e2.message;
  } finally {
    btn.disabled = false;
  }
};

// ================= Navigation / mobile menu =================
const closeMenu = () => $("app-view").classList.remove("menu-open");
document.querySelectorAll(".menu-btn").forEach((b) => (b.onclick = () => $("app-view").classList.add("menu-open")));
$("backdrop").onclick = closeMenu;

function showView(view) {
  $("nav-chat").classList.toggle("active", view === "chat");
  $("nav-kb").classList.toggle("active", view === "kb");
  $("nav-verified").classList.toggle("active", view === "verified");
  $("nav-admin").classList.toggle("active", view === "admin");
  $("admin-view").classList.toggle("hidden", view !== "admin");
  $("chat-view").classList.toggle("hidden", view !== "chat");
  $("kb-view").classList.toggle("hidden", view !== "kb");
  $("verified-view").classList.toggle("hidden", view !== "verified");
  closeMenu();
  if (view === "kb") loadKbs();
  else clearInterval(state.pollTimer);
  if (view === "verified") loadVerified();
  if (view === "admin") loadAdmin();
}
$("nav-chat").onclick = () => showView("chat");
$("nav-kb").onclick = () => showView("kb");
$("nav-verified").onclick = () => showView("verified");
$("nav-admin").onclick = () => showView("admin");

// ================= Sessions =================
function renderSessions() {
  const list = $("session-list");
  list.innerHTML = "";
  if (!state.sessions.length) list.append(el("li", "empty-li", "No chats yet"));
  for (const s of state.sessions) {
    const li = el("li");
    li.classList.toggle("active", sameId(s.id, state.current));
    const kbName = s.knowledgeBaseId ? state.kbs.find((k) => sameId(k.id, s.knowledgeBaseId))?.name : null;
    const icon = el("span", "s-icon", kbName ? "📚" : "💬");
    const title = el("span", "title", s.title || "New chat");
    title.title = (s.title || "New chat") + (kbName ? "\nKnowledge base: " + kbName : "");
    const del = el("button", "del", "✕");
    del.type = "button";
    del.title = "Delete chat";
    del.onclick = async (ev) => {
      ev.stopPropagation();
      if (!confirm("Delete this chat?")) return;
      await api("/chat/sessions/" + s.id, { method: "DELETE" });
      if (sameId(state.current, s.id)) { state.current = null; renderMessages([]); syncKbSelect(); }
      await loadSessions();
    };
    li.append(icon, title, del);
    li.onclick = () => { showView("chat"); openSession(s.id); };
    list.append(li);
  }
}

async function loadSessions() {
  state.sessions = await api("/chat/sessions");
  renderSessions();
}

const currentSession = () => state.sessions.find((s) => sameId(s.id, state.current));

async function openSession(id) {
  if (id !== state.current) { state.pendingDocs = []; renderPending(); }
  state.current = id;
  renderSessions();
  syncKbSelect();
  renderMessages(await api("/chat/sessions/" + id + "/messages"));
  $("input").focus();
}

async function newChat(knowledgeBaseId) {
  const body = knowledgeBaseId ? { knowledgeBaseId } : {};
  const s = await api("/chat/sessions", { method: "POST", body: JSON.stringify(body) });
  await loadSessions();
  showView("chat");
  await openSession(s.id);
}
$("new-chat").onclick = () => newChat($("kb-select").value || undefined);

// ================= KB picker =================
function renderKbSelect() {
  const sel = $("kb-select");
  const value = sel.value;
  sel.innerHTML = "";
  sel.append(new Option("🌐 General AI + web", ""));
  for (const kb of state.kbs) sel.append(new Option("📚 " + kb.name, kb.id));
  sel.value = state.kbs.some((k) => sameId(k.id, value)) ? value : "";
}

function syncKbSelect() {
  const s = currentSession();
  $("kb-select").value = s?.knowledgeBaseId || "";
  updateKbHint();
}

function updateKbHint() {
  $("kb-hint").textContent = $("kb-select").value
    ? "Answers only from this knowledge base, with sources"
    : "AI answers with live web search";
}

$("kb-select").onchange = async () => {
  updateKbHint();
  if (!state.current) { renderMessages([]); return; }
  const knowledgeBaseId = $("kb-select").value || null;
  await api("/chat/sessions/" + state.current, { method: "PATCH", body: JSON.stringify({ knowledgeBaseId }) });
  await loadSessions();
  if (!$("messages").querySelector(".row")) renderMessages([]);
};

// ================= Messages =================
/** Web results with a picture become news cards (image, headline, site, short summary); the rest stay small chips. */
function sourcesEls(sources) {
  const withImg = sources.filter((s) => s.url && s.image && /^https:\/\//.test(s.image) && /^https?:\/\//i.test(s.url));
  const out = [];
  // Knowledge-base documents that have expired or are old
  const warnings = [...new Set(sources.map((s) => s.warning).filter(Boolean))];
  if (warnings.length) {
    const box = el("div", "doc-warning");
    box.setAttribute("role", "note");
    for (const w of warnings.slice(0, 3)) box.append(el("div", null, "⚠️ " + w));
    out.push(box);
  }
  if (withImg.length) {
    const grid = el("div", "news-cards");
    for (const s of withImg.slice(0, 6)) {
      const a = el("a", "news-card");
      a.href = s.url; a.target = "_blank"; a.rel = "noopener noreferrer";
      const img = el("img"); img.src = s.image; img.alt = ""; img.loading = "lazy";
      img.onerror = () => img.remove();
      const body = el("div", "nc-body");
      const [title, site] = splitSource(s.fileName);
      body.append(el("div", "nc-title", title));
      let snip = (s.snippet || "").replace(/\s+/g, " ").trim();
      // News snippets start "Reuters · Wed Dec 16 2026 · text": show the site and date as the card's byline.
      let byline = site || hostOf(s.url);
      const m = /^([^·]{2,40}) · ([^·]{6,30}) · ?(.*)$/.exec(snip);
      if (m) { byline = m[1] + " · " + m[2].replace(/\s\d{4}$/, ""); snip = m[3]; }
      if (snip && snip.toLowerCase() !== title.toLowerCase()) body.append(el("div", "nc-snippet", snip.length > 140 ? snip.slice(0, 140).replace(/\s+\S*$/, "") + "…" : snip));
      body.append(el("div", "nc-meta", "[" + s.n + "] " + byline));
      a.append(img, body);
      grid.append(a);
    }
    out.push(grid);
  }
  out.push(sourcesEl(sources));
  return out;
}

const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, ""); } catch { return ""; } };
/** "Headline - The Hindu" -> ["Headline", "The Hindu"] */
function splitSource(name) {
  const m = /^(.*\S)\s+[-–|]\s+([^-–|]{2,40})$/.exec(name || "");
  return m ? [m[1], m[2]] : [name || "", ""];
}

function sourcesEl(sources) {
  const box = el("div", "sources");
  for (const s of sources) {
    const d = el("details", "source");
    const sum = el("summary");
    sum.innerHTML = "<b>[" + s.n + "]</b> ";
    if (s.verified) {
      d.classList.add("verified");
      sum.textContent = "✅ Verified answer";
      d.append(sum, el("p", null, s.snippet));
    } else if (s.url) {
      sum.append(document.createTextNode("🌐 " + s.fileName));
      const p = el("p", null, s.snippet + " ");
      const a = el("a", null, "Open link ↗");
      if (/^https?:\/\//i.test(s.url)) { a.href = s.url; a.target = "_blank"; a.rel = "noopener noreferrer"; }
      p.append(a);
      d.append(sum, p);
    } else {
      sum.append(document.createTextNode("📄 " + s.fileName + (s.page ? " · p." + s.page : "")));
      d.append(sum, el("p", null, s.snippet + (s.snippet.length >= 240 ? "…" : "")));
    }
    box.append(d);
  }
  return box;
}

async function copyText(text, btn) {
  try {
    if (navigator.clipboard && window.isSecureContext) await navigator.clipboard.writeText(text);
    else {
      const t = Object.assign(document.createElement("textarea"), { value: text });
      document.body.append(t); t.select(); document.execCommand("copy"); t.remove();
    }
    btn.lastChild.textContent = " Copied";
    setTimeout(() => (btn.lastChild.textContent = " Copy"), 1500);
  } catch { /* ignore */ }
}

function actionsEl(row) {
  const bar = el("div", "msg-actions");
  const copy = el("button", "chip-btn");
  copy.type = "button";
  copy.innerHTML = COPY_ICON;
  copy.append(document.createTextNode(" Copy"));
  copy.onclick = () => copyText(row.dataset.raw || "", copy);
  bar.append(copy);
  if (row.dataset.id) bar.append(...feedbackButtons(row));
  return bar;
}

// ================= Feedback (👍 / 👎 + correction) =================
const THUMB_UP = '<svg viewBox="0 0 24 24" class="ico"><path d="M7 10v11H4V10zM7 10l4-7a2 2 0 0 1 3 2l-1 5h6a2 2 0 0 1 2 2.3l-1.4 7A2 2 0 0 1 17.6 21H7"/></svg>';
const THUMB_DOWN = '<svg viewBox="0 0 24 24" class="ico"><path d="M17 14V3h3v11zM17 14l-4 7a2 2 0 0 1-3-2l1-5H5a2 2 0 0 1-2-2.3l1.4-7A2 2 0 0 1 6.4 3H17"/></svg>';

const FEEDBACK_REASONS = [
  ["wrong_fact", "❌ Wrong fact"],
  ["outdated", "🕒 Outdated"],
  ["wrong_language", "🌐 Wrong language"],
  ["off_topic", "🎯 Didn't answer my question"],
  ["incomplete", "✂️ Incomplete"],
  ["other", "Other"],
];
const REASON_LABEL = Object.fromEntries(FEEDBACK_REASONS);

async function sendFeedback(row, rating, correction, reason) {
  const res = await api("/chat/messages/" + row.dataset.id + "/feedback", {
    method: "POST",
    body: JSON.stringify({ rating, ...(correction ? { correction } : {}), ...(reason ? { reason } : {}) }),
  });
  row.dataset.feedback = rating || "";
  row.querySelectorAll(".fb-btn").forEach((b) => b.classList.toggle("on", b.dataset.rating === rating));
  return res;
}

function feedbackButtons(row) {
  const mk = (rating, icon, title) => {
    const b = el("button", "chip-btn fb-btn" + (row.dataset.feedback === rating ? " on" : ""));
    b.type = "button";
    b.title = title;
    b.dataset.rating = rating;
    b.innerHTML = icon;
    return b;
  };
  const up = mk("up", THUMB_UP, "Good answer");
  const down = mk("down", THUMB_DOWN, "Wrong answer? Tell us the right one");
  up.onclick = () => sendFeedback(row, row.dataset.feedback === "up" ? null : "up").catch((e) => alert(e.message));
  down.onclick = () => {
    if (row.dataset.feedback !== "down") sendFeedback(row, "down").catch(() => {});
    openCorrection(row);
  };
  return [up, down];
}

function openCorrection(row) {
  const content = row.querySelector(".content");
  if (content.querySelector(".correction")) return;
  const form = el("form", "correction");
  const isAdmin = state.user?.role === "ADMIN";
  const label = el("label", null, isAdmin
    ? "What is the right answer? It is saved as a verified answer right away, so the bot answers this question correctly next time."
    : "✓ Reported to the admin. Know the right answer? Add it here (optional); it helps the admin fix it faster.");
  // What was wrong: one click, saved at once (the right answer below stays optional).
  const chips = el("div", "reason-chips");
  chips.append(el("span", "reason-title", "What was wrong?"));
  for (const [key, text] of FEEDBACK_REASONS) {
    const c = el("button", "reason-chip", text);
    c.type = "button";
    c.onclick = async () => {
      chips.querySelectorAll(".reason-chip").forEach((x) => x.classList.toggle("on", x === c));
      form.dataset.reason = key;
      try { await sendFeedback(row, "down", null, key); } catch (err) { alert(err.message); }
    };
    chips.append(c);
  }
  const ta = el("textarea");
  ta.rows = 3;
  ta.maxLength = 8000;
  ta.placeholder = "e.g. Yogi Adityanath ka birthday 5 June 1972 ko hai.";
  const foot = el("div", "correction-foot");
  const save = el("button", "btn btn-primary", "Save correct answer");
  save.type = "submit";
  const cancel = el("button", "btn", isAdmin ? "Cancel" : "Close");
  cancel.type = "button";
  cancel.onclick = () => form.remove();
  foot.append(cancel, save);
  form.append(chips, label, ta, foot);
  form.onsubmit = async (e) => {
    e.preventDefault();
    const text = ta.value.trim();
    if (!text) { ta.focus(); return; }
    save.disabled = true;
    try {
      const res = await sendFeedback(row, "down", text, form.dataset.reason);
      const active = res?.verified?.status === "active";
      form.replaceWith(el("div", "correction-done", active
        ? "✅ Saved as a verified answer. The bot will use it when this question is asked again."
        : "📨 Thanks! Your answer was sent to an admin for approval."));
      if (active) refreshPendingCount();
    } catch (err) {
      save.disabled = false;
      alert(err.message);
    }
  };
  content.append(form);
  ta.focus();
}

// ================= Verified answers page (admin) =================
state.vaFilter = "";

async function refreshPendingCount() {
  if (state.user?.role !== "ADMIN") return;
  try {
    const pending = await api("/verified-answers?status=pending");
    const badge = $("va-pending");
    badge.textContent = pending.length;
    badge.classList.toggle("hidden", !pending.length);
  } catch { /* ignore */ }
}

async function loadVerified() {
  const list = $("va-list");
  list.innerHTML = '<p class="muted">Loading…</p>';
  try {
    const items = await api("/verified-answers" + (state.vaFilter ? "?status=" + state.vaFilter : ""));
    renderVerified(items);
    refreshPendingCount();
  } catch (err) {
    list.innerHTML = "";
    list.append(el("p", "muted", err.message));
  }
}

function renderVerified(items) {
  const list = $("va-list");
  list.innerHTML = "";
  if (!items.length) {
    list.append(el("p", "muted va-empty", state.vaFilter === "pending" ? "Nothing is waiting for approval." : "No verified answers yet. Add one above, or press 👎 on a wrong answer in a chat."));
    return;
  }
  for (const v of items) {
    const card = el("div", "card va-item" + (v.status === "pending" ? " pending" : ""));
    const head = el("div", "va-meta");
    head.append(el("span", "badge " + (v.status === "active" ? "INDEXED" : "PROCESSING"), v.status === "active" ? "Active" : "Waiting for approval"));
    const by = v.createdBy ? (v.createdBy.name || v.createdBy.email) : "—";
    head.append(el("span", "muted", "by " + by + " · " + new Date(v.updatedAt).toLocaleDateString() + " · used " + v.uses + "×"));

    if (v.botAnswer) head.prepend(el("span", "va-flag", "👎 Reported wrong answer" + (v.reason ? ": " + (REASON_LABEL[v.reason] || v.reason) : "")));

    const q = el("textarea", "va-q");
    q.rows = 2; q.maxLength = 2000; q.value = v.question;
    const a = el("textarea", "va-a");
    a.rows = 3; a.maxLength = 8000; a.value = v.answer;
    a.placeholder = "Type the correct answer, then Approve";
    const ql = el("label", null, "Question"); ql.append(q);
    const al = el("label", null, v.botAnswer ? "Correct answer" + (v.answer ? " (suggested by the user, check it)" : "") : "Answer"); al.append(a);
    let bl = null;
    if (v.botAnswer) {
      bl = el("details", "va-bot");
      bl.open = v.status === "pending";
      const sum = el("summary", null, "Bot's answer (marked wrong)");
      const body = el("div", "va-bot-body");
      body.innerHTML = md(v.botAnswer);
      bl.append(sum, body);
    }

    const actions = el("div", "row-actions");
    const busy = async (fn) => {
      actions.querySelectorAll("button").forEach((b) => (b.disabled = true));
      try { await fn(); await loadVerified(); }
      catch (err) { alert(err.message); actions.querySelectorAll("button").forEach((b) => (b.disabled = false)); }
    };
    if (v.status === "pending") {
      const approve = el("button", "btn btn-primary", "Approve");
      approve.type = "button";
      approve.onclick = () => {
        if (!a.value.trim()) { a.focus(); a.classList.add("invalid"); return; }
        busy(() => api("/verified-answers/" + v.id, { method: "PATCH", body: JSON.stringify({ question: q.value, answer: a.value, status: "active" }) }));
      };
      actions.append(approve);
    } else {
      const save = el("button", "btn", "Save changes");
      save.type = "button";
      save.onclick = () => busy(() => api("/verified-answers/" + v.id, { method: "PATCH", body: JSON.stringify({ question: q.value, answer: a.value }) }));
      actions.append(save);
    }
    if (v.botAnswer) {
      // Keep this mistake from coming back: the question joins the test set (npm run eval).
      const test = el("button", "btn", "Add to test set");
      test.type = "button";
      test.title = "Run this question in every quality test (npm run eval)";
      test.onclick = async () => {
        const must = prompt("Words or numbers the RIGHT answer must contain.\nSeparate with ;  — alternatives with |\nExample: Bhishma; Vyasa|Vyas", "");
        if (!must?.trim()) return;
        try {
          await api("/admin/eval-cases", { method: "POST", body: JSON.stringify({ question: q.value, expect: must, ...(v.messageId ? { messageId: v.messageId } : {}) }) });
          test.textContent = "✓ In test set";
          test.disabled = true;
        } catch (err) { alert(err.message); }
      };
      actions.append(test);
    }
    const del = el("button", "btn btn-danger", v.status === "pending" ? "Reject" : "Delete");
    del.type = "button";
    del.onclick = () => confirm("Delete this verified answer?") && busy(() => api("/verified-answers/" + v.id, { method: "DELETE" }));
    actions.append(del);

    a.oninput = () => a.classList.remove("invalid");
    card.append(...[head, ql, bl, al, actions].filter(Boolean));
    list.append(card);
  }
}

$("va-add").onsubmit = async (e) => {
  e.preventDefault();
  const btn = e.target.querySelector("button[type=submit]");
  btn.disabled = true;
  try {
    await api("/verified-answers", { method: "POST", body: JSON.stringify({ question: $("va-q").value, answer: $("va-a").value }) });
    $("va-q").value = "";
    $("va-a").value = "";
    await loadVerified();
  } catch (err) {
    alert(err.message);
  } finally {
    btn.disabled = false;
  }
};

document.querySelectorAll(".va-tab").forEach((t) => (t.onclick = () => {
  document.querySelectorAll(".va-tab").forEach((x) => x.classList.toggle("active", x === t));
  state.vaFilter = t.dataset.filter;
  loadVerified();
}));


// ================= Admin dashboard =================
state.adTab = "overview";

const fmtWhen = (iso) => (iso ? new Date(iso).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) : "—");
const who = (u) => (u ? u.name || u.email : "—");

async function refreshLikedCount() {
  if (state.user?.role !== "ADMIN") return;
  try {
    const liked = await api("/admin/liked-answers");
    const badge = $("ad-liked-count");
    badge.textContent = liked.length;
    badge.classList.toggle("hidden", !liked.length);
  } catch { /* ignore */ }
}

function loadAdmin() {
  document.querySelectorAll(".ad-tab").forEach((t) => t.classList.toggle("active", t.dataset.tab === state.adTab));
  for (const tab of ["overview", "users", "logins", "liked", "quality", "training"]) $("ad-" + tab).classList.toggle("hidden", tab !== state.adTab);
  const load = { overview: loadOverview, users: loadUsers, logins: loadLogins, liked: loadLiked, quality: loadQuality, training: loadTraining }[state.adTab];
  load();
}
document.querySelectorAll(".ad-tab").forEach((t) => (t.onclick = () => { state.adTab = t.dataset.tab; loadAdmin(); }));
$("ad-refresh").onclick = () => loadAdmin();

async function withLoading(box, fn) {
  box.innerHTML = '<p class="muted">Loading…</p>';
  try { await fn(); }
  catch (err) { box.innerHTML = ""; box.append(el("p", "error", err.message)); }
}

// ---- Overview ----
function tile(label, value, sub, tone) {
  const t = el("div", "ad-tile" + (tone ? " " + tone : ""));
  t.append(el("span", "ad-tile-label", label), el("strong", "ad-tile-value", String(value)));
  if (sub) t.append(el("span", "ad-tile-sub", sub));
  return t;
}

function dayChart(days) {
  const wrap = el("div", "card ad-chart");
  const head = el("div", "ad-chart-head");
  head.append(el("h3", null, "Questions per day"), el("span", "muted", "last 14 days"));
  const toggle = el("button", "chip-btn", "Show table");
  toggle.type = "button";
  head.append(toggle);
  const max = Math.max(1, ...days.map((d) => d.questions));
  const plot = el("div", "ad-bars");
  plot.setAttribute("role", "img");
  plot.setAttribute("aria-label", "Questions per day: " + days.map((d) => d.day + " " + d.questions).join(", "));
  const tip = el("div", "ad-tip hidden");
  for (const d of days) {
    const col = el("div", "ad-bar-col");
    const bar = el("div", "ad-bar");
    bar.style.height = (d.questions ? Math.max(3, (d.questions / max) * 100) : 0) + "%";
    if (d.questions === max && d.questions) col.append(el("span", "ad-bar-val", String(d.questions)));
    col.append(bar);
    const date = new Date(d.day + "T00:00:00");
    col.append(el("span", "ad-bar-x", date.toLocaleDateString([], { day: "numeric", month: "short" })));
    col.onmouseenter = () => {
      tip.innerHTML = "";
      tip.append(el("b", null, date.toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" })), el("span", null, d.questions + " questions"), el("span", null, "👎 " + d.down));
      tip.classList.remove("hidden");
      tip.style.left = col.offsetLeft + col.offsetWidth / 2 + "px";
    };
    col.onmouseleave = () => tip.classList.add("hidden");
    plot.append(col);
  }
  const table = el("table", "ad-table hidden");
  table.innerHTML = "<thead><tr><th>Day</th><th>Questions</th><th>👎</th></tr></thead>";
  const tb = el("tbody");
  for (const d of days) { const tr = el("tr"); tr.append(el("td", null, d.day), el("td", null, String(d.questions)), el("td", null, String(d.down))); tb.append(tr); }
  table.append(tb);
  toggle.onclick = () => {
    const show = table.classList.toggle("hidden");
    plot.classList.toggle("hidden", !show);
    toggle.textContent = show ? "Show table" : "Show chart";
  };
  const plotWrap = el("div", "ad-plot");
  plotWrap.append(plot, tip);
  wrap.append(head, plotWrap, table);
  return wrap;
}

async function loadOverview() {
  const box = $("ad-overview");
  await withLoading(box, async () => {
    const s = await api("/admin/stats");
    box.innerHTML = "";
    const tiles = el("div", "ad-tiles");
    tiles.append(
      tile("Questions today", s.chats.today, s.chats.thisWeek + " this week · " + s.chats.questions + " total"),
      tile("Satisfaction", s.feedback.satisfaction == null ? "—" : s.feedback.satisfaction + "%", "👍 " + s.feedback.up + " · 👎 " + s.feedback.down),
      tile("Users", s.users.total, s.users.active + " active · " + s.users.admins + " admin" + (s.users.admins === 1 ? "" : "s") + (s.users.newThisWeek ? " · " + s.users.newThisWeek + " new this week" : "")),
      tile("Verified answers", s.verified.active, s.verified.pending ? s.verified.pending + " waiting for approval" : "none waiting", s.verified.pending ? "warn" : ""),
      tile("Documents", s.knowledge.documents, s.knowledge.knowledgeBases + " knowledge base" + (s.knowledge.knowledgeBases === 1 ? "" : "s") + (s.knowledge.failedDocuments ? " · " + s.knowledge.failedDocuments + " failed" : ""), s.knowledge.failedDocuments ? "bad" : ""),
      tile("Logins (24h)", s.logins.successLast24h, s.logins.failedLast24h + " failed" + (s.logins.lockedNow ? " · " + s.logins.lockedNow + " locked now" : ""), s.logins.lockedNow ? "warn" : ""),
    );
    box.append(tiles, dayChart(s.days));

    const row = el("div", "ad-two");
    const ai = el("div", "card ad-card");
    ai.append(el("h3", null, "AI service"));
    const limited = s.ai.rateLimited.length ? s.ai.rateLimited.map((r) => r.name + " (" + Math.ceil(r.seconds / 60) + " min)").join(", ") : "none";
    for (const [k, v, ok] of [["Groq", s.ai.groq, s.ai.groq === "configured"], ["Backup", s.ai.backup, s.ai.backup.startsWith("configured")], ["Rate-limited now", limited, !s.ai.rateLimited.length]]) {
      const line = el("div", "ad-kv");
      line.append(el("span", "muted", k), el("span", "ad-status " + (ok ? "ok" : "warn"), (ok ? "✓ " : "! ") + v));
      ai.append(line);
    }
    for (const q of s.ai.quota || []) {
      const line = el("div", "ad-kv");
      const left = q.requestsLeftToday;
      const low = left != null && q.requestsPerDay && left <= Math.max(15, q.requestsPerDay * 0.1);
      line.append(el("span", "muted", q.model), el("span", "ad-status " + (low ? "warn" : "ok"), left == null ? "—" : left + (q.requestsPerDay ? " / " + q.requestsPerDay : "") + " requests left today"));
      ai.append(line);
    }
    if (s.cache) {
      const line = el("div", "ad-kv");
      const total = s.cache.hits + s.cache.misses;
      line.append(el("span", "muted", "Answer cache"), el("span", null, s.cache.enabled ? s.cache.hits + " reused" + (total ? " of " + total + " (" + Math.round((s.cache.hits / total) * 100) + "%)" : "") + " · " + s.cache.entries + " stored" : "off"));
      ai.append(line);
    }
    const top = el("div", "card ad-card");
    top.append(el("h3", null, "Most active (7 days)"));
    if (!s.topUsers.length) top.append(el("p", "muted", "No questions this week."));
    for (const u of s.topUsers) {
      const line = el("div", "ad-kv");
      line.append(el("span", null, who(u)), el("span", "muted", u.questions + " questions"));
      top.append(line);
    }
    row.append(ai, top);
    box.append(row);

    // Why answers were marked 👎, and how many wrong answers became test cases.
    const why = el("div", "card ad-card");
    why.append(el("h3", null, "👎 Why answers were wrong"));
    const reasons = s.feedback.reasons || [];
    if (!reasons.length) why.append(el("p", "muted", "No 👎 yet."));
    const most = Math.max(1, ...reasons.map((r) => r.count));
    for (const r of reasons) {
      const line = el("div", "ad-kv ad-reason");
      const bar = el("span", "ad-reason-bar");
      bar.style.width = Math.max(4, Math.round((r.count / most) * 100)) + "%";
      const label = el("span", null, r.reason === "none" ? "No reason given" : REASON_LABEL[r.reason] || r.reason);
      line.append(label, el("span", "ad-reason-track"), el("span", "muted", String(r.count)));
      line.children[1].append(bar);
      why.append(line);
    }
    why.append(el("p", "muted ad-note", `${s.evalCases} question${s.evalCases === 1 ? "" : "s"} from wrong answers in the test set (npm run eval).`));
    box.append(why);
  });
}

// ---- Quality (nightly test of the answers) ----
let qualityPoll = null;

async function loadQuality() {
  const box = $("ad-quality");
  clearTimeout(qualityPoll);
  await withLoading(box, async () => {
    const q = await api("/admin/quality");
    box.innerHTML = "";
    const latest = q.runs.find((r) => r.status === "done");
    const when = (d) => new Date(d).toLocaleString([], { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

    // Headline: the latest result and what happens next.
    const head = el("div", "card ad-card q-head");
    const big = el("div", "q-big");
    if (latest) {
      const counted = latest.results.length - latest.skipped;
      big.append(el("div", "q-pct " + (latest.accuracy >= 95 ? "ok" : latest.accuracy >= 85 ? "mid" : "bad"), latest.accuracy == null ? "—" : latest.accuracy + "%"),
        el("div", "muted", `${latest.passed} of ${counted} answers right · ${latest.trigger === "nightly" ? "nightly" : "manual"} check, ${when(latest.startedAt)}`));
    } else big.append(el("div", "q-pct", "—"), el("div", "muted", "No quality check yet."));
    const side = el("div", "q-side");
    side.append(el("div", "muted", q.enabled ? `Next nightly check: ${when(q.nextRunAt)} · ${q.casesPerRun} questions a night, out of ${q.setSize}` : "Nightly check is off (AUTO_EVAL=false)"));
    side.append(el("div", "muted", "Target: 95% or more."));
    const run = el("button", "btn btn-primary", q.running ? "Running…" : "Run now");
    run.type = "button";
    run.disabled = q.running;
    run.onclick = async () => {
      run.disabled = true;
      try {
        const r = await api("/admin/quality/run", { method: "POST" });
        if (r.status === "skipped") alert(r.note);
        loadQuality();
      } catch (err) { alert(err.message); run.disabled = false; }
    };
    side.append(run);
    head.append(big, side);
    box.append(head);

    // Wrong answers of the latest check: what to fix next.
    if (latest) {
      const failed = latest.results.filter((r) => !r.ok && !r.skipped);
      const card = el("div", "card ad-card");
      card.append(el("h3", null, failed.length ? `Wrong in the latest check (${failed.length})` : "✓ Every answer in the latest check was right"));
      for (const f of failed) {
        const d = el("details", "q-fail");
        const s = el("summary");
        s.append(el("b", null, f.q), el("span", "q-why", " — " + f.why));
        const body = el("div", "q-answer");
        body.innerHTML = md(f.answer || "(no answer)");
        d.append(s, body);
        card.append(d);
      }
      box.append(card);
    }

    // History
    const hist = el("div", "card table-card");
    const t = el("table", "ad-table");
    t.innerHTML = "<thead><tr><th>When</th><th>Type</th><th>Result</th><th>Accuracy</th><th>Note</th></tr></thead>";
    const tb = el("tbody");
    for (const r of q.runs) {
      const tr = el("tr");
      const res = r.status === "done" ? `${r.passed} / ${r.results.length - r.skipped}` : r.status === "running" ? "running…" : r.status;
      tr.append(el("td", null, when(r.startedAt)), el("td", "muted", r.trigger), el("td", null, res),
        el("td", r.accuracy >= 95 ? "q-ok" : r.accuracy != null ? "q-low" : "muted", r.accuracy == null ? "—" : r.accuracy + "%"), el("td", "muted", r.note || ""));
      tb.append(tr);
    }
    if (!q.runs.length) tb.append(Object.assign(el("tr"), { innerHTML: '<td colspan="5" class="muted">No checks yet.</td>' }));
    t.append(tb);
    hist.append(t);
    box.append(hist);

    // While a check runs, refresh every 15 seconds.
    if (q.running) qualityPoll = setTimeout(() => state.adTab === "quality" && !$("admin-view").classList.contains("hidden") && loadQuality(), 15000);
  });
}

// ---- Users ----
async function loadUsers() {
  const box = $("ad-users");
  await withLoading(box, async () => {
    const [users, resets] = await Promise.all([api("/users"), api("/admin/password-resets").catch(() => null)]);
    box.innerHTML = "";
    if (resets) {
      showResetCount(resets.requests);
      if (resets.requests.length) box.append(resetRequestsCard(resets));
    }
    const wrap = el("div", "card table-card");
    const table = el("table", "ad-table");
    table.innerHTML = "<thead><tr><th>User</th><th>Role</th><th>Status</th><th>Chats</th><th>Questions</th><th title='Questions asked today / daily limit'>Today</th><th>Last login</th><th></th></tr></thead>";
    const tb = el("tbody");
    for (const u of users) {
      const me = sameId(u.id, state.user.id);
      const tr = el("tr", u.isActive ? "" : "ad-disabled");
      const name = el("td");
      name.append(el("div", "ad-user-name", (u.name || "—") + (me ? " (you)" : "")), el("small", "muted", u.email));
      const role = el("td");
      const sel = el("select", "ad-select");
      for (const r of ["USER", "ADMIN"]) { const o = el("option", null, r === "ADMIN" ? "Admin" : "Member"); o.value = r; sel.append(o); }
      sel.value = u.role;
      sel.disabled = me;
      sel.onchange = async () => {
        try { await api("/users/" + u.id, { method: "PATCH", body: JSON.stringify({ role: sel.value }) }); loadUsers(); }
        catch (err) { alert(err.message); sel.value = u.role; }
      };
      role.append(sel);
      const status = el("td");
      if (u.lockedUntil) status.append(el("span", "badge PROCESSING", "Locked until " + new Date(u.lockedUntil).toLocaleTimeString([], { timeStyle: "short" })));
      else status.append(el("span", "badge " + (u.isActive ? "INDEXED" : "FAILED"), u.isActive ? "Active" : "Disabled"));
      const actionsTd = el("td", "ad-actions-td");
      const actions = el("div", "ad-actions");
      actionsTd.append(actions);
      const btn = (text, cls, fn) => { const b = el("button", "btn btn-sm " + (cls || ""), text); b.type = "button"; b.onclick = fn; actions.append(b); return b; };
      if (u.lockedUntil) btn("Unlock", "", async () => { try { await api("/users/" + u.id + "/unlock", { method: "POST" }); loadUsers(); } catch (err) { alert(err.message); } });
      btn("Reset password", "", () => openReset(u));
      if (u.isActive) btn("Reset link", "", async () => {
        try { showResetLink(u, await api("/users/" + u.id + "/reset-link", { method: "POST" })); }
        catch (err) { alert(err.message); }
      });
      if (u.role !== "ADMIN") btn("Daily limit", "", async () => {
        const v = prompt(`Questions per day for ${u.name || u.email}.\nA number (0 = no limit), or leave empty for the default.`, u.dailyLimit ?? "");
        if (v === null) return;
        const t = v.trim();
        if (t && !/^\d+$/.test(t)) { alert("Please enter a whole number, or leave it empty."); return; }
        try { await api("/users/" + u.id, { method: "PATCH", body: JSON.stringify({ dailyLimit: t === "" ? null : Number(t) }) }); loadUsers(); }
        catch (err) { alert(err.message); }
      });
      if (!me) {
        btn(u.isActive ? "Disable" : "Enable", u.isActive ? "btn-danger" : "", async () => {
          if (u.isActive && !confirm("Disable " + (u.name || u.email) + "? They are logged out and cannot log in until you enable the account again.")) return;
          try { await api("/users/" + u.id, { method: "PATCH", body: JSON.stringify({ isActive: !u.isActive }) }); loadUsers(); }
          catch (err) { alert(err.message); }
        });
      }
      tr.append(name, role, status, el("td", null, String(u.chats)), el("td", null, String(u.questions)), todayTd(u), el("td", "muted", fmtWhen(u.lastLoginAt)), actionsTd);
      tb.append(tr);
    }
    table.append(tb);
    wrap.append(table);
    box.append(wrap);
  });
}

// ---- Forgot-password requests ----
function showResetCount(requests) {
  const n = requests.filter((r) => r.status === "pending").length;
  $("ad-reset-count").textContent = n;
  $("ad-reset-count").classList.toggle("hidden", !n);
}
async function refreshResetCount() {
  if (state.user?.role !== "ADMIN") return;
  try { showResetCount((await api("/admin/password-resets")).requests); } catch { /* ignore */ }
}

/** Copies a reset link for the admin to give to the user (chat, phone…). */
async function showResetLink(user, data) {
  const until = new Date(data.expiresAt).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
  const who = user.name ? user.name + " (" + user.email + ")" : user.email;
  try {
    await navigator.clipboard.writeText(data.link);
    alert("Reset link for " + who + " copied. Send it to them yourself; it works once, until " + until + ".\n\n" + data.link);
  } catch {
    prompt("Reset link for " + who + " (works once, until " + until + "). Copy it and send it to them:", data.link);
  }
}

function resetRequestsCard({ email, requests }) {
  const card = el("div", "card rr-card");
  card.append(el("h3", null, "🔑 Password reset requests"));
  card.append(el("p", "muted", email
    ? "E-mail could not be sent for these. Make a link and send it to the user yourself."
    : "These people clicked \"Forgot password\". E-mail is not set up (SMTP_HOST, APP_URL in .env), so make a link and send it to them yourself, e.g. on chat. Check it is really them first."));
  for (const r of requests) {
    const row = el("div", "rr-row");
    const who = el("div", "rr-who");
    who.append(el("div", "ad-user-name", r.user.name || r.user.email), el("small", "muted", r.user.email + " · asked " + fmtWhen(r.createdAt) + (r.ip ? " · IP " + r.ip : "")));
    const status = el("span", "badge " + (r.status === "pending" ? "PROCESSING" : "INDEXED"),
      r.status === "pending" ? "Waiting" : "Link made · until " + new Date(r.expiresAt).toLocaleTimeString([], { timeStyle: "short" }));
    const make = el("button", "btn btn-sm btn-primary", r.status === "pending" ? "Make link" : "New link");
    make.type = "button";
    make.disabled = !r.user.isActive;
    make.title = r.user.isActive ? "A one-time link, valid 24 hours" : "The account is disabled";
    make.onclick = async () => {
      try { await showResetLink(r.user, await api("/admin/password-resets/" + r.id + "/link", { method: "POST" })); loadUsers(); }
      catch (err) { alert(err.message); }
    };
    const drop = el("button", "btn btn-sm", "Dismiss");
    drop.type = "button";
    drop.onclick = async () => {
      if (!confirm("Dismiss the request of " + r.user.email + "?" + (r.status === "sent" ? " The link already made stops working." : ""))) return;
      try { await api("/admin/password-resets/" + r.id + "/dismiss", { method: "POST" }); loadUsers(); }
      catch (err) { alert(err.message); }
    };
    row.append(who, status, make, drop);
    card.append(row);
  }
  return card;
}

/** "12 / 50" (questions today / limit); red when the limit is reached. */
function todayTd(u) {
  const td = el("td");
  const limit = u.limitToday;
  const own = u.role !== "ADMIN" && u.dailyLimit !== null && u.dailyLimit !== undefined;
  td.append(el("span", limit !== null && u.questionsToday >= limit ? "ad-over" : null, limit === null ? `${u.questionsToday} / no limit` : `${u.questionsToday} / ${limit}`));
  if (own) td.append(el("small", "muted", " (own)"));
  return td;
}

function openReset(user) {
  state.resetUser = user;
  $("rp-user").textContent = user.name ? user.name + " (" + user.email + ")" : user.email;
  $("rp-new").value = "";
  $("rp-error").textContent = "";
  $("rp-dialog").showModal();
  $("rp-new").focus();
}
$("rp-cancel").onclick = () => $("rp-dialog").close();
$("rp-form").onsubmit = async (e) => {
  e.preventDefault();
  const pw = $("rp-new").value;
  if (pw.length < 8 || !/[A-Za-z]/.test(pw) || !/\d/.test(pw)) { $("rp-error").textContent = "Use 8+ characters with at least one letter and one number."; return; }
  const btn = e.target.querySelector("button[type=submit]");
  btn.disabled = true;
  try {
    await api("/users/" + state.resetUser.id + "/reset-password", { method: "POST", body: JSON.stringify({ newPassword: pw }) });
    $("rp-dialog").close();
    alert("Password reset. " + (state.resetUser.name || state.resetUser.email) + " must log in with the new password.");
    if (sameId(state.resetUser.id, state.user.id)) return; // own reset: api() logs us out on the next call
    loadUsers();
  } catch (err) {
    $("rp-error").textContent = err.message;
  } finally {
    btn.disabled = false;
  }
};

// ---- Login history ----
const REASONS = { wrong_password: "Wrong password", unknown_email: "Unknown email", locked: "Blocked (locked)", disabled: "Account disabled", reset_requested: "Link asked" };
const KINDS = { login: "Login", "change-password": "Change password", register: "Sign-up", "admin-reset": "Admin reset", "admin-unlock": "Admin unlock", "forgot-password": "Forgot password", "reset-password": "Reset by link" };
let loginTimer;
async function loadLogins() {
  const box = $("ad-login-list");
  box.innerHTML = '<p class="muted">Loading…</p>';
  try {
    const q = new URLSearchParams({ take: "200" });
    const email = $("ad-login-email").value.trim();
    if (email) q.set("email", email);
    if ($("ad-login-failed").checked) q.set("failed", "true");
    const rows = await api("/users/login-attempts?" + q);
    box.innerHTML = "";
    if (!rows.length) { box.append(el("p", "muted", "No login attempts found.")); return; }
    const wrap = el("div", "card table-card");
    const table = el("table", "ad-table");
    table.innerHTML = "<thead><tr><th>Time</th><th>Email</th><th>Action</th><th>Result</th><th>IP</th></tr></thead>";
    const tb = el("tbody");
    for (const r of rows) {
      const tr = el("tr");
      const res = el("td");
      res.append(el("span", "badge " + (r.success ? "INDEXED" : r.reason === "reset_requested" ? "PROCESSING" : "FAILED"), r.success ? "Success" : REASONS[r.reason] || r.reason || "Failed"));
      tr.append(el("td", "muted", fmtWhen(r.createdAt)), el("td", null, r.email), el("td", null, KINDS[r.kind] || r.kind), res, el("td", "muted", r.ip || "—"));
      tb.append(tr);
    }
    table.append(tb);
    wrap.append(table);
    box.append(wrap);
  } catch (err) {
    box.innerHTML = "";
    box.append(el("p", "error", err.message));
  }
}
$("ad-login-email").oninput = () => { clearTimeout(loginTimer); loginTimer = setTimeout(loadLogins, 350); };
$("ad-login-failed").onchange = loadLogins;

// ---- Liked answers ----
async function loadLiked() {
  const box = $("ad-liked");
  await withLoading(box, async () => {
    const items = await api("/admin/liked-answers");
    box.innerHTML = "";
    box.append(el("p", "muted ad-note", "Answers users marked 👍. Check one, edit it if needed, and make it a verified answer: the bot then gives the same answer every time this question is asked."));
    if (!items.length) { box.append(el("p", "muted va-empty", "No new liked answers.")); return; }
    for (const it of items) {
      const card = el("div", "card va-item");
      const head = el("div", "va-meta");
      head.append(el("span", "va-flag ok", "👍 Liked"), el("span", "muted", "by " + who(it.likedBy) + " · " + fmtWhen(it.createdAt)));
      const q = el("textarea", "va-q"); q.rows = 2; q.maxLength = 2000; q.value = it.question;
      const a = el("textarea", "va-a"); a.rows = 5; a.maxLength = 8000; a.value = it.answer.replace(/ ?\[\d{1,2}\](?!\()/g, "");
      const ql = el("label", null, "Question"); ql.append(q);
      const al = el("label", null, "Answer"); al.append(a);
      const actions = el("div", "row-actions");
      const ok = el("button", "btn btn-primary", "Make verified");
      ok.type = "button";
      ok.onclick = async () => {
        ok.disabled = true;
        try {
          await api("/admin/liked-answers/" + it.messageId + "/verify", { method: "POST", // Unchanged question: let the server turn a follow-up ("aur uska?") into a full question.
            body: JSON.stringify({ ...(q.value.trim() !== it.question.trim() ? { question: q.value } : {}), answer: a.value }) });
          card.replaceChildren(el("p", "correction-done", "✅ Saved as a verified answer."));
          refreshLikedCount();
        } catch (err) { alert(err.message); ok.disabled = false; }
      };
      actions.append(ok);
      card.append(head, ql, al, actions);
      box.append(card);
    }
  });
}

// ---- Training data (file for fine-tuning an own model) ----
const TRAIN_SYSTEM = "You are the company's helpful assistant. Answer in the same language as the question (English, Hindi or Hinglish). Keep answers short and correct.";
const SKIP_LABEL = {
  followUp: "follow-up questions (\"who is he?\") — verify them in 👍 Liked answers to include them",
  live: "live questions (scores, weather, prices) — out of date the next day",
  imageOnly: "questions that were only a picture",
  repeat: "repeats of the same question",
  empty: "empty or very short answers",
  tooLong: "very long answers",
};

async function loadTraining() {
  const box = $("ad-training");
  await withLoading(box, async () => {
    const s = await api("/admin/training-data");
    box.innerHTML = "";
    box.append(el("p", "muted ad-note", "Question → answer pairs people confirmed, as a JSONL file for fine-tuning an own model (Unsloth, Axolotl, OpenAI or Gemini). Only good, checked answers go in: the model learns its mistakes too."));

    // What to include
    const opts = el("div", "card ad-card tr-opts");
    opts.append(el("h3", null, "What goes in"));
    const check = (label, count, on, note) => {
      const l = el("label", "ad-check tr-check");
      const c = el("input"); c.type = "checkbox"; c.checked = on;
      l.append(c, el("span", null, label), el("b", null, String(count)));
      if (note) l.append(el("span", "muted", note));
      opts.append(l);
      return c;
    };
    const cVerified = check("Verified answers", s.verified, true, "checked by an admin — the best data");
    const cLiked = check("👍 Liked answers", s.liked, true, "stand-alone questions only");
    const kbChecks = [];
    const withFaqs = s.knowledgeBases.filter((k) => k.faqs);
    if (withFaqs.length) opts.append(el("div", "tr-sub muted", "Knowledge-base FAQs"));
    for (const k of withFaqs) {
      const c = check("FAQs: " + k.name, k.faqs, !k.restricted, k.restricted ? "🔒 restricted — a trained model answers everyone" : "");
      c.dataset.kb = k.id;
      kbChecks.push(c);
    }
    const sysLabel = el("label", "tr-sys", "System prompt (optional, goes in every example)");
    const sys = el("textarea"); sys.rows = 2; sys.maxLength = 2000; sys.value = TRAIN_SYSTEM;
    sysLabel.append(sys);
    const split = el("label", "ad-check tr-check");
    const cSplit = el("input"); cSplit.type = "checkbox";
    split.append(cSplit, el("span", null, "Keep 10% aside as a test file"), el("span", "muted", "to check the trained model on questions it never saw"));
    opts.append(sysLabel, split);
    box.append(opts);

    // Preview + download
    const out = el("div", "card ad-card");
    box.append(out);

    const params = (part) => {
      const p = new URLSearchParams();
      const sources = [cVerified.checked && "verified", cLiked.checked && "liked", kbChecks.some((c) => c.checked) && "faq"].filter(Boolean);
      p.set("sources", sources.join(","));
      p.set("kb", kbChecks.filter((c) => c.checked).map((c) => c.dataset.kb).join(","));
      if (sys.value.trim()) p.set("system", sys.value.trim());
      p.set("part", part);
      return p;
    };

    const download = async (part, btn) => {
      btn.disabled = true;
      try {
        const res = await fetch(API + "/admin/training-data/export?" + params(part), { headers: { Authorization: "Bearer " + state.token } });
        if (!res.ok) throw new Error((await res.json().catch(() => ({}))).message || "Download failed (" + res.status + ")");
        const name = /filename="([^"]+)"/.exec(res.headers.get("Content-Disposition") || "")?.[1] || "training.jsonl";
        const a = el("a");
        a.href = URL.createObjectURL(await res.blob());
        a.download = name;
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 1000);
      } catch (err) { alert(err.message); }
      btn.disabled = false;
    };

    let seq = 0;
    const preview = async () => {
      const mine = ++seq;
      if (!cVerified.checked && !cLiked.checked && !kbChecks.some((c) => c.checked)) {
        out.replaceChildren(el("p", "muted", "Choose at least one source."));
        return;
      }
      out.replaceChildren(el("p", "muted", "Counting…"));
      try {
        const p = await api("/admin/training-data/preview?" + params("all"));
        if (mine !== seq) return;
        out.innerHTML = "";
        const head = el("div", "q-head");
        const big = el("div", "q-big");
        big.append(el("div", "q-pct " + (p.count >= s.recommended ? "ok" : p.count >= 100 ? "mid" : "bad"), String(p.count)),
          el("div", "muted", `examples · ${p.bySource.verified} verified, ${p.bySource.liked} liked, ${p.bySource.faq} FAQ`));
        const side = el("div", "q-side");
        side.append(el("div", "muted", p.count >= s.recommended
          ? "Enough to try a fine-tune."
          : `Aim for ${s.recommended}+ examples before training; fewer than that changes little. Keep verifying 👍 answers and adding FAQs.`));
        const btns = el("div", "row-actions");
        const mk = (label, part, primary) => { const b = el("button", "btn" + (primary ? " btn-primary" : ""), label); b.type = "button"; b.disabled = !p.count; b.onclick = () => download(part, b); btns.append(b); };
        if (cSplit.checked) {
          mk(`Download training file (${p.count - p.testCount})`, "train", true);
          mk(`Download test file (${p.testCount})`, "test");
        } else mk("Download JSONL", "all", true);
        side.append(btns);
        head.append(big, side);
        out.append(head);

        const skipped = Object.entries(p.skipped).filter(([, n]) => n);
        if (skipped.length) {
          const ul = el("ul", "tr-skip muted");
          for (const [k, n] of skipped) ul.append(el("li", null, `${n} left out: ${SKIP_LABEL[k] || k}`));
          out.append(el("div", "tr-sub muted", "Left out"), ul);
        }
        if (p.examples.length) {
          out.append(el("div", "tr-sub muted", "First lines of the file"));
          out.append(el("pre", "tr-pre", p.examples.join("\n")));
        }
      } catch (err) {
        if (mine === seq) out.replaceChildren(el("p", "error", err.message));
      }
    };

    let timer = null;
    const later = () => { clearTimeout(timer); timer = setTimeout(preview, 400); };
    for (const c of [cVerified, cLiked, cSplit, ...kbChecks]) c.onchange = preview;
    sys.oninput = later;
    preview();

    // How to use the file
    const how = el("details", "card ad-card tr-how");
    how.append(el("summary", null, "How to train a model with this file"));
    const steps = el("ol");
    for (const t of [
      "Download the JSONL (tick “Keep 10% aside” to also get a test file).",
      "Open training/finetune_unsloth.ipynb (in the project) in Google Colab, choose a T4 GPU and Run all; it asks for the file. LoRA training on ~1000 examples takes about 30 min – 2 h on the free GPU. Full steps: training/README.md.",
      "The notebook saves a GGUF file to Google Drive. Run it with Ollama on your server, using training/Modelfile: ollama create company-assistant -f Modelfile.",
      "Put it in backend/.env as the backup model: FALLBACK_API_URL=http://localhost:11434/v1 and FALLBACK_MODEL=company-assistant.",
      "Ask it the questions in the test file and compare with the current bot before relying on it.",
    ]) steps.append(el("li", null, t));
    how.append(steps);
    box.append(how);
  });
}

function finishAssistant(row, text, sources, media) {
  row.dataset.raw = text;
  const bubble = row.querySelector(".bubble");
  bubble.innerHTML = md(text);
  const content = row.querySelector(".content");
  content.querySelector(".msg-actions")?.remove();
  content.querySelector(".sources")?.remove();
  content.querySelector(".news-cards")?.remove();
  content.querySelector(".entity-hero")?.remove();
  if (sources?.length) content.append(...sourcesEls(sources));
  content.append(actionsEl(row));
  // Pictures + descriptions of the people/places named (not for answers from your documents).
  if (!sources?.some((s) => !s.url && !s.verified)) showEntities(row, text, media);
}

// ================= Entities (pictures + side panel) =================
const GENERIC = new Set(("rank name names net worth company companies source sources country countries industry age year years total date " +
  "position role notes note details summary key points overview result results value price population capital area team player players " +
  "description category type status amount share people person sector state city wealth assets founder birth born " +
  "headline headlines news story stories topic topics update updates event events highlights approx approx. estimated rs usd inr " +
  "sr no s.no serial remarks reason impact source(s) link links time timeline location venue winner match score").split(" "));

const RUN_STOP = new Set(("according here this that these those the a an in on at for from as per by top latest today aaj current " +
  "sure yes no okay ok hello hi hey thanks thank great i it its there however also so well namaste haan ji note " +
  "within while when where after before although because since if unlike like during despite among both each every some all " +
  "january february march april may june july august september october november december monday tuesday wednesday thursday friday saturday sunday").split(" "));

/** Names worth a picture: bold phrases and table cells that look like proper names ("Mukesh Ambani", "Reliance Industries"). */
/** Removes accents letter by letter ("Gītā" -> "Gita"), keeping the length, so positions still match the text. */
const fold = (s) => [...s].map((c) => c.normalize("NFD").replace(/[\u0300-\u036f]/g, "") || c).join("");

function entityCandidates(text, question = "") {
  const plain = fold(text.replace(/```[\s\S]*?```/g, ""));
  question = fold(question);
  const found = [];
  const add = (s) => {
    s = s.replace(/\[\d+\]/g, "").replace(/[*_`]/g, "").replace(/\s*\(.*?\)\s*/g, " ")
      // "Gautam Adani & family – Chairman, Adani Group" -> "Gautam Adani"
      .split(/\s+[–—-]\s+|\s*[&,;:]\s*|\s+and family\b/)[0].replace(/[:,.–-]+$/, "").trim();
    const words = s.split(/\s+/);
    if (/^[A-Z][’']/.test(s)) return; // "I'm", "I’ve"
    if (s.length < 3 || s.length > 60 || words.length > 5 || /[?!=$₹%@/]/.test(s)) return;
    // Numbers only as part of a name, like "Chandrayaan-3" (not "₹9.23 lakh", "2026").
    if (/\d/.test(s) && !/^[\p{L} ]+-\d+$/u.test(s)) return;
    if (GENERIC.has(s.toLowerCase()) || words.every((w) => GENERIC.has(w.toLowerCase()))) return;
    const devanagari = /[ऀ-ॿ]/.test(s);
    // Every main word starts with a capital (short joiners like "of", "and", "de" may be lower case).
    if (!devanagari && !words.every((w) => /^[A-ZÀ-Þ]/.test(w) || /^(of|and|the|de|da|von|van|bin|al|la|le|du)$/.test(w))) return;
    if (!found.some((f) => f.toLowerCase() === s.toLowerCase())) found.push(s);
  };
  for (const m of plain.matchAll(/\*\*([^*\n]{3,80})\*\*/g)) add(m[1]);
  // Names inside a bold sentence ("**Mukesh Ambani is the richest person in India**") and in the opening lines.
  const opening = plain.replace(/^#+.*$/gm, "").replace(/^\s*\|.*$/gm, "").trim().slice(0, 400);
  const runs = (t) => {
    for (const m of t.replace(/[*_`]/g, "").matchAll(/(?:[A-Z][\p{L}'’-]+)(?:[ \u00a0\u202f]+(?:of|the|de|bin)?[ \u00a0\u202f]*[A-Z][\p{L}'’-]+){1,3}/gu)) {
      const words = m[0].replace(/[’']s$/, "").replace(/’$/, "").split(/\s+/);
      while (words.length && RUN_STOP.has(words[0].toLowerCase())) words.shift();
      if (words.length >= 2) add(words.join(" "));
    }
  };
  for (const m of plain.matchAll(/\*\*([^*\n]{3,200})\*\*/g)) runs(m[1]);
  runs(opening);
  const lines = plain.split("\n");
  const isSep = (l) => /^\s*\|[\s:|-]+\|\s*$/.test(l || "");
  lines.forEach((line, i) => {
    // Skip the header row (the line above |---|): "Rank | Name | Headline" are column names, not names.
    if (!/^\s*\|/.test(line) || isSep(line) || isSep(lines[i + 1])) return;
    line.split("|").slice(1, -1).forEach((c) => add(c));
  });
  // What the user asked about comes first, so the picture is of it: "where is puducherry" -> "Puducherry"
  // (a single word, which the rules above skip), not "Union Territory".
  // Places that only set the scene ("... in india", "india me") are not the subject.
  const q = question.toLowerCase().replace(/\b(in|of|from|at|across|for)\s+(the\s+)?[\p{L}]+/gu, " ").replace(/[\p{L}]+\s+(me|mein|main|ka|ki|ke)\b/gu, " ");
  const asked = new Set((q.match(/[\p{L}]{3,}/gu) ?? []).filter((w) => !RUN_STOP.has(w) && !GENERIC.has(w)));
  const subject = [];
  for (const m of plain.replace(/[*_`]/g, "").matchAll(/[A-Z][\p{L}'’]{2,}(?:-\p{L}+)*(?:-\d+)?(?:[ \u00a0\u202f]+[A-Z][\p{L}'’-]+){0,3}/gu)) {
    // The asked words in a row: "Taj Mahal Agra" with "taj mahal kaha hai" -> "Taj Mahal".
    const groups = [[]];
    for (const w of m[0].replace(/[’']s$/, "").split(/\s+/)) {
      if (asked.has(w.toLowerCase().replace(/[’']s$/, "").replace(/-\d+$/, ""))) groups[groups.length - 1].push(w.replace(/[’']s$/, ""));
      else if (groups[groups.length - 1].length) groups.push([]);
    }
    for (const g of groups) {
      let name = g.join(" ");
      // One asked word of a longer name in the answer: "Gita" -> "Bhagavad Gita", "Einstein" -> "Albert Einstein".
      if (g.length === 1) name = found.find((f) => f.split(/\s+/).includes(name) && f.split(/\s+/).length <= 3) ?? name;
      if (name && !subject.some((f) => f.toLowerCase() === name.toLowerCase())) subject.push(name);
    }
  }
  // The answer's opening name is usually what it is about: "Paris is the capital of France."
  const first = /^[\s*_#>]*([A-Z][\p{L}'’-]{2,}(?:[ \u00a0\u202f]+[A-Z][\p{L}'’-]+){0,3})/u.exec(plain.replace(/^#+.*$/gm, "").trim());
  if (first && !/^[A-Z][’']/.test(first[1]) && !RUN_STOP.has(first[1].split(/\s+/)[0].toLowerCase()) && !GENERIC.has(first[1].toLowerCase())
      && !subject.some((f) => f.toLowerCase() === first[1].toLowerCase())) subject.push(first[1]);
  // The rest in the order they appear in the answer, so the card shows the first one (rank 1, not rank 3).
  const at = (f) => { const i = plain.indexOf(f); return i < 0 ? Infinity : i; };
  const rest = found.filter((f) => !subject.some((x) => x.toLowerCase() === f.toLowerCase())).sort((a, b) => at(a) - at(b));
  return [...subject.slice(0, 2), ...rest].slice(0, 8);
}

async function showEntities(row, text, media) {
  let list = Array.isArray(media) ? media : null;
  if (!list) {
    const prev = row.previousElementSibling;
    const names = entityCandidates(text, prev?.classList.contains("user") ? prev.querySelector(".bubble")?.textContent || "" : "");
    if (!names.length || !row.dataset.id) return;
    try {
      list = await api("/media/entities", { method: "POST", body: JSON.stringify({ names, messageId: Number(row.dataset.id) }) });
    } catch { return; }
  }
  list = (list || []).filter((e) => fitsAnswer(e, text));
  if (!list.length || !row.isConnected) return;
  const content = row.querySelector(".content");
  const bubble = row.querySelector(".bubble");
  linkEntities(bubble, list);
  const hero = list.find((e) => e.image);
  // News answers already have a picture per story: no big card there, just the clickable names.
  if (hero && !content.querySelector(".entity-hero, .news-cards")) content.insertBefore(entityHero(hero, list), bubble);
}

/** A 500px picture (Wikimedia serves only set widths): Wikipedia's original can be 4000px wide, its thumbnail only 320px. */
function bigImage(e) {
  const t = e.image || "";
  return /\/\d+px-[^/]+$/.test(t) ? t.replace(/\/\d+px-([^/]+)$/, "/500px-$1") : e.imageLarge || t;
}

/**
 * A one-word name can be several things ("Apple": the fruit or the company). Keep its page only if the page and the
 * answer share a meaningful word besides the name ("Krishna" page says "Hinduism", the answer "Hindu epic").
 */
function fitsAnswer(e, text) {
  if (e.name.trim().split(/\s+/).length > 1) return true;
  // Compared by stem (first 5 letters), so "Hindu" meets "Hinduism".
  const words = (s) => new Set((s.toLowerCase().match(/[\p{L}]{4,}/gu) ?? []).filter((w) => !RUN_STOP.has(w) && !COMMON.has(w)).map((w) => w.slice(0, 5)));
  const own = words(e.name + " " + e.title);
  const answer = words(text);
  const page = [...words(e.description + " " + (e.extract || ""))].filter((w) => !own.has(w));
  return page.some((w) => answer.has(w));
}
const COMMON = new Set(("with from that this which their there also known have been were being after before about into over under between most more " +
  "other such only first india indian world country countries state states people year years large largest name names called time many part " +
  "number used several well since during including include based made make major main often within around against".split(" ")));

/** "Puducherry (union territory)" -> "Puducherry" (the description says the rest). */
const shortTitle = (t) => t.replace(/\s*\([^)]*\)\s*$/, "") || t;

function entityHero(e, all) {
  const card = el("div", "entity-hero");
  const main = el("button", "eh-main");
  main.type = "button";
  const img = el("img");
  img.src = e.image || bigImage(e); img.alt = e.title; img.loading = "lazy";
  img.onerror = () => card.remove();
  const text = el("div", "eh-text");
  text.append(el("div", "eh-title", shortTitle(e.title)));
  if (e.description) text.append(el("div", "eh-desc", e.description));
  main.append(img, text);
  main.onclick = () => openEntityPanel(e);
  card.append(main);
  // The other names with a picture, as small chips.
  const others = all.filter((o) => o !== e && o.image).slice(0, 5);
  if (others.length) {
    const strip = el("div", "eh-others");
    for (const o of others) {
      const b = el("button", "eh-chip");
      b.type = "button";
      const im = el("img"); im.src = o.image; im.alt = ""; im.loading = "lazy";
      im.onerror = () => im.remove();
      b.append(im, el("span", null, shortTitle(o.title)));
      b.onclick = () => openEntityPanel(o);
      strip.append(b);
    }
    card.append(strip);
  }
  const box = $("messages");
  img.onload = () => { if (box.scrollHeight - box.scrollTop - box.clientHeight < 400) box.scrollTop = box.scrollHeight; };
  return card;
}

/** Turns the names in the answer into links that open the side panel (bold text and table cells first). */
function linkEntities(bubble, list) {
  for (const e of list) {
    // AI text often has special spaces (U+00A0, U+202F) inside names: compare with plain spaces.
    const name = fold(e.name).replace(/\s+/g, " ").toLowerCase();
    const targets = [...bubble.querySelectorAll("strong, b, td")].filter((n) => fold(n.textContent).replace(/\[\d+\]/g, "").replace(/\s+/g, " ").replace(/\s*\(.*?\)\s*/g, " ").trim().toLowerCase().replace(/[:,.–-]+$/, "") === name && !n.querySelector(".entity-link"));
    const link = () => {
      const b = el("button", "entity-link");
      b.type = "button";
      b.title = e.description || e.title;
      b.onclick = () => openEntityPanel(e);
      return b;
    };
    for (const t of targets) {
      const b = link();
      b.append(...t.childNodes);
      t.append(b);
    }
    if (targets.length) continue;
    // Otherwise the first place the name appears in the text.
    const walker = document.createTreeWalker(bubble, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => n.parentElement.closest("a, code, pre, .katex, .entity-link") ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
    });
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const i = fold(n.data).replace(/\s/g, " ").toLowerCase().indexOf(name); // same length: each \s is one character
      if (i < 0) continue;
      const hit = n.splitText(i);
      hit.splitText(name.length);
      const b = link();
      hit.replaceWith(b);
      b.append(hit);
      break;
    }
  }
}

function openEntityPanel(e) {
  let panel = $("entity-panel");
  if (!panel) {
    panel = el("aside", "entity-panel");
    panel.id = "entity-panel";
    panel.setAttribute("aria-label", "Details");
    document.body.append(panel);
    document.addEventListener("keydown", (ev) => { if (ev.key === "Escape") closeEntityPanel(); });
  }
  panel.replaceChildren();
  const close = el("button", "ep-close", "✕");
  close.type = "button"; close.title = "Close"; close.onclick = closeEntityPanel;
  panel.append(close);
  if (e.imageLarge || e.image) {
    const img = el("img", "ep-img");
    img.src = bigImage(e); img.alt = e.title;
    img.onerror = () => (e.image && img.src !== e.image ? (img.src = e.image) : img.remove());
    img.onclick = () => openLightbox(img.src);
    panel.append(img);
  }
  panel.append(el("h2", "ep-title", shortTitle(e.title)));
  if (e.description) panel.append(el("div", "ep-desc", e.description));
  if (e.extract) panel.append(el("p", "ep-extract", e.extract));
  if (/^https:\/\//.test(e.url || "")) {
    const a = el("a", "ep-link", "Read more on Wikipedia ↗");
    a.href = e.url; a.target = "_blank"; a.rel = "noopener noreferrer";
    panel.append(a);
  }
  requestAnimationFrame(() => panel.classList.add("open"));
  close.focus();
}

function closeEntityPanel() {
  $("entity-panel")?.classList.remove("open");
}

/** Loads an authenticated attachment as an object URL (img src can't send the token). */
async function attachmentUrl(sessionId, file) {
  const key = sessionId + "/" + file;
  if (blobCache.has(key)) return blobCache.get(key);
  const res = await fetch(API + "/chat/sessions/" + sessionId + "/attachments/" + file, { headers: { Authorization: "Bearer " + state.token } });
  if (!res.ok) throw new Error("image " + res.status);
  const url = URL.createObjectURL(await res.blob());
  blobCache.set(key, url);
  return url;
}

function openLightbox(src) {
  const box = el("div", "lightbox");
  const img = el("img");
  img.src = src;
  box.append(img);
  box.onclick = () => box.remove();
  document.addEventListener("keydown", function esc(e) { if (e.key === "Escape") { box.remove(); document.removeEventListener("keydown", esc); } });
  document.body.append(box);
}

/** images: array of src strings, or of { sessionId, file } to load with auth */
function imagesEl(images) {
  const wrap = el("div", "msg-images" + (images.length === 1 ? " single" : ""));
  for (const im of images) {
    const img = el("img");
    img.alt = "Attached image";
    if (typeof im === "string") img.src = im;
    else attachmentUrl(im.sessionId, im.file).then((u) => (img.src = u)).catch(() => (img.alt = "Image unavailable"));
    img.onclick = () => img.src && openLightbox(img.src);
    // images load after the chat is rendered; keep the view pinned to the bottom
    img.onload = () => {
      const box = $("messages");
      if (box.scrollHeight - box.scrollTop - box.clientHeight < img.clientHeight + 160) box.scrollTop = box.scrollHeight;
    };
    wrap.append(img);
  }
  return wrap;
}

function fileChip(name, meta, cls = "") {
  const chip = el("div", "file-chip " + cls);
  const ext = (name.split(".").pop() || "").toLowerCase();
  const text = el("div", "fc-text");
  text.append(el("span", "fc-name", name));
  const m = el("span", "fc-meta");
  if (meta instanceof Node) m.append(meta); else m.textContent = meta;
  text.append(m);
  chip.title = name;
  chip.append(el("span", "file-badge " + ext, ext.toUpperCase().slice(0, 4)), text);
  return chip;
}

const docMeta = (d) =>
  [d.pages ? d.pages + " page" + (d.pages > 1 ? "s" : "") : null, fmtSize(d.size), d.ocr ? "scanned · OCR" : null].filter(Boolean).join(" · ");

function addMessage(role, text, sources, images, docs, meta) {
  const box = $("messages");
  box.querySelector(".welcome")?.remove();
  const row = el("div", "row " + role);
  if (meta?.id) row.dataset.id = meta.id;
  if (meta?.feedback) row.dataset.feedback = meta.feedback;
  const avatar = el("div", "avatar " + (role === "user" ? "user-avatar" : "bot-avatar"));
  if (role === "user") avatar.textContent = initials(state.user);
  else avatar.innerHTML = role === "error" ? "!" : BOT_ICON;
  const content = el("div", "content");
  const bubble = el("div", "bubble");
  content.append(bubble);
  row.append(avatar, content);
  box.append(row);

  if (role === "assistant") {
    if (text) finishAssistant(row, text, sources, meta?.media);
    else bubble.innerHTML = '<span class="typing-dots"><i></i><i></i><i></i></span>';
  } else {
    bubble.textContent = text;
    if (!text) bubble.remove();
    if (images?.length) content.prepend(imagesEl(images));
    if (docs?.length) {
      const files = el("div", "msg-files");
      for (const d of docs) files.append(fileChip(d.name, docMeta(d)));
      content.prepend(files);
    }
  }
  box.scrollTop = box.scrollHeight;
  return row;
}

function parseSources(raw) {
  try { return raw ? JSON.parse(raw) : []; } catch { return []; }
}

const GENERAL_SUGGESTIONS = [
  ["Today's news", "What are the top news headlines in India today?"],
  ["Explain simply", "Explain RAG (retrieval-augmented generation) in simple words."],
  ["Write for me", "Write a short professional leave application email."],
  ["Hinglish", "AI aur machine learning mein kya farak hai?"],
];
const KB_SUGGESTIONS = [
  ["Summarize", "Give me a short summary of the main topics in these documents."],
  ["Key numbers", "List the important numbers, limits and deadlines mentioned."],
  ["Rules & policies", "What are the main rules or policies described?"],
  ["Hinglish", "Is knowledge base mein kya-kya jaankari hai?"],
];

function renderWelcome() {
  const kbId = $("kb-select").value;
  const kb = state.kbs.find((k) => sameId(k.id, kbId));
  const wrap = el("div", "welcome");
  wrap.innerHTML = '<div class="logo">' + BOT_ICON + "</div>";
  const h = el("h2");
  h.append(document.createTextNode("Namaste, "), el("span", null, firstName(state.user)), document.createTextNode(" 👋"));
  const p = el("p", null, kb
    ? "Ask anything about “" + kb.name + "”. Answers come only from its documents, with sources."
    : "Ask me anything in English, Hindi or Hinglish. I can search the web for the latest information.");
  const grid = el("div", "suggestions");
  for (const [title, prompt] of kb ? KB_SUGGESTIONS : GENERAL_SUGGESTIONS) {
    const b = el("button", "suggestion");
    b.type = "button";
    b.append(el("strong", null, title), el("small", null, prompt));
    b.onclick = () => { $("input").value = prompt; autoGrow(); $("composer").requestSubmit(); };
    grid.append(b);
  }
  wrap.append(h, p, grid);
  $("messages").append(wrap);
}

function renderMessages(messages) {
  closeEntityPanel();
  const box = $("messages");
  box.innerHTML = "";
  if (!messages.length) { renderWelcome(); return; }
  messages.forEach((m) => {
    const all = parseSources(m.attachments);
    const imgs = all.filter((a) => a.kind !== "document").map((a) => ({ sessionId: m.sessionId, file: a.file }));
    const docs = all.filter((a) => a.kind === "document");
    addMessage(m.role, m.content, parseSources(m.sources), imgs, docs, { id: m.id, feedback: m.feedback, media: m.media ? parseSources(m.media) : null });
  });
}

async function ensureSession() {
  if (state.current) return state.current;
  const kb = $("kb-select").value;
  const s = await api("/chat/sessions", { method: "POST", body: JSON.stringify(kb ? { knowledgeBaseId: kb } : {}) });
  state.current = s.id;
  await loadSessions();
  return s.id;
}

async function send(text, images = [], docs = []) {
  await ensureSession();
  addMessage("user", text, null, images, docs);
  const row = addMessage("assistant", "");
  const bubble = row.querySelector(".bubble");

  const res = await fetch(API + "/chat/sessions/" + state.current + "/messages", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + state.token },
    body: JSON.stringify({ content: text, images, documents: docs.map((d) => d.id), stream: true }),
  });

  if (!res.ok || !res.body) {
    const body = await res.json().catch(() => ({}));
    row.remove();
    throw new Error(body.message || "Request failed (" + res.status + ")");
  }

  // Parse Server-Sent Events from the stream.
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let raw = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const events = buffer.split("\n\n");
      buffer = events.pop();
      for (const evt of events) {
        const lines = evt.split("\n");
        const type = (lines.find((l) => l.startsWith("event: ")) || "event: message").slice(7);
        const dataLine = lines.find((l) => l.startsWith("data: "));
        if (!dataLine) continue;
        const data = JSON.parse(dataLine.slice(6));
        if (type === "message") {
          raw += data.delta;
          bubble.innerHTML = md(raw);
          $("messages").scrollTop = $("messages").scrollHeight;
        } else if (type === "status") {
          // e.g. "Checking the facts against the sources…" under the streamed text
          let note = row.querySelector(".stream-status");
          if (!note) { note = el("div", "stream-status"); bubble.after(note); }
          note.textContent = data.status;
        } else if (type === "replace") {
          // The fact check corrected the answer: show the corrected text instead.
          raw = data.content;
          bubble.innerHTML = md(raw);
          row.dataset.corrected = "1";
        } else if (type === "done" && data?.content) {
          row.querySelector(".stream-status")?.remove();
          if (data.id) row.dataset.id = data.id;
          finishAssistant(row, data.content, parseSources(data.sources));
        } else if (type === "error") {
          throw new Error(data.message);
        }
      }
    }
  } catch (err) {
    row.remove();
    throw err;
  }
  $("messages").scrollTop = $("messages").scrollHeight;
  await loadSessions();
}

$("composer").onsubmit = async (e) => {
  e.preventDefault();
  const text = $("input").value.trim();
  if (state.pending.some((p) => !p.dataUrl)) return; // still processing an image
  if (state.pendingDocs.some((d) => d.status === "uploading")) {
    $("input").placeholder = "Wait — still reading your file(s)…";
    return;
  }
  const images = state.pending.map((p) => p.dataUrl);
  const docs = state.pendingDocs.filter((d) => d.status === "ready").map((d) => d.info);
  if ((!text && !images.length && !docs.length) || state.busy) return;
  state.busy = true;
  $("send").disabled = true;
  $("input").value = "";
  state.pending = [];
  state.pendingDocs = [];
  renderPending();
  autoGrow();
  try {
    await send(text, images, docs);
  } catch (err) {
    addMessage("error", err.message);
  } finally {
    state.busy = false;
    $("send").disabled = false;
    $("input").focus();
    refreshUsage();
  }
};

/** "12 of 50 questions left today" under the composer (only for users with a daily limit). */
async function refreshUsage() {
  const note = $("usage-note");
  try {
    const u = await api("/chat/usage");
    note.classList.toggle("hidden", u.limit === null);
    if (u.limit === null) return;
    note.textContent = u.remaining > 0
      ? `${u.remaining} of ${u.limit} questions left today`
      : `Today's limit of ${u.limit} questions is used up · resets at midnight`;
    note.classList.toggle("low", u.remaining <= 5);
  } catch { note.classList.add("hidden"); }
}

function autoGrow() {
  const t = $("input");
  t.style.height = "auto";
  t.style.height = Math.min(t.scrollHeight, 180) + "px";
}
$("input").addEventListener("input", autoGrow);
$("input").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); $("composer").requestSubmit(); }
});

// ================= Image attachments =================
function fileToDataUrl(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(new Error("Could not read image"));
    r.readAsDataURL(file);
  });
}

/** Downscales large images to MAX_SIDE and re-encodes as JPEG (GIFs/small images kept as-is). */
async function prepareImage(file) {
  const original = await fileToDataUrl(file);
  if (file.type === "image/gif") return original;
  const img = await new Promise((resolve, reject) => {
    const i = new Image();
    i.onload = () => resolve(i);
    i.onerror = () => reject(new Error("Unsupported image"));
    i.src = original;
  });
  const scale = Math.min(1, MAX_SIDE / Math.max(img.width, img.height));
  if (scale === 1 && file.size < 1.5 * 1024 * 1024) return original;
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(img.width * scale);
  canvas.height = Math.round(img.height * scale);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#fff"; // transparent PNGs -> white background in JPEG
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL("image/jpeg", 0.86);
}

function renderPending() {
  const box = $("attach-preview");
  box.innerHTML = "";
  box.classList.toggle("hidden", !state.pending.length && !state.pendingDocs.length);
  state.pendingDocs.forEach((d, i) => {
    let meta;
    if (d.status === "uploading") {
      meta = document.createDocumentFragment();
      meta.append(el("span", "spinner"), document.createTextNode("Reading file…"));
    } else meta = d.status === "error" ? d.error : docMeta(d.info) + " · ready";
    const chip = fileChip(d.name, meta, d.status === "error" ? "error" : "");
    const x = el("button", "remove", "✕");
    x.type = "button";
    x.title = "Remove";
    x.onclick = () => { state.pendingDocs.splice(i, 1); renderPending(); };
    chip.append(x);
    box.append(chip);
  });
  state.pending.forEach((p, i) => {
    const t = el("div", "thumb" + (p.dataUrl ? "" : " loading"));
    if (p.dataUrl) { const img = el("img"); img.src = p.dataUrl; img.alt = "Attachment"; t.append(img); }
    const x = el("button", "remove", "✕");
    x.type = "button";
    x.title = "Remove";
    x.onclick = () => { state.pending.splice(i, 1); renderPending(); };
    t.append(x);
    box.append(t);
  });
  const any = state.pending.length || state.pendingDocs.length;
  $("input").placeholder = any ? "Ask about the attachment… (or just press Enter)" : "Ask anything… or attach a PDF, Word, Excel or image";
}

async function addFiles(files) {
  const list = [...files];
  const docs = list.filter(isDocFile);
  const others = list.filter((f) => !f.type.startsWith("image/") && !isDocFile(f));
  if (others.length) alert("Not supported: " + others.map((f) => f.name).join(", ") + "\nUse images, PDF, Word (.docx), PowerPoint (.pptx), Excel (.xlsx), CSV, TXT or MD." + (others.some((f) => /\.doc$/i.test(f.name)) ? "\nOld .doc files: open in Word and Save As .docx." : ""));
  if (docs.length) addDocs(docs);
  await addImages(list.filter((f) => f.type.startsWith("image/")));
}

async function addDocs(files) {
  const room = MAX_DOCS - state.pendingDocs.length;
  if (room <= 0) { alert("You can attach up to " + MAX_DOCS + " files per message."); return; }
  if (files.length > room) alert("Only " + room + " more file(s) can be attached (max " + MAX_DOCS + ").");
  let sessionId;
  try { sessionId = await ensureSession(); } catch (err) { alert(err.message); return; }
  // upload one by one so each chip updates as soon as its file is ready
  for (const f of files.slice(0, room)) {
    const item = { name: f.name, status: "uploading" };
    state.pendingDocs.push(item);
    renderPending();
    const form = new FormData();
    form.append("files", f);
    try {
      const res = await fetch(API + "/chat/sessions/" + sessionId + "/files", { method: "POST", headers: { Authorization: "Bearer " + state.token }, body: form });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || !body.data?.length) throw new Error(body.errors?.[0]?.message || body.message || "Upload failed (" + res.status + ")");
      item.info = body.data[0];
      item.status = "ready";
    } catch (err) {
      item.status = "error";
      item.error = err.message;
    }
    renderPending();
  }
  $("input").focus();
}

async function addImages(files) {
  const imgs = [...files].filter((f) => f.type.startsWith("image/"));
  if (!imgs.length) return;
  const room = MAX_IMAGES - state.pending.length;
  if (room <= 0) { alert("You can attach up to " + MAX_IMAGES + " images per message."); return; }
  if (imgs.length > room) alert("Only " + room + " more image(s) can be attached (max " + MAX_IMAGES + ").");
  for (const f of imgs.slice(0, room)) {
    const item = { dataUrl: null };
    state.pending.push(item);
    renderPending();
    try {
      item.dataUrl = await prepareImage(f);
    } catch (err) {
      state.pending.splice(state.pending.indexOf(item), 1);
      alert(err.message);
    }
    renderPending();
  }
  $("input").focus();
}

$("attach-btn").onclick = () => $("image-input").click();
$("image-input").onchange = (e) => { addFiles(e.target.files); e.target.value = ""; };

// Paste images (Ctrl+V) anywhere in the chat view
document.addEventListener("paste", (e) => {
  if ($("chat-view").classList.contains("hidden") || $("app-view").classList.contains("hidden")) return;
  const files = [...(e.clipboardData?.items || [])].filter((it) => it.kind === "file").map((it) => it.getAsFile()).filter(Boolean);
  if (files.length) { e.preventDefault(); addFiles(files); }
});

// Drag & drop images onto the chat
let dragDepth = 0;
const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes("Files");
$("chat-view").addEventListener("dragenter", (e) => { if (!hasFiles(e)) return; e.preventDefault(); dragDepth++; $("drop-overlay").classList.remove("hidden"); });
$("chat-view").addEventListener("dragover", (e) => { if (hasFiles(e)) e.preventDefault(); });
$("chat-view").addEventListener("dragleave", () => { if (--dragDepth <= 0) { dragDepth = 0; $("drop-overlay").classList.add("hidden"); } });
$("chat-view").addEventListener("drop", (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth = 0;
  $("drop-overlay").classList.add("hidden");
  addFiles(e.dataTransfer.files);
});

// ================= Knowledge bases =================
const canManage = (kb) => state.user && (state.user.role === "ADMIN" || sameId(state.user.id, kb.ownerId));

async function loadKbs() {
  state.kbs = await api("/knowledge-bases");
  renderKbSelect();
  syncKbSelect();
  renderKbList();
  renderSessions();
  if (state.currentKb && !state.kbs.some((k) => sameId(k.id, state.currentKb))) state.currentKb = null;
  if (!$("kb-view").classList.contains("hidden")) await openKb(state.currentKb);
}

function renderKbList() {
  const list = $("kb-list");
  list.innerHTML = "";
  if (!state.kbs.length) list.append(el("li", "empty-li", "No knowledge bases yet — create one above."));
  for (const kb of state.kbs) {
    const li = el("li", sameId(kb.id, state.currentKb) ? "active" : "");
    const text = el("div", "kb-text");
    text.append(el("span", "kb-name", kb.name), el("small", null, kb.documentCount + " document" + (kb.documentCount === 1 ? "" : "s") + (kb.faqCount ? " · " + kb.faqCount + " FAQ" : "") + " · " + (kb.owner?.name || kb.owner?.email || "")));
    li.append(el("span", "kb-icon", kb.visibility === "restricted" ? "🔒" : "📚"), text);
    if (kb.visibility === "restricted") li.title = "Restricted: only selected people can use it";
    li.onclick = () => openKb(kb.id);
    list.append(li);
  }
}

$("kb-create").onsubmit = async (e) => {
  e.preventDefault();
  try {
    const kb = await api("/knowledge-bases", { method: "POST", body: JSON.stringify({ name: $("kb-name").value.trim() }) });
    $("kb-name").value = "";
    state.currentKb = kb.id;
    await loadKbs();
  } catch (err) { alert(err.message); }
};

async function openKb(id) {
  clearInterval(state.pollTimer);
  state.currentKb = id;
  renderKbList();
  const kb = state.kbs.find((k) => sameId(k.id, id));
  $("kb-empty").classList.toggle("hidden", Boolean(kb));
  $("kb-detail").classList.toggle("hidden", !kb);
  if (!kb) return;

  $("kb-title").textContent = kb.name;
  $("kb-meta").textContent =
    "Owner: " + (kb.owner?.name || kb.owner?.email || "—") +
    (kb.visibility === "restricted" ? " · 🔒 Only selected people (" + kb.memberCount + ")" : " · Everyone") +
    (canManage(kb) ? "" : " · read-only for you");
  $("kb-delete").classList.toggle("hidden", !canManage(kb));
  $("kb-access-btn").classList.toggle("hidden", !canManage(kb));
  $("kb-access").classList.add("hidden");
  $("kb-report-btn").classList.toggle("hidden", !canManage(kb));
  $("kb-report").classList.add("hidden");
  $("dropzone").classList.toggle("hidden", !canManage(kb));
  $("url-form").classList.toggle("hidden", !canManage(kb));
  $("upload-msg").textContent = "";
  $("search-results").innerHTML = "";
  resetFaqForm();
  $("faq-form").classList.toggle("hidden", !canManage(kb));
  $("faq-filter").value = "";
  $("crawl-msg").classList.add("hidden");
  watchCrawl(id);
  await Promise.all([loadDocs(), loadFaqs()]);
}

// ---- Knowledge base access (owner / admin) ----
const kbAccess = { users: [], ownerId: null, picked: new Set() };

function renderAccessList() {
  const restricted = document.querySelector('input[name="kb-vis"]:checked')?.value === "restricted";
  $("kb-access-people").classList.toggle("disabled", !restricted);
  const q = $("kb-access-filter").value.trim().toLowerCase();
  const list = $("kb-access-list");
  list.innerHTML = "";
  for (const u of kbAccess.users) {
    if (q && !(u.email + " " + (u.name || "")).toLowerCase().includes(q)) continue;
    const always = sameId(u.id, kbAccess.ownerId) ? "owner" : u.role === "ADMIN" ? "admin" : "";
    const li = el("li");
    const box = el("input");
    box.type = "checkbox";
    box.checked = Boolean(always) || kbAccess.picked.has(u.id);
    box.disabled = Boolean(always) || !restricted;
    box.onchange = () => (box.checked ? kbAccess.picked.add(u.id) : kbAccess.picked.delete(u.id));
    const label = el("label");
    label.append(box, el("span", null, u.name || u.email), el("small", "muted", u.name ? u.email : ""));
    if (always) label.append(el("em", "access-tag", always === "owner" ? "owner" : "admin · always"));
    li.append(label);
    list.append(li);
  }
  if (!list.children.length) list.append(el("li", "muted", "No one matches."));
}

$("kb-access-btn").onclick = async () => {
  const pane = $("kb-access");
  if (!pane.classList.contains("hidden")) return pane.classList.add("hidden");
  $("kb-report").classList.add("hidden");
  try {
    const a = await api("/knowledge-bases/" + state.currentKb + "/access");
    kbAccess.users = a.users;
    kbAccess.ownerId = a.ownerId;
    kbAccess.picked = new Set(a.memberIds);
    document.querySelector('input[name="kb-vis"][value="' + a.visibility + '"]').checked = true;
    $("kb-access-filter").value = "";
    $("kb-access-msg").textContent = "";
    renderAccessList();
    pane.classList.remove("hidden");
  } catch (err) { alert(err.message); }
};
document.querySelectorAll('input[name="kb-vis"]').forEach((r) => (r.onchange = renderAccessList));
$("kb-access-filter").oninput = renderAccessList;
$("kb-access-cancel").onclick = () => $("kb-access").classList.add("hidden");
$("kb-access-save").onclick = async () => {
  const visibility = document.querySelector('input[name="kb-vis"]:checked')?.value || "all";
  const btn = $("kb-access-save");
  btn.disabled = true;
  try {
    const a = await api("/knowledge-bases/" + state.currentKb + "/access", {
      method: "PUT",
      body: JSON.stringify({ visibility, memberIds: visibility === "restricted" ? [...kbAccess.picked] : [] }),
    });
    kbAccess.picked = new Set(a.memberIds);
    const kb = state.kbs.find((k) => sameId(k.id, state.currentKb));
    if (kb) Object.assign(kb, { visibility: a.visibility, memberCount: a.memberIds.length });
    renderKbList();
    $("kb-meta").textContent = $("kb-meta").textContent.replace(/ · (🔒 Only selected people \(\d+\)|Everyone)/,
      a.visibility === "restricted" ? " · 🔒 Only selected people (" + a.memberIds.length + ")" : " · Everyone");
    $("kb-access-msg").textContent = "✓ Saved";
  } catch (err) {
    $("kb-access-msg").textContent = err.message;
  } finally {
    btn.disabled = false;
  }
};

function fileBadge(name) {
  const ext = (name.split(".").pop() || "").toLowerCase();
  return el("span", "file-badge " + ext, ext.toUpperCase().slice(0, 4));
}

async function loadDocs() {
  const kbId = state.currentKb;
  if (!kbId) return;
  const docs = await api("/knowledge-bases/" + kbId + "/documents");
  if (kbId !== state.currentKb) return;
  const kb = state.kbs.find((k) => sameId(k.id, kbId));

  $("stat-docs").textContent = docs.length;
  $("stat-ready").textContent = docs.filter((d) => d.status === "INDEXED").length;
  $("stat-chunks").textContent = docs.reduce((n, d) => n + d.chunkCount, 0);

  const rows = $("doc-rows");
  rows.innerHTML = "";
  if (!docs.length) {
    const tr = el("tr", "empty-row");
    const td = el("td", null, "No documents yet. Upload files above to get started.");
    td.colSpan = 5;
    tr.append(td);
    rows.append(tr);
  }
  for (const d of docs) {
    const tr = el("tr");
    const nameTd = el("td");
    const cell = el("div", "file-cell");
    const name = el("span", "file-name", d.originalName);
    name.title = d.originalName;
    if (d.sourceUrl) {
      name.textContent = d.originalName.replace(/\.html$/i, "");
      const box = el("div", "file-text");
      const link = el("a", "file-src", "🔗 " + hostOf(d.sourceUrl));
      link.href = d.sourceUrl;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.title = d.sourceUrl;
      box.append(name, link);
      cell.append(el("span", "file-badge web", "WEB"), box);
    } else cell.append(fileBadge(d.originalName), name);
    nameTd.append(cell);
    if (d.age?.label || d.age?.status !== "ok") {
      const ageRow = el("div", "doc-age " + (d.age?.status || "ok"));
      if (d.age?.status === "expired") ageRow.append(el("span", "age-badge expired", "Expired"));
      else if (d.age?.status === "old") ageRow.append(el("span", "age-badge old", "May be outdated"));
      if (d.age?.label) ageRow.append(el("span", null, d.age.label));
      if (d.age?.warning) ageRow.title = d.age.warning;
      nameTd.append(ageRow);
    }

    const statusTd = el("td");
    const label = d.status === "INDEXED" ? "Ready" : d.status === "FAILED" ? "Failed" : "Processing";
    statusTd.append(el("span", "badge " + d.status, label));
    if (d.error) statusTd.append(el("div", "err-text", d.error));

    const actions = el("td");
    if (kb && canManage(kb)) {
      if (d.status === "FAILED" || (d.sourceUrl && d.status === "INDEXED")) {
        const retry = el("button", "icon-btn", "↻");
        retry.title = d.sourceUrl ? "Refresh: download the page again" : "Retry";
        retry.onclick = async () => {
          retry.disabled = true;
          try { await api("/documents/" + d.id + "/reprocess", { method: "POST" }); }
          catch (err) { alert(err.message); }
          loadDocs();
        };
        actions.append(retry);
      }
      const edit = el("button", "icon-btn", "✎");
      edit.title = "Version and dates";
      edit.onclick = () => toggleDocEditor(tr, d);
      actions.append(edit);
      const del = el("button", "icon-btn", "✕");
      del.title = "Delete";
      del.onclick = async () => {
        if (!confirm("Delete " + d.originalName + "?")) return;
        await api("/documents/" + d.id, { method: "DELETE" });
        await loadKbs();
      };
      actions.append(del);
    }
    tr.append(nameTd, el("td", "muted", fmtSize(d.sizeBytes)), statusTd, el("td", null, String(d.chunkCount)), actions);
    rows.append(tr);
  }

  clearInterval(state.pollTimer);
  if (docs.some((d) => d.status === "UPLOADED" || d.status === "PROCESSING")) {
    state.pollTimer = setInterval(loadDocs, 2000);
  }
}

/** Inline editor under a document row: version, effective date, valid until. */
function toggleDocEditor(tr, d) {
  const next = tr.nextElementSibling;
  if (next?.classList.contains("doc-edit-row")) return next.remove();
  document.querySelectorAll(".doc-edit-row").forEach((r) => r.remove());
  const row = el("tr", "doc-edit-row");
  const td = el("td");
  td.colSpan = 5;
  const f = el("form", "doc-edit");
  const field = (label, input) => { const l = el("label"); l.append(el("span", null, label), input); return l; };
  const version = el("input"); version.maxLength = 60; version.placeholder = "e.g. v3 or 2025 edition"; version.value = d.version || "";
  const eff = el("input"); eff.type = "date"; eff.value = (d.effectiveDate || "").slice(0, 10);
  const until = el("input"); until.type = "date"; until.value = (d.validUntil || "").slice(0, 10);
  const save = el("button", "btn btn-primary", "Save"); save.type = "submit";
  const cancel = el("button", "btn", "Cancel"); cancel.type = "button"; cancel.onclick = () => row.remove();
  const msg = el("span", "muted doc-edit-msg", "Answers that use an expired or old document show a warning.");
  f.append(field("Version", version), field("Effective from", eff), field("Valid until", until), save, cancel, msg);
  f.onsubmit = async (e) => {
    e.preventDefault();
    save.disabled = true;
    try {
      await api("/documents/" + d.id, { method: "PATCH", body: JSON.stringify({ version: version.value.trim() || null, effectiveDate: eff.value || null, validUntil: until.value || null }) });
      row.remove();
      loadDocs();
    } catch (err) { msg.textContent = "❌ " + err.message; }
    finally { save.disabled = false; }
  };
  td.append(f);
  row.append(td);
  tr.after(row);
  version.focus();
}

// ---- Knowledge base report (owner / admin) ----
const REPORT_REASON = { wrong_fact: "Wrong fact", outdated: "Outdated", wrong_language: "Wrong language", off_topic: "Off topic", incomplete: "Incomplete", other: "Other" };
const shortDate = (d) => new Date(d).toLocaleDateString("en-IN", { day: "numeric", month: "short" });

async function loadKbReport() {
  const body = $("kb-report-body");
  const kbId = state.currentKb;
  body.innerHTML = "";
  body.append(el("p", "muted", "Loading…"));
  let r;
  try {
    r = await api("/knowledge-bases/" + kbId + "/report?days=" + $("kb-report-days").value);
  } catch (err) {
    body.innerHTML = "";
    body.append(el("p", "muted", "❌ " + err.message));
    return;
  }
  if (kbId !== state.currentKb) return;
  body.innerHTML = "";
  const t = r.totals;
  const pct = t.questions ? Math.round((t.answered / t.questions) * 100) : 0;
  const tiles = el("div", "rep-tiles");
  const tile = (n, label, cls) => { const d = el("div", "rep-tile " + (cls || "")); d.append(el("strong", null, String(n)), el("small", null, label)); return d; };
  tiles.append(
    tile(t.questions, "Questions asked"),
    tile(t.questions ? pct + "%" : "—", "Answered from it", t.questions && pct < 70 ? "warn" : ""),
    tile(t.unanswered, "Not answered", t.unanswered ? "warn" : ""),
    tile("👍 " + t.up + " · 👎 " + t.down, "Feedback"),
  );
  body.append(tiles);
  if (!t.questions) {
    body.append(el("p", "muted", "No questions were asked with this knowledge base in this period."));
  }

  // Most used documents
  const docsBox = el("div", "rep-section");
  docsBox.append(el("h4", null, "Most used documents"));
  const max = Math.max(1, ...r.documents.map((d) => d.uses));
  const ul = el("ul", "rep-docs");
  for (const d of r.documents) {
    const li = el("li", d.uses ? "" : "unused");
    const name = el("span", "rep-doc-name", (d.faq ? "📝 " : "") + d.name.replace(/\.html$/i, ""));
    name.title = d.name;
    const bar = el("span", "rep-bar");
    const fill = el("span", "rep-fill");
    fill.style.width = Math.round((d.uses / max) * 100) + "%";
    bar.append(fill);
    const n = el("span", "rep-n", d.uses ? d.uses + (d.uses === 1 ? " answer" : " answers") : "not used");
    if (d.lastUsed) n.title = "Last used " + shortDate(d.lastUsed);
    li.append(name, bar, n);
    ul.append(li);
  }
  if (!r.documents.length) ul.append(el("li", "muted", "No documents yet."));
  docsBox.append(ul);
  const unused = r.documents.filter((d) => !d.uses && d.status === "INDEXED").length;
  if (unused && t.questions) docsBox.append(el("p", "muted rep-note", unused + " document" + (unused === 1 ? " was" : "s were") + " not used in any answer in this period."));
  body.append(docsBox);

  // Questions it could not answer
  const un = el("div", "rep-section");
  un.append(el("h4", null, "Questions it could not answer"));
  if (!r.unanswered.length) un.append(el("p", "muted", t.questions ? "None — every question was answered from the documents. 🎉" : "—"));
  else {
    un.append(el("p", "muted rep-note", "Add the answer to the FAQ (or upload a document that has it), so the bot can answer next time."));
    const list = el("ul", "rep-list");
    for (const q of r.unanswered) {
      const li = el("li");
      const text = el("div", "rep-q");
      text.append(el("span", null, q.question), el("small", "muted", (q.count > 1 ? "asked " + q.count + " times · " : "") + "last " + shortDate(q.lastAsked)));
      const add = el("button", "btn", "+ Add to FAQ");
      add.onclick = () => {
        resetFaqForm();
        $("faq-q").value = q.question.slice(0, 1000);
        $("faq-a").focus();
        $("faq-card").scrollIntoView({ behavior: "smooth", block: "center" });
      };
      li.append(text, add);
      list.append(li);
    }
    un.append(list);
  }
  body.append(un);

  if (r.disliked.length) {
    const dl = el("div", "rep-section");
    dl.append(el("h4", null, "👎 Answers people marked wrong"));
    const list = el("ul", "rep-list");
    for (const x of r.disliked) {
      const li = el("li");
      const text = el("div", "rep-q");
      text.append(el("span", null, x.question), el("small", "muted", (x.reason ? (REPORT_REASON[x.reason] || x.reason) + " · " : "") + shortDate(x.at)));
      li.append(text);
      list.append(li);
    }
    dl.append(list);
    body.append(dl);
  }
  if (r.faq.length) {
    const fq = el("div", "rep-section");
    fq.append(el("h4", null, "Most used FAQ answers"));
    const list = el("ul", "rep-list");
    for (const f of r.faq) {
      const li = el("li");
      li.append(el("div", "rep-q", f.question), el("span", "rep-n", f.uses + "×"));
      list.append(li);
    }
    fq.append(list);
    body.append(fq);
  }
}

$("kb-report-btn").onclick = () => {
  const pane = $("kb-report");
  if (!pane.classList.contains("hidden")) return pane.classList.add("hidden");
  $("kb-access").classList.add("hidden");
  pane.classList.remove("hidden");
  loadKbReport();
};
$("kb-report-days").onchange = loadKbReport;
$("kb-report-close").onclick = () => $("kb-report").classList.add("hidden");

// ---- FAQ written in the app ----
const faqState = { items: [], editing: null, timer: null };

async function loadFaqs() {
  const kbId = state.currentKb;
  if (!kbId) return;
  clearTimeout(faqState.timer);
  const data = await api("/knowledge-bases/" + kbId + "/faqs");
  if (kbId !== state.currentKb) return;
  faqState.items = data.items;
  const st = data.status;
  $("faq-status").textContent =
    !data.items.length ? "" :
    data.items.length + " question" + (data.items.length === 1 ? "" : "s") + " · " +
    (st === "INDEXED" ? "✓ in use" : st === "FAILED" ? "⚠ indexing failed: " + (data.error || "") : "⏳ indexing…");
  if (st === "UPLOADED" || st === "PROCESSING") faqState.timer = setTimeout(loadFaqs, 1500);
  $("faq-filter").classList.toggle("hidden", data.items.length < 6);
  renderFaqs();
}

function renderFaqs() {
  const kb = state.kbs.find((k) => sameId(k.id, state.currentKb));
  const manage = kb && canManage(kb);
  const q = $("faq-filter").value.trim().toLowerCase();
  const list = $("faq-list");
  list.innerHTML = "";
  const items = faqState.items.filter((f) => !q || (f.question + " " + f.answer).toLowerCase().includes(q));
  if (!faqState.items.length) list.append(el("li", "faq-empty muted", manage ? "No questions yet. Add the ones people ask most." : "No FAQ in this knowledge base."));
  else if (!items.length) list.append(el("li", "faq-empty muted", "No question matches."));
  for (const f of items) {
    const li = el("li", "faq-item");
    const d = el("details");
    d.append(el("summary", null, f.question), el("div", "faq-answer", f.answer));
    li.append(d);
    if (manage) {
      const acts = el("div", "faq-item-actions");
      const edit = el("button", "icon-btn", "✎");
      edit.title = "Edit";
      edit.onclick = () => {
        faqState.editing = f.id;
        $("faq-q").value = f.question;
        $("faq-a").value = f.answer;
        $("faq-save").textContent = "Save changes";
        $("faq-cancel").classList.remove("hidden");
        $("faq-msg").textContent = "";
        $("faq-q").focus();
        $("faq-form").scrollIntoView({ block: "nearest", behavior: "smooth" });
      };
      const del = el("button", "icon-btn", "✕");
      del.title = "Delete";
      del.onclick = async () => {
        if (!confirm("Delete this question?\n\n" + f.question)) return;
        try {
          await api("/knowledge-bases/" + state.currentKb + "/faqs/" + f.id, { method: "DELETE" });
          if (faqState.editing === f.id) resetFaqForm();
          await loadFaqs();
        } catch (err) { alert(err.message); }
      };
      acts.append(edit, del);
      li.append(acts);
    }
    list.append(li);
  }
}

function resetFaqForm() {
  faqState.editing = null;
  $("faq-q").value = "";
  $("faq-a").value = "";
  $("faq-save").textContent = "Add question";
  $("faq-cancel").classList.add("hidden");
  $("faq-msg").textContent = "";
}

$("faq-cancel").onclick = resetFaqForm;
$("faq-filter").oninput = renderFaqs;
$("faq-form").onsubmit = async (e) => {
  e.preventDefault();
  const body = JSON.stringify({ question: $("faq-q").value.trim(), answer: $("faq-a").value.trim() });
  const btn = $("faq-save");
  btn.disabled = true;
  try {
    const base = "/knowledge-bases/" + state.currentKb + "/faqs";
    if (faqState.editing) await api(base + "/" + faqState.editing, { method: "PATCH", body });
    else await api(base, { method: "POST", body });
    resetFaqForm();
    $("faq-msg").textContent = "✓ Saved";
    await loadFaqs();
  } catch (err) {
    $("faq-msg").textContent = "❌ " + err.message;
  } finally {
    btn.disabled = false;
  }
};

$("url-form").onsubmit = async (e) => {
  e.preventDefault();
  const url = $("url-input").value.trim();
  if (!url || !state.currentKb) return;
  const crawl = $("url-crawl").checked;
  const btn = e.submitter || $("url-form").querySelector("button");
  btn.disabled = true;
  $("upload-msg").textContent = "⏳ Downloading " + hostOf(url) + "…";
  try {
    const data = await api("/knowledge-bases/" + state.currentKb + "/urls", { method: "POST", body: JSON.stringify({ url, crawl }) });
    $("url-input").value = "";
    if (crawl) {
      $("upload-msg").textContent = "";
      watchCrawl(state.currentKb);
    } else {
      $("upload-msg").textContent = "✅ Added “" + data.originalName + "”. Indexing runs in the background.";
    }
    await loadKbs();
  } catch (err) {
    $("upload-msg").textContent = "❌ " + err.message;
  } finally {
    btn.disabled = false;
  }
};

/** Shows the progress of a website import and refreshes the document list while it runs. */
let crawlTimer = null;
async function watchCrawl(kbId) {
  clearTimeout(crawlTimer);
  if (kbId !== state.currentKb) return;
  let st = null;
  try { st = await api("/knowledge-bases/" + kbId + "/crawl"); } catch { /* ignore */ }
  const msg = $("crawl-msg");
  msg.classList.toggle("hidden", !st);
  if (!st) return;
  const counts = st.added + " page" + (st.added === 1 ? "" : "s") + " added" + (st.skipped ? " · " + st.skipped + " already there" : "") + (st.failed ? " · " + st.failed + " failed" : "");
  if (st.running) {
    msg.textContent = "🌐 Importing " + hostOf(st.startUrl) + ": " + counts + (st.current ? " · reading " + new URL(st.current).pathname : "") + "…";
    crawlTimer = setTimeout(() => watchCrawl(kbId), 2000);
    loadDocs();
  } else {
    msg.textContent = "✅ Website import finished: " + counts + (st.note ? " · " + st.note : "") + ". Indexing may take a little longer.";
    loadKbs();
  }
}
async function uploadFiles(files) {
  if (!files.length || !state.currentKb) return;
  const form = new FormData();
  for (const f of files) form.append("files", f);
  $("upload-msg").textContent = "⏳ Uploading " + files.length + " file(s)…";
  try {
    await api("/knowledge-bases/" + state.currentKb + "/documents", { method: "POST", body: form });
    $("upload-msg").textContent = "✅ Uploaded. Indexing runs in the background — status updates automatically.";
    await loadKbs();
  } catch (err) {
    $("upload-msg").textContent = "⚠️ " + err.message;
  }
}

$("file-input").onchange = (e) => { uploadFiles([...e.target.files]); e.target.value = ""; };
const dz = $("dropzone");
dz.addEventListener("dragover", (e) => { e.preventDefault(); dz.classList.add("over"); });
dz.addEventListener("dragleave", () => dz.classList.remove("over"));
dz.addEventListener("drop", (e) => { e.preventDefault(); dz.classList.remove("over"); uploadFiles([...e.dataTransfer.files]); });

$("kb-delete").onclick = async () => {
  const kb = state.kbs.find((k) => sameId(k.id, state.currentKb));
  if (!kb || !confirm('Delete knowledge base "' + kb.name + '" and all its documents?')) return;
  await api("/knowledge-bases/" + kb.id, { method: "DELETE" });
  state.currentKb = null;
  await loadKbs();
  await loadSessions();
};

$("kb-chat").onclick = () => {
  $("kb-select").value = state.currentKb;
  newChat(state.currentKb);
};

$("search-form").onsubmit = async (e) => {
  e.preventDefault();
  const q = $("search-q").value.trim();
  const out = $("search-results");
  out.innerHTML = "";
  if (!q) return;
  const hits = await api("/knowledge-bases/" + state.currentKb + "/search?q=" + encodeURIComponent(q));
  if (!hits.length) out.append(el("li", "muted", "No matching passages."));
  for (const h of hits) {
    const li = el("li");
    const head = el("div", "sr-head");
    head.append(el("span", null, "📄 " + h.fileName + (h.page ? " · p." + h.page : "")), el("span", "score", "match " + Math.round(h.score * 100) + "%"));
    li.append(head, el("div", "snip", h.snippet));
    out.append(li);
  }
};

// ================= Boot =================
async function enterApp() {
  state.user = await api("/users/me");
  $("me-avatar").textContent = initials(state.user);
  $("me-name").textContent = state.user.name || state.user.email;
  $("me-role").textContent = state.user.role === "ADMIN" ? "Admin" : "Member";
  $("nav-verified").classList.toggle("hidden", state.user.role !== "ADMIN");
  $("nav-admin").classList.toggle("hidden", state.user.role !== "ADMIN");
  refreshLikedCount();
  refreshPendingCount();
  refreshResetCount();
  refreshUsage();
  $("auth-view").classList.add("hidden");
  $("app-view").classList.remove("hidden");
  showView("chat");
  state.kbs = await api("/knowledge-bases");
  renderKbSelect();
  await loadSessions();
  updateKbHint();
  if (state.sessions[0]) await openSession(state.sessions[0].id);
  else renderMessages([]);
}

(async () => {
  setMode("login");
  const resetToken = new URLSearchParams(location.search).get("reset");
  if (resetToken) { await openResetLink(resetToken); return; }
  if (state.token) {
    // api() already logged out with the server's reason on 401; keep that message.
    try { await enterApp(); return; } catch { if (state.token) logout(); }
  }
  $("auth-view").classList.remove("hidden");
})();
