import { marked } from "./marked.js";

const $ = selector => document.querySelector(selector);
const themeButtons = document.querySelectorAll("#theme button");
const page = document.documentElement;

function updateThemeButtons() {
  for (const button of themeButtons) {
    button.setAttribute("aria-pressed", button.dataset.palette === page.dataset.theme);
  }
}

updateThemeButtons();
for (const button of themeButtons) {
  button.addEventListener("click", () => {
    page.dataset.theme = button.dataset.palette;
    updateThemeButtons();
    try {
      localStorage.setItem("ghostlight.theme", page.dataset.theme);
    } catch { /* The choice still applies for the current visit. */ }
  });
}

const storeKey = "model-chat.workspace.v1";
const modelButtons = document.querySelectorAll("#model button");
const models = Array.from(modelButtons, button => button.dataset.recipient);
const input = $("#message");
const statusLine = $("#status");
let pending = false;
let mode = "offline";
const readyModels = new Set();

function availableRecipients(preferred) {
  const available = preferred.filter(name => readyModels.has(name));
  if (available.length || !preferred.length) return available;
  const firstReady = models.find(name => readyModels.has(name));
  return firstReady ? [firstReady] : [];
}

function newThread() {
  return {id: crypto.randomUUID(), title: "New conversation", recipients: ["GPT"], draft: "", messages: []};
}

function loadWorkspace() {
  const value = localStorage.getItem(storeKey);
  if (value) {
    const saved = JSON.parse(value);
    if (Array.isArray(saved.threads) && saved.threads.some(t => t.id === saved.active)) {
      for (const thread of saved.threads) {
        if (Array.isArray(thread.recipients)) continue;
        thread.recipients = thread.recipient === "Both" ? ["GPT", "Claude"] :
          [models.includes(thread.recipient) ? thread.recipient : "GPT"];
        delete thread.recipient;
      }
      return saved;
    }
    throw new Error("Invalid workspace");
  }
  const thread = newThread();
  const legacy = JSON.parse(localStorage.getItem("model-chat.messages") || "[]");
  if (Array.isArray(legacy) && legacy.length) {
    thread.messages = legacy;
    thread.title = legacy.find(m => m.role === "user")?.content.slice(0, 48) || "Earlier conversation";
  }
  return {active: thread.id, threads: [thread]};
}

let workspace;
let storageEnabled = true;
try {
  workspace = loadWorkspace();
} catch {
  const thread = newThread();
  workspace = {active: thread.id, threads: [thread]};
  storageEnabled = false;
}

function activeThread() {
  return workspace.threads.find(t => t.id === workspace.active);
}

function save() {
  if (!storageEnabled) return;
  try {
    localStorage.setItem(storeKey, JSON.stringify(workspace));
  } catch {
    storageEnabled = false;
    statusLine.textContent = "Browser storage is unavailable. This session is temporary.";
  }
}

function note(text = "") {
  statusLine.textContent = text || (storageEnabled ? "" : "Browser storage is unavailable. This session is temporary.");
}

// Parse Markdown in an inert template. Only presentation elements are copied
// into the live document; model-provided HTML and attributes stay inert.
const markdownTags = new Set("P STRONG EM DEL UL OL LI H1 H2 H3 H4 H5 H6 BLOCKQUOTE PRE CODE BR HR A TABLE THEAD TBODY TR TH TD".split(" "));
const markdownOptions = {renderer: {html(token) {
  return token.text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}}};
marked.use(markdownOptions);

function copyMarkdownNode(node) {
  if (node.nodeType === Node.TEXT_NODE) return document.createTextNode(node.data);
  if (!markdownTags.has(node.nodeName)) return document.createTextNode(node.alt || node.textContent || "");
  const clean = document.createElement(node.localName);
  if (node.nodeName === "A" && /^https?:\/\//i.test(node.getAttribute("href") || "")) {
    clean.href = node.getAttribute("href");
    clean.target = "_blank";
    clean.rel = "noopener noreferrer";
  }
  if (node.nodeName === "OL" && node.hasAttribute("start")) clean.start = node.start;
  clean.append(...Array.from(node.childNodes, copyMarkdownNode));
  return clean;
}

function replyContent(source) {
  const content = document.createElement("div");
  content.className = "markdown";
  const template = document.createElement("template");
  template.innerHTML = marked.parse(source);
  content.append(...Array.from(template.content.childNodes, copyMarkdownNode));
  return content;
}

