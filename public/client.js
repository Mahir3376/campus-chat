/**
 * client.js — auth gate + text chat.
 * Flow: /me check → (Google sign-in → /auth/google → cookie) → landing →
 *       find → matched → chat → New / Stop / Report.
 */
/* global io, google */

const $ = (id) => document.getElementById(id);

const gate = $("gate");
const landing = $("landing");
const chatScreen = $("chat");
const gateError = $("gate-error");

const tagList = $("tag-list");
const interestInput = $("interests");
const startChatBtn = $("start-chat");

const statusBar = $("status-bar");
const messagesEl = $("messages");
const typingEl = $("typing");
const msgInput = $("msg-input");
const sendBtn = $("send-btn");
const newBtn = $("new-btn");
const stopBtn = $("stop-btn");
const reportBtn = $("report-btn");

let socket = null;
let inChat = false;
let interests = [];

// ---------------------------------------------------------------------------
// Screens
// ---------------------------------------------------------------------------
function showScreen(el) {
  for (const s of [gate, landing, chatScreen]) s.classList.remove("active");
  el.classList.add("active");
}

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------
async function boot() {
  const me = await fetch("/me");
  if (me.ok) {
    connectSocket();
    showScreen(landing);
    return;
  }
  if (me.status === 403) {
    const body = await me.json();
    showGateError(banMessage(body.until));
  }
  await setupGoogleButton();
  showScreen(gate);
}

function banMessage(until) {
  return until
    ? `This account is banned until ${new Date(until).toLocaleString()}.`
    : "This account is permanently banned.";
}

async function setupGoogleButton() {
  const cfg = await (await fetch("/config")).json();
  if (!cfg.googleClientId) {
    showGateError("Server has no GOOGLE_CLIENT_ID configured. See README.");
    return;
  }
  const render = () => {
    google.accounts.id.initialize({
      client_id: cfg.googleClientId,
      hosted_domain: cfg.domain, // UI hint only; the server re-verifies
      callback: onGoogleCredential,
    });
    google.accounts.id.renderButton($("google-btn"), {
      theme: "filled_black",
      size: "large",
      text: "continue_with",
      width: 280,
    });
  };
  if (window.google && google.accounts) render();
  else window.addEventListener("load", render);
}

async function onGoogleCredential(response) {
  const res = await fetch("/auth/google", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ credential: response.credential }),
  });
  if (res.ok) {
    connectSocket();
    showScreen(landing);
  } else {
    const body = await res.json().catch(() => ({}));
    showGateError(body.error || "Sign-in failed. Use your college account.");
  }
}

function showGateError(msg) {
  gateError.textContent = msg;
  gateError.hidden = false;
}

// ---------------------------------------------------------------------------
// Socket lifecycle
// ---------------------------------------------------------------------------
function connectSocket() {
  if (socket) return;
  socket = io();

  socket.on("connect_error", (err) => {
    if (err.message === "banned") {
      showGateError("This account is banned.");
      showScreen(gate);
    } else if (err.message === "unauthorized") {
      showScreen(gate);
    }
  });

  socket.on("online-count", (n) => {
    $("online-count").textContent = n;
    $("online-count-gate").textContent = n;
  });

  socket.on("waiting", () =>
    setStatus("Looking for someone you can chat with…")
  );

  socket.on("matched", ({ commonInterests: shared }) => {
    inChat = true;
    clearChat();
    setStatus("You're now chatting with a random stranger.", true);
    addMessage("You're now chatting with a random stranger. Say hi!", "system");
    if (shared && shared.length) addMessage(`You both like: ${shared.join(", ")}`, "system");
    setComposerEnabled(true);
  });

  socket.on("message", (text) => {
    typingEl.hidden = true;
    addMessage(text, "stranger");
  });

  socket.on("typing", (t) => { typingEl.hidden = !t; });

  socket.on("partner-left", () => {
    inChat = false;
    addMessage("Stranger has disconnected.", "system");
    setStatus("Stranger disconnected. Press New to find another.");
    setComposerEnabled(false);
    typingEl.hidden = true;
  });

  socket.on("rate-limited", (msg) => addMessage(msg, "system"));

  socket.on("banned", () => {
    showGateError("This account has been banned after multiple reports.");
    showScreen(gate);
  });
}

// ---------------------------------------------------------------------------
// Chat UI helpers
// ---------------------------------------------------------------------------
function setStatus(text, live = false) {
  statusBar.textContent = text;
  statusBar.classList.toggle("live", live);
}

function addMessage(text, who) {
  const el = document.createElement("div");
  el.className = `msg ${who}`;
  el.textContent = text; // textContent → immune to HTML injection
  messagesEl.appendChild(el);
  messagesEl.scrollTop = messagesEl.scrollHeight;
}

function setComposerEnabled(enabled) {
  msgInput.disabled = !enabled;
  sendBtn.disabled = !enabled;
  if (enabled) msgInput.focus();
}

function clearChat() {
  messagesEl.innerHTML = "";
  typingEl.hidden = true;
}

// ---------------------------------------------------------------------------
// Interest tags
// ---------------------------------------------------------------------------
function renderTags() {
  tagList.innerHTML = "";
  interests.forEach((tag, i) => {
    const el = document.createElement("span");
    el.className = "tag";
    el.textContent = tag;
    const rm = document.createElement("button");
    rm.textContent = "×";
    rm.setAttribute("aria-label", `Remove ${tag}`);
    rm.addEventListener("click", () => { interests.splice(i, 1); renderTags(); });
    el.appendChild(rm);
    tagList.appendChild(el);
  });
}

interestInput.addEventListener("keydown", (e) => {
  if (e.key !== "Enter" && e.key !== ",") return;
  e.preventDefault();
  const v = interestInput.value.trim().toLowerCase();
  if (v && !interests.includes(v) && interests.length < 10) {
    interests.push(v);
    renderTags();
  }
  interestInput.value = "";
});

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------
function findStranger() {
  clearChat();
  setComposerEnabled(false);
  setStatus("Looking for someone you can chat with…");
  showScreen(chatScreen);
  socket.emit("find", { interests });
}

function sendMessage() {
  const text = msgInput.value.trim();
  if (!text || !inChat) return;
  socket.emit("message", text);
  addMessage(text, "you");
  msgInput.value = "";
  socket.emit("typing", false);
}

startChatBtn.addEventListener("click", findStranger);
sendBtn.addEventListener("click", sendMessage);
msgInput.addEventListener("keydown", (e) => { if (e.key === "Enter") sendMessage(); });

let typingTimer = null;
msgInput.addEventListener("input", () => {
  if (!inChat) return;
  socket.emit("typing", true);
  clearTimeout(typingTimer);
  typingTimer = setTimeout(() => socket.emit("typing", false), 1200);
});

newBtn.addEventListener("click", () => {
  socket.emit("next");
  inChat = false;
  findStranger();
});

stopBtn.addEventListener("click", () => {
  socket.emit("stop");
  inChat = false;
  showScreen(landing);
});

reportBtn.addEventListener("click", () => {
  if (!inChat) return;
  socket.emit("report");
  inChat = false;
  addMessage("Report sent with the recent messages as evidence.", "system");
  setStatus("Report sent. Press New to find another stranger.");
  setComposerEnabled(false);
});

// Esc-Esc to skip, like the original.
let lastEsc = 0;
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || !chatScreen.classList.contains("active")) return;
  const now = Date.now();
  if (now - lastEsc < 600) newBtn.click();
  lastEsc = now;
});

boot();