function updateComposer(recipients) {
  recipients = availableRecipients(recipients);
  for (const button of modelButtons) {
    button.setAttribute("aria-pressed", recipients.includes(button.dataset.recipient));
    button.disabled = pending || !readyModels.has(button.dataset.recipient);
  }
  const send = $("#send");
  send.disabled = pending || mode === "offline" || !recipients.length;
  send.textContent = pending ? "Sending…" : !recipients.length ? "Send" :
    recipients.length === models.length ? "Ask all 3" : "Ask " + recipients.join(" + ");
}

function render() {
  const thread = activeThread();
  $("#breadcrumb").textContent = thread.title;
  updateComposer(thread.recipients);
  input.value = thread.draft || "";
  $("#welcome").hidden = thread.messages.length > 0;
  $("#threads").replaceChildren(...workspace.threads.map(item => {
    const button = document.createElement("button");
    button.textContent = item.title;
    button.title = item.title;
    button.setAttribute("aria-current", String(item.id === thread.id));
    button.disabled = pending;
    button.onclick = () => { workspace.active = item.id; save(); note(); render(); };
    return button;
  }));
  $("#log").replaceChildren(...thread.messages.map(message => {
    const user = message.role === "user";
    const name = user ? "You" : message.author;
    const article = document.createElement("article");
    article.className = user ? "user" : name.toLowerCase();
    const avatar = document.createElement("i");
    avatar.textContent = name[0];
    avatar.setAttribute("aria-hidden", "true");
    const body = document.createElement("div");
    const heading = document.createElement("strong");
    heading.textContent = name;
    const meta = document.createElement("small");
    const addressed = message.recipients?.join(" + ") ??
      (message.recipient === "Both" ? "GPT + Claude" : message.recipient);
    meta.textContent = user ? "to " + addressed : message.mode === "demo" ? "Demo reply" : "";
    const content = user ? document.createElement("p") : replyContent(message.content);
    if (user) content.textContent = message.content;
    body.append(heading, meta, content);
    article.append(avatar, body);
    return article;
  }));
  $("#scroll").scrollTop = $("#scroll").scrollHeight;
  $("#rename-thread").disabled = pending || !storageEnabled;
  $("#delete-thread").disabled = pending || !storageEnabled;
  $("#new").disabled = pending;
  input.readOnly = pending;
  $("#starters").hidden = pending;
}

$("#rename-thread").onclick = () => {
  const thread = activeThread();
  const title = window.prompt("Conversation name", thread.title)?.trim();
  if (!title || pending) return;
  thread.title = title;
  thread.customTitle = true;
  save(); render(); note();
};

$("#delete-thread").onclick = () => {
  const thread = activeThread();
  if (pending || !window.confirm('Delete “' + thread.title + '” and its messages from this browser?')) return;
  const remaining = workspace.threads.filter(item => item.id !== thread.id);
  if (!remaining.length) remaining.push(newThread());
  const next = {active: remaining[0].id, threads: remaining};
  try {
    localStorage.setItem(storeKey, JSON.stringify(next));
  } catch {
    note("Could not save the deletion. Your conversation is still here.");
    return;
  }
  workspace = next;
  render();
  note("Conversation deleted.");
  input.focus();
};

$("#new").onclick = () => {
  let thread = activeThread();
  if (thread.messages.length || thread.draft || thread.customTitle) {
    thread = newThread();
    workspace.threads.unshift(thread);
    workspace.active = thread.id;
  }
  save(); note(); render(); input.focus();
};
for (const button of modelButtons) {
  button.addEventListener("click", () => {
    const thread = activeThread();
    const recipient = button.dataset.recipient;
    const available = availableRecipients(thread.recipients);
    const selected = available.includes(recipient);
    thread.recipients = models.filter(model => model === recipient ? !selected : available.includes(model));
    updateComposer(thread.recipients);
    save();
  });
}
input.oninput = () => { activeThread().draft = input.value; save(); };
input.onkeydown = event => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    if (!$("#send").disabled) $("form").requestSubmit();
  }
};
document.querySelectorAll("[data-prompt]").forEach(button => {
  button.onclick = () => { input.value = button.dataset.prompt; input.oninput(); input.focus(); };
});

$(".compose form").onsubmit = async event => {
  event.preventDefault();
  const thread = activeThread();
  const content = input.value.trim();
  const recipients = availableRecipients(thread.recipients);
  if (!content || pending || mode === "offline" || !recipients.length) return;
  const history = thread.messages.slice();
  const turn = {role: "user", recipients, content};
  pending = true;
  if (!history.length && !thread.customTitle) thread.title = content.slice(0, 48);
  thread.messages.push(turn);
  thread.draft = "";
  save();
  note("Waiting for " + recipients.join(" and ") + "…");
  render();
  try {
    const responses = await Promise.allSettled(recipients.map(async recipient => {
      const result = await fetch("/api/chat", {method: "POST", headers: {"Content-Type": "application/json"},
        body: JSON.stringify({role: turn.role, content, recipient, history})});
      const reply = await result.json();
      if (!result.ok) throw new Error(reply.error || "Could not send this message.");
      return reply;
    }));
    const replies = [];
    const errors = [];
    responses.forEach((response, index) => {
      if (response.status === "fulfilled") replies.push(response.value);
      else errors.push(recipients[index] + ": " + (response.reason?.message || "Could not send this message."));
    });
    if (replies.length) {
      thread.messages.push(...replies);
      save();
    }
    note(errors.join(" · "));
  } finally {
    pending = false;
    render();
    input.focus();
  }
};
const panel = $("dialog");
const keyField = $("#gemini-key");
const checking = new Set();
let checkingServer = false;
let panelShown = false;

function showConnection() {
  panelShown = true;
  if (!panel.open) panel.showModal();
}
$("#info").onclick = showConnection;
$("#connection").onclick = showConnection;
$("#close").onclick = () => panel.close();
panel.onclose = () => { keyField.value = ""; };
$("#check-models").onclick = connect;

function modelRow(name) {
  return document.querySelector(`[data-provider="${name}"]`);
}

function showModelStatus(name, state, message) {
  if (state === "ready") readyModels.add(name);
  else readyModels.delete(name);
  const row = modelRow(name);
  row.querySelector("p").textContent = message;
  const setup = row.querySelector("form, button");
  setup.hidden = state === "ready" || (name !== "Gemini" && state === "error");
  if (name !== "Gemini") {
    setup.textContent = state === "missing" ? "Install and sign in" : "Sign in";
  }
  $("#details").textContent = readyModels.size ? "You can chat with any connected model." :
    "Connect a model to start chatting.";
  updateComposer(activeThread().recipients);
}

async function checkModel(name) {
  if (checking.has(name)) return;
  checking.add(name);
  const row = modelRow(name);
  const button = row.querySelector("button");
  button.disabled = true;
  try {
    const response = await fetch("/api/models/" + name);
    if (!response.ok) throw new Error();
    const status = await response.json();
    showModelStatus(name, status.state, status.message);
    if (status.state !== "ready" && !panelShown) showConnection();
  } catch {
    row.querySelector("p").textContent = "Could not check the connection. Use Check again to retry.";
    if (!panelShown) showConnection();
  } finally {
    checking.delete(name);
    button.disabled = false;
  }
}

async function connectModel(name, body) {
  if (checking.has(name)) return;
  checking.add(name);
  const row = modelRow(name);
  const button = row.querySelector("button");
  const status = row.querySelector("p");
  button.disabled = true;
  status.textContent = name === "Gemini" ? "Testing the key…" :
    "Follow the prompts in the setup window. Sign-in may open in your browser.";
  try {
    const response = await fetch("/api/connect/" + name, {
      method: "POST", headers: {"Content-Type": "application/json"}, body,
      cache: "no-store",
    });
    const result = await response.json();
    if (response.ok) showModelStatus(name, result.state, result.message);
    else status.textContent = result.error || "Could not connect. Try again.";
  } catch {
    status.textContent = "Could not connect. Try again.";
  } finally {
    checking.delete(name);
    button.disabled = false;
  }
}

for (const name of ["GPT", "Claude"]) {
  modelRow(name).querySelector("button").onclick = () => connectModel(name, "{}");
}
$("#gemini-setup").onsubmit = event => {
  event.preventDefault();
  if (checking.has("Gemini")) return;
  const body = JSON.stringify({key: keyField.value});
  keyField.value = "";
  connectModel("Gemini", body);
};

async function connect() {
  if (checkingServer) return;
  checkingServer = true;
  try {
    const response = await fetch("/api/status");
    if (!response.ok) throw new Error();
    mode = (await response.json()).mode;
    $("#connection").textContent = mode === "live" ? "Connect models" : "Local demo";
    $("#providers").hidden = mode !== "live";
    if (mode === "live") {
      if (!readyModels.size) $("#details").textContent = "Checking connections…";
      note();
      await Promise.all(models.map(checkModel));
    } else {
      models.forEach(name => readyModels.add(name));
      $("#details").textContent = "Local demo with simulated replies.";
      note("Local demo · Simulated replies");
      updateComposer(activeThread().recipients);
    }
  } catch {
    mode = "offline";
    updateComposer(activeThread().recipients);
    $("#connection").textContent = "Offline";
    $("#details").textContent = "Open Ghostlight.exe and use Check again.";
    note("Could not reach Ghostlight.");
  } finally {
    checkingServer = false;
  }
}
render();
connect();

