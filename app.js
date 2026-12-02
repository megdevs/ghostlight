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
    fetch("/api/settings", {method: "PUT", headers: {"Content-Type": "application/json"},
      body: JSON.stringify({theme: page.dataset.theme})})
      .catch(() => { /* The choice still applies for the current visit. */ });
  });
}

const backupVersion = 1;
// Chats are saved by the local server. storedWorkspace is the last JSON written there:
// undefined if loading failed, null if nothing has been saved yet.
let storedWorkspace;
let revision = 0;
let emptyPlaceholder;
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

const defaultRecipient = "Claude";

function newThread() {
  return {id: crypto.randomUUID(), title: "New conversation", recipients: [defaultRecipient], draft: "", messages: []};
}

async function loadWorkspace() {
  const response = await fetch("/api/workspace", {cache: "no-store"});
  if (!response.ok) throw new Error("Saved chats are unavailable.");
  const stored = await response.json();
  revision = stored.revision;
  const saved = stored.workspace;
  if (saved) {
    if (Array.isArray(saved.threads) && saved.threads.some(t => t.id === saved.active)) {
      for (const thread of saved.threads) {
        if (Array.isArray(thread.recipients)) continue;
        thread.recipients = thread.recipient === "Both" ? ["GPT", "Claude"] :
          [models.includes(thread.recipient) ? thread.recipient : "GPT"];
        delete thread.recipient;
      }
      storedWorkspace = JSON.stringify(saved);
      return saved;
    }
    throw new Error("Invalid workspace");
  }
  const thread = newThread();
  emptyPlaceholder = thread;
  storedWorkspace = null;
  return {active: thread.id, threads: [thread]};
}

let workspace;
let storageEnabled = true;
let storageProblem = "";
try {
  workspace = await loadWorkspace();
} catch {
  const thread = newThread();
  workspace = {active: thread.id, threads: [thread]};
  storageEnabled = false;
  storageProblem = "Saved chats are unavailable. This session is temporary.";
}

function activeThread() {
  return workspace.threads.find(t => t.id === workspace.active);
}

function save() {
  if (!storageEnabled) return;
  writeWorkspace(workspace).catch(error => {
    storageEnabled = false;
    storageProblem = error.message + " New changes are not being saved.";
    statusLine.textContent = storageProblem;
  });
}

// Writes go out one at a time. A save made while another is in flight replaces any
// queued one, so only the newest workspace is sent next.
let queuedWorkspace = null;
let flushing = null;

function writeWorkspace(next) {
  queuedWorkspace = JSON.stringify(next);
  flushing ??= flushWorkspace();
  return flushing;
}

async function flushWorkspace() {
  // The finally block runs in the same step as the last queue check, so a save can't
  // join a write loop that has already finished.
  try {
    while (queuedWorkspace !== null) {
      const serialized = queuedWorkspace;
      queuedWorkspace = null;
      let response;
      try {
        response = await fetch("/api/workspace", {method: "PUT", headers: {"Content-Type": "application/json"},
          body: `{"revision":${revision},"workspace":${serialized}}`});
      } catch {
        throw new Error("Could not reach Ghostlight to save chats.");
      }
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.error || "Could not save chats.");
      revision = result.revision;
      storedWorkspace = serialized;
    }
  } finally {
    flushing = null;
  }
}

// The desktop window calls this before closing so the last edits reach the disk.
window.ghostlightFlush = () => (flushing ?? Promise.resolve()).then(() => true, () => false);

function note(text = "") {
  statusLine.textContent = text || storageProblem;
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

// Model @mentions address one message to the mentioned models without changing
// the thread's default recipients. Only a suggestion chosen from the list creates
// a mention; typed text such as "@Claude" or "me@example.com" stays plain text.
const mentionList = $("#mention-list");
const mentionChip = $("#mention-chip");
let mentions = [];    // [{model, start}]: the chosen "@Model" tokens in the draft
let lastValue = "";   // Draft text the mention positions were last checked against
let suggestions = null;
let dismissedAt = -1;

function validMention(candidate, value) {
  if (!candidate || !models.includes(candidate.model) || !Number.isInteger(candidate.start)) return null;
  const {model, start} = candidate;
  const end = start + model.length + 1;
  if (!value.startsWith("@" + model, start) || /[\p{L}\p{N}_]/u.test(value[end] || "")) return null;
  return {model, start};
}

function validMentions(candidates, value) {
  const valid = [];
  for (const candidate of Array.isArray(candidates) ? candidates : candidates ? [candidates] : []) {
    const checked = validMention(candidate, value);
    if (checked && !valid.some(m => m.model === checked.model)) valid.push(checked);
  }
  return valid.sort((a, b) => a.start - b.start);
}

function mentionedModels() {
  return models.filter(model => mentions.some(m => m.model === model));
}

function messageRecipients(thread) {
  if (mentions.length) return mentionedModels().filter(model => readyModels.has(model));
  return availableRecipients(thread.recipients);
}

// Move mentions with edits before them and drop any mention an edit touches.
function trackMentions() {
  const value = input.value;
  if (mentions.length) {
    const shortest = Math.min(value.length, lastValue.length);
    let prefix = 0;
    while (prefix < shortest && value[prefix] === lastValue[prefix]) prefix++;
    let suffix = 0;
    while (suffix < shortest - prefix &&
      value[value.length - 1 - suffix] === lastValue[lastValue.length - 1 - suffix]) suffix++;
    const editEnd = lastValue.length - suffix;
    const shift = value.length - lastValue.length;
    mentions = validMentions(mentions.flatMap(m => {
      if (editEnd <= m.start) return [{...m, start: m.start + shift}];
      if (prefix < m.start + m.model.length + 1) return [];
      return [m];
    }), value);
  }
  lastValue = value;
}

// Replace value[from, to) with text when the edit is known exactly (choosing or
// removing a mention), moving later mentions and dropping any the edit overlaps.
function editComposer(from, to, text) {
  const value = input.value;
  input.value = value.slice(0, from) + text + value.slice(to);
  lastValue = input.value;
  const shift = text.length - (to - from);
  mentions = validMentions(mentions.flatMap(m => {
    if (m.start >= to) return [{...m, start: m.start + shift}];
    if (m.start + m.model.length + 1 <= from) return [m];
    return [];
  }), input.value);
}

function setComposerText(value, saved) {
  input.value = value;
  lastValue = value;
  mentions = validMentions(saved, value);
  dismissedAt = -1;
  closeSuggestions();
  showMentions();
}

function saveDraft() {
  const thread = activeThread();
  thread.draft = input.value;
  delete thread.draftMention; // Single-mention drafts from earlier versions.
  if (mentions.length) thread.draftMentions = mentions.map(m => ({...m}));
  else delete thread.draftMentions;
  save();
}

function showMentions() {
  if (mentions.length) {
    const parts = ["This message → "];
    for (const m of mentions) {
      const label = document.createElement("b");
      label.textContent = "@" + m.model;
      const remove = document.createElement("button");
      remove.type = "button";
      remove.textContent = "×";
      remove.title = "Remove mention";
      remove.setAttribute("aria-label", "Remove @" + m.model + " mention");
      remove.disabled = pending;
      remove.onclick = () => removeMention(m.model);
      parts.push(label, remove);
    }
    mentionChip.replaceChildren(...parts);
  } else {
    mentionChip.replaceChildren();
  }
  updateComposer(activeThread().recipients);
}

function removeMention(model) {
  const m = mentions.find(m => m.model === model);
  if (!m || pending) return;
  const value = input.value;
  let end = m.start + model.length + 1;
  if (value[end] === " ") end++;
  editComposer(m.start, end, "");
  input.setSelectionRange(m.start, m.start);
  saveDraft();
  showMentions();
  input.focus();
}

function closeSuggestions() {
  suggestions = null;
  mentionList.hidden = true;
  mentionList.replaceChildren();
  input.setAttribute("aria-expanded", "false");
  input.removeAttribute("aria-activedescendant");
}

// Suggest models while the caret is in an "@word" token that starts a word.
function updateSuggestions() {
  if (pending || input.selectionStart !== input.selectionEnd) return closeSuggestions();
  const caret = input.selectionStart;
  const value = input.value;
  const before = /(?:^|\s)@([\p{L}\p{N}]*)$/u.exec(value.slice(0, caret));
  if (!before) {
    dismissedAt = -1;
    return closeSuggestions();
  }
  const start = caret - before[1].length - 1;
  if (start === dismissedAt) return closeSuggestions();
  const end = caret + /^[\p{L}\p{N}]*/u.exec(value.slice(caret))[0].length;
  const query = before[1].toLowerCase();
  const taken = mentionedModels();
  const matches = models.filter(model => readyModels.has(model) && !taken.includes(model) &&
    model.toLowerCase().startsWith(query));
  if (!matches.length) return closeSuggestions();
  const previous = suggestions?.matches[suggestions.active];
  suggestions = {start, end, matches, active: Math.max(0, matches.indexOf(previous))};
  renderSuggestions();
}

function renderSuggestions() {
  const {matches, active} = suggestions;
  mentionList.replaceChildren(...matches.map((model, index) => {
    const option = document.createElement("li");
    option.id = "mention-option-" + model;
    option.setAttribute("role", "option");
    option.setAttribute("aria-selected", String(index === active));
    const name = document.createElement("strong");
    name.textContent = "@" + model;
    const hint = document.createElement("span");
    hint.textContent = mentions.length ? model + " replies too" : "Only " + model + " replies";
    option.append(name, hint);
    option.onmousedown = event => event.preventDefault(); // Keep focus in the message box.
    option.onclick = () => chooseMention(model);
    return option;
  }));
  mentionList.hidden = false;
  input.setAttribute("aria-expanded", "true");
  input.setAttribute("aria-activedescendant", "mention-option-" + matches[active]);
}

function chooseMention(model) {
  if (!suggestions || pending) return;
  const {start, end} = suggestions;
  const value = input.value;
  const after = value.slice(end);
  const token = "@" + model + (/^\s/.test(after) ? "" : " ");
  editComposer(start, end, token);
  input.setSelectionRange(start + token.length, start + token.length);
  mentions = validMentions([...mentions, {model, start}], input.value);
  closeSuggestions();
  saveDraft();
  showMentions();
  input.focus();
}

function updateComposer(recipients) {
  recipients = availableRecipients(recipients);
  for (const button of modelButtons) {
    button.setAttribute("aria-pressed", recipients.includes(button.dataset.recipient));
    button.disabled = pending || !readyModels.has(button.dataset.recipient);
  }
  // Mentions override the default recipients for this message only.
  const target = mentions.length ? messageRecipients(activeThread()) : recipients;
  const send = $("#send");
  const uploading = uploadingTo(activeThread()).length > 0;
  send.disabled = pending || mode === "offline" || !target.length || uploading;
  $("#attach").disabled = pending || mode === "offline";
  send.textContent = pending ? "Sending…" : uploading ? "Adding files…" : !target.length ? "Send" :
    target.length === models.length ? "Ask all 3" : "Ask " + target.join(" + ");
}

const chatSearch = $("#chat-search");
const threadList = $("#threads");

function messageExcerpt(content, match) {
  const start = Math.max(0, match.index - 32);
  const end = Math.min(content.length, match.index + Math.min(match[0].length, 72) + 32);
  return (start ? "…" : "") + content.slice(start, end).replace(/\s+/g, " ").trim() +
    (end < content.length ? "…" : "");
}

function openThread(id, messageIndex, fromSearch) {
  if (pending) return;
  workspace.active = id;
  save();
  note();
  render(messageIndex);
  if (fromSearch && messageIndex === undefined) $("#breadcrumb").focus({preventScroll: true});
}

function renderThreads() {
  const query = chatSearch.value.trim();
  const matchQuery = query ? new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu") : null;
  const results = document.createDocumentFragment();

  function addResult(thread, messageIndex, excerpt) {
    const button = document.createElement("button");
    button.textContent = thread.title;
    button.title = thread.title;
    if (excerpt !== undefined) {
      const preview = document.createElement("span");
      preview.className = "search-excerpt";
      preview.textContent = excerpt;
      button.append(preview);
    } else {
      button.setAttribute("aria-current", String(thread.id === workspace.active));
    }
    button.disabled = pending;
    button.onclick = () => openThread(thread.id, messageIndex, Boolean(matchQuery));
    results.append(button);
  }

  for (const thread of workspace.threads) {
    if (!matchQuery || matchQuery.test(thread.title)) addResult(thread);
    if (!matchQuery) continue;
    thread.messages.forEach((message, index) => {
      const match = matchQuery.exec(message.content);
      if (match) addResult(thread, index, messageExcerpt(message.content, match));
    });
  }

  const count = results.childElementCount;
  $("#search-status").textContent = !matchQuery ? "" : !count ? "No chats or messages match." :
    count === 1 ? "1 match" : count + " matches";
  threadList.setAttribute("aria-label", matchQuery ? "Chat search results" : "Saved conversations");
  threadList.replaceChildren(results);
}

chatSearch.oninput = () => {
  renderThreads();
  threadList.scrollTop = 0;
};

function render(messageIndex) {
  const thread = activeThread();
  $("#breadcrumb").textContent = thread.title;
  setComposerText(thread.draft || "", thread.draftMentions ?? thread.draftMention);
  $("#welcome").hidden = thread.messages.length > 0;
  renderThreads();
  const log = $("#log");
  log.replaceChildren(...thread.messages.map(message => {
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
    body.append(heading, meta);
    if (!user || message.content) body.append(content);
    if (user && message.attachments?.length) body.append(messageAttachments(thread, message.attachments));
    article.append(avatar, body);
    return article;
  }));
  const scroll = $("#scroll");
  const target = log.children[messageIndex];
  if (target) {
    target.tabIndex = -1;
    target.classList.add("search-target");
    scroll.scrollTop += target.getBoundingClientRect().top - scroll.getBoundingClientRect().top - 10;
    target.focus({preventScroll: true});
  } else {
    scroll.scrollTop = scroll.scrollHeight;
  }
  $("#rename-thread").disabled = pending || !storageEnabled;
  $("#delete-thread").disabled = pending || !storageEnabled;
  $("#new").disabled = pending;
  $("#backup-chats").disabled = pending;
  $("#choose-backup").disabled = pending;
  input.readOnly = pending;
  $("#starters").hidden = pending;
  renderSources();
  loadSources(thread);
}

$("#rename-thread").onclick = () => {
  const thread = activeThread();
  const title = window.prompt("Conversation name", thread.title)?.trim();
  if (!title || pending) return;
  thread.title = title;
  thread.customTitle = true;
  save(); render(); note();
};

$("#delete-thread").onclick = async () => {
  const thread = activeThread();
  if (pending || !window.confirm('Delete “' + thread.title + '” and its messages from Ghostlight?')) return;
  const remaining = workspace.threads.filter(item => item.id !== thread.id);
  if (!remaining.length) remaining.push(newThread());
  const next = {active: remaining[0].id, threads: remaining};
  // Hold edits until the deletion is saved so a later save can't bring the conversation back.
  pending = true;
  render();
  try {
    await writeWorkspace(next);
  } catch {
    pending = false;
    render();
    note("Could not save the deletion. Your conversation is still here.");
    return;
  }
  pending = false;
  workspace = next;
  render();
  note("Conversation deleted.");
  input.focus();
  // The chat is gone from disk, so its sources go too.
  sourceLists.delete(thread.id);
  fetch(sourceURL(thread.id), {method: "DELETE"}).then(response => {
    if (!response.ok) throw new Error();
  }).catch(() => note("Conversation deleted, but its sources could not be removed."));
};

const restoreDialog = $("#restore-dialog");
const restoreButton = $("#confirm-restore");
const fileInput = $("#backup-file");
let restorePlan;
let previewRequest;

function invalidBackup() {
  throw new Error("This file is not a valid Ghostlight backup. Choose a JSON file exported by Back up chats.");
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validRecipients(value) {
  return Array.isArray(value) && value.every(name => models.includes(name)) &&
    new Set(value).size === value.length;
}

function backupAttachments(value) {
  if (!Array.isArray(value) || !value.length) invalidBackup();
  return value.map(item => {
    if (!isRecord(item) || typeof item.name !== "string" || !item.name ||
        !["image", "pdf", "text"].includes(item.type) || !Number.isInteger(item.size) || item.size < 0) invalidBackup();
    return {name: item.name, type: item.type, size: item.size};
  });
}

// Explicitly copy conversation fields so unrelated storage and provider settings
// never become part of the backup or get written back during a restore.
function backupMessage(message) {
  if (!isRecord(message) || typeof message.content !== "string") invalidBackup();
  const {role, content} = message;
  if (role === "user") {
    if (validRecipients(message.recipients) && message.recipients.length) {
      const copy = {role, content, recipients: message.recipients};
      if (message.attachments !== undefined) copy.attachments = backupAttachments(message.attachments);
      return copy;
    }
    if (message.recipients === undefined && (models.includes(message.recipient) || message.recipient === "Both")) {
      return {role, content, recipient: message.recipient};
    }
  }
  if (role === "assistant" && models.includes(message.author)) {
    const reply = {role, content, author: message.author};
    if (message.mode !== undefined) {
      if (message.mode !== "demo" && message.mode !== "live") invalidBackup();
      reply.mode = message.mode;
    }
    return reply;
  }
  invalidBackup();
}

function backupThread(thread) {
  if (!isRecord(thread) || typeof thread.id !== "string" || !thread.id.trim() ||
      typeof thread.title !== "string" || typeof thread.draft !== "string" ||
      !validRecipients(thread.recipients) || !Array.isArray(thread.messages) ||
      (thread.customTitle !== undefined && typeof thread.customTitle !== "boolean")) invalidBackup();
  const {id, title, draft, recipients} = thread;
  const copy = {id, title, draft, recipients, messages: thread.messages.map(backupMessage)};
  if (thread.customTitle) copy.customTitle = true;
  if (thread.restoredFrom !== undefined) {
    const source = thread.restoredFrom;
    if (!isRecord(source) || typeof source.id !== "string" || !source.id.trim() ||
        typeof source.digest !== "string" || !/^[a-f0-9]{64}$/.test(source.digest)) invalidBackup();
    copy.restoredFrom = {id: source.id, digest: source.digest};
  }
  return copy;
}

function readBackup(source) {
  let data;
  try { data = JSON.parse(source); } catch { invalidBackup(); }
  if (!isRecord(data) || !Number.isInteger(data.version)) invalidBackup();
  if (data.version !== backupVersion) throw new Error("This backup version is unsupported. Try opening it with a newer version of Ghostlight.");
  if (typeof data.exportedAt !== "string" || !Number.isFinite(Date.parse(data.exportedAt)) ||
      !Array.isArray(data.threads)) invalidBackup();
  const threads = data.threads.map(backupThread);
  const ids = new Set(threads.map(thread => thread.id));
  if (ids.size !== threads.length || (threads.length ? !ids.has(data.active) : data.active !== null)) invalidBackup();
  return {threads, active: data.active};
}

function conversationContent(thread) {
  const {id, restoredFrom, ...content} = backupThread(thread);
  // Compare legacy recipient labels with their equivalent current selections.
  content.messages = content.messages.map(message => {
    if (message.role !== "user" || message.recipients) return message;
    return {role: message.role, content: message.content,
      recipients: message.recipient === "Both" ? ["GPT", "Claude"] : [message.recipient]};
  });
  return JSON.stringify(content);
}

async function conversationDigest(content) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(content));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("");
}

function savedThreads() {
  const thread = workspace.threads[0];
  if (storedWorkspace === null && workspace.threads.length === 1 && thread === emptyPlaceholder &&
      !thread.messages.length && !thread.draft && !thread.customTitle && !thread.draftAttachments?.length &&
      thread.recipients.length === 1 && thread.recipients[0] === defaultRecipient) return [];
  return workspace.threads;
}

async function planRestore(backup) {
  const existing = savedThreads();
  const threads = existing.slice();
  const localById = new Map(existing.map(thread => [thread.id, thread]));
  const restored = new Set(existing.filter(thread => thread.restoredFrom)
    .map(({restoredFrom}) => JSON.stringify([restoredFrom.id, restoredFrom.digest])));
  const reservedIds = new Set([...localById.keys(), ...backup.threads.map(thread => thread.id)]);
  const counts = {added: 0, skipped: 0, copies: 0};
  for (const thread of backup.threads) {
    const local = localById.get(thread.id);
    const content = conversationContent(thread);
    if (local && conversationContent(local) === content) {
      counts.skipped++;
      continue;
    }
    if (local || restored.size) {
      const digest = await conversationDigest(content);
      const source = JSON.stringify([thread.id, digest]);
      if (restored.has(source)) {
        counts.skipped++;
        continue;
      }
      if (local) {
        let id;
        do { id = crypto.randomUUID(); } while (reservedIds.has(id));
        reservedIds.add(id);
        threads.push({...thread, id, title: thread.title + " (restored copy)",
          customTitle: true, restoredFrom: {id: thread.id, digest}});
        counts.copies++;
        continue;
      }
    }
    threads.push(thread);
    counts.added++;
  }
  return {counts, next: {threads, active: existing.length ? workspace.active : backup.active}};
}

$("#backup-chats").onclick = () => {
  const status = $("#manage-status");
  status.hidden = true;
  try {
    const threads = savedThreads().map(backupThread);
    const now = new Date();
    const day = [now.getFullYear(), String(now.getMonth() + 1).padStart(2, "0"),
      String(now.getDate()).padStart(2, "0")].join("-");
    const data = {version: backupVersion, exportedAt: now.toISOString(),
      active: threads.length ? workspace.active : null, threads};
    const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], {type: "application/json"}));
    const link = document.createElement("a");
    link.href = url;
    link.download = "ghostlight-backup-" + day + ".json";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch {
    status.textContent = "Could not back up these chats. Your conversations are still here.";
    status.hidden = false;
  }
};

function restoreError(message) {
  const error = $("#restore-error");
  error.textContent = message;
  error.hidden = false;
}

$("#choose-backup").onclick = () => fileInput.click();
fileInput.onchange = async () => {
  const file = fileInput.files[0];
  fileInput.value = "";
  if (!file || pending) return;
  $("#restore-summary").textContent = "Reading backup…";
  $("#restore-counts").hidden = true;
  $("#restore-error").hidden = true;
  restoreButton.hidden = true;
  restorePlan = null;
  restoreDialog.showModal();
  const request = {};
  previewRequest = request;
  try {
    const backup = readBackup(await file.text());
    const plan = await planRestore(backup);
    if (previewRequest !== request || !restoreDialog.open) return;
    restorePlan = plan;
    for (const [name, count] of Object.entries(plan.counts)) $("#restore-" + name).textContent = count;
    $("#restore-summary").textContent = "Review the changes before restoring.";
    $("#restore-counts").hidden = false;
    restoreButton.hidden = false;
  } catch (error) {
    if (previewRequest !== request || !restoreDialog.open) return;
    $("#restore-summary").textContent = "The backup could not be loaded.";
    restoreError(error.message);
  }
};

$("#cancel-restore").onclick = () => restoreDialog.close();
restoreButton.onclick = async () => {
  if (!restorePlan || restoreButton.disabled) return;
  const {counts, next} = restorePlan;
  if (counts.added || counts.copies) {
    if (storedWorkspace === undefined) {
      restoreError("The saved workspace could not be verified. Reload Ghostlight before trying again.");
      return;
    }
    restoreButton.disabled = true;
    try {
      await writeWorkspace(next);
    } catch (error) {
      restoreError(error.message + " Your existing chats are unchanged.");
      return;
    } finally {
      restoreButton.disabled = false;
    }
    workspace = next;
    storageEnabled = true;
    render();
  }
  restorePlan = null;
  restoreDialog.close();
  note(counts.added || counts.copies ? "Chats restored." : "No new chats to restore.");
};

$("#new").onclick = () => {
  let thread = activeThread();
  if (thread.messages.length || thread.draft || thread.customTitle || thread.draftAttachments?.length) {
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
input.oninput = () => {
  const hadMentions = mentionedModels().join();
  trackMentions();
  saveDraft();
  if (mentionedModels().join() !== hadMentions) showMentions();
  updateSuggestions();
};
input.addEventListener("click", updateSuggestions);
input.addEventListener("keyup", event => {
  if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) updateSuggestions();
});
input.addEventListener("blur", closeSuggestions);
input.onkeydown = event => {
  if (suggestions && !event.isComposing) {
    const {matches} = suggestions;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      suggestions.active = (suggestions.active + step + matches.length) % matches.length;
      renderSuggestions();
      return;
    }
    if ((event.key === "Enter" && !event.shiftKey) || (event.key === "Tab" && !event.shiftKey)) {
      event.preventDefault();
      chooseMention(matches[suggestions.active]);
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      dismissedAt = suggestions.start;
      closeSuggestions();
      return;
    }
  }
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    if (!$("#send").disabled) $("form").requestSubmit();
  }
};
document.querySelectorAll("[data-prompt]").forEach(button => {
  button.onclick = () => { input.value = button.dataset.prompt; input.oninput(); input.focus(); };
});

// Sources are files added to a chat. The server keeps each thread's files in their own
// folder and models open them when a message needs them. Attaching a file adds it to the
// thread's sources and marks it on the message being written; Add files in the Sources
// panel adds it without marking a message.
const sourceLimit = 10 * 1024 * 1024;
const attachLimit = 20;
const sourceFile = $("#source-file");
const sourcesPanel = $("#sources-panel");
const sourcesButton = $("#sources-button");
const attachmentList = $("#attachments");
const viewer = $("#source-viewer");
const sourceLists = new Map();  // Thread id → [{name, type, size}] as the server last reported.
const uploads = new Set();      // {thread, name, attach} for files still being sent.
let pickerAttaches = true;      // What the open file picker is for: attaching, or only adding sources.

function sourceURL(threadId, name) {
  return "/api/sources/" + encodeURIComponent(threadId) + (name === undefined ? "" : "/" + encodeURIComponent(name));
}

function uploadingTo(thread) {
  return [...uploads].filter(upload => upload.thread === thread.id);
}

function knownSource(thread, name) {
  const list = sourceLists.get(thread.id);
  return list ? list.some(source => source.name === name) : undefined;  // undefined: not loaded yet.
}

function formatSize(size) {
  if (size < 1024) return size + " bytes";
  return size < 1024 * 1024 ? (size / 1024).toFixed(0) + " KB" : (size / 1024 / 1024).toFixed(1) + " MB";
}

function sourceIcon(type) {
  const icon = document.createElement("span");
  icon.className = "source-icon";
  icon.setAttribute("aria-hidden", "true");
  icon.textContent = type === "pdf" ? "PDF" : type === "image" ? "IMG" : "TXT";
  return icon;
}

function sourceVisual(threadId, source) {
  if (source.type !== "image") return sourceIcon(source.type);
  const image = document.createElement("img");
  image.className = "source-thumb";
  image.alt = "";
  image.src = sourceURL(threadId, source.name);
  image.onerror = () => image.replaceWith(sourceIcon("image"));
  return image;
}

function sourceChip(thread, source, {onRemove, removeLabel} = {}) {
  const chip = document.createElement("li");
  chip.className = "chip";
  chip.dataset.name = source.name;
  const open = document.createElement("button");
  open.type = "button";
  open.className = "chip-open";
  open.title = source.name + " · " + formatSize(source.size);
  const name = document.createElement("span");
  name.className = "chip-name";
  name.textContent = source.name;
  open.append(sourceVisual(thread.id, source), name);
  open.onclick = () => openSource(thread, source);
  chip.append(open);
  if (onRemove) {
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "chip-remove";
    remove.textContent = "×";
    remove.setAttribute("aria-label", removeLabel);
    remove.title = removeLabel;
    remove.disabled = pending;
    remove.onclick = onRemove;
    chip.append(remove);
  }
  return chip;
}

function messageAttachments(thread, attachments) {
  const list = document.createElement("ul");
  list.className = "message-attachments";
  list.setAttribute("aria-label", "Attached files");
  list.append(...attachments.map(source => sourceChip(thread, source)));
  return list;
}

// Show which sent attachments are still sources. Removed ones stay listed, struck through.
function markRemovedAttachments(thread) {
  for (const chip of document.querySelectorAll(".message-attachments .chip")) {
    const removed = knownSource(thread, chip.dataset.name) === false;
    chip.classList.toggle("removed", removed);
    const open = chip.querySelector(".chip-open");
    open.disabled = removed;
    open.title = removed ? chip.dataset.name + " was removed from this chat's sources" : open.title;
  }
}

function renderAttachments() {
  const thread = activeThread();
  const chips = (thread.draftAttachments ?? []).map(source => sourceChip(thread, source, {
    onRemove: () => removeAttachment(source.name),
    removeLabel: "Remove " + source.name + " from this message",
  }));
  for (const upload of uploadingTo(thread).filter(upload => upload.attach)) {
    const chip = document.createElement("li");
    chip.className = "chip uploading";
    const name = document.createElement("span");
    name.className = "chip-name";
    name.textContent = upload.name + " · Adding…";
    chip.append(sourceIcon(upload.type), name);
    chips.push(chip);
  }
  attachmentList.replaceChildren(...chips);
  attachmentList.hidden = !chips.length;
  updateComposer(thread.recipients);
}

function renderSourcesPanel() {
  const thread = activeThread();
  const list = sourceLists.get(thread.id) ?? [];
  $("#sources-count").textContent = list.length || "";
  sourcesButton.setAttribute("aria-label", list.length === 1 ? "Sources, 1 file" : `Sources, ${list.length} files`);
  $("#add-sources").disabled = pending || mode === "offline";
  $("#sources-list").replaceChildren(...list.map(source => {
    const row = document.createElement("li");
    const open = document.createElement("button");
    open.type = "button";
    open.className = "source-open";
    const name = document.createElement("span");
    name.textContent = source.name;
    const detail = document.createElement("small");
    detail.textContent = {image: "Image", pdf: "PDF", text: "Text"}[source.type] + " · " + formatSize(source.size);
    open.append(name, detail);
    open.onclick = () => openSource(thread, source);
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "source-remove";
    remove.textContent = "Remove";
    remove.setAttribute("aria-label", "Remove " + source.name);
    remove.disabled = pending;
    remove.onclick = () => {
      if (window.confirm(`Remove “${source.name}” from this chat? Models will no longer be able to open it.`)) {
        deleteSource(thread, source.name);
      }
    };
    row.append(sourceVisual(thread.id, source), open, remove);
    return row;
  }));
}

function renderSources() {
  renderAttachments();
  renderSourcesPanel();
  markRemovedAttachments(activeThread());
}

async function loadSources(thread) {
  try {
    const response = await fetch(sourceURL(thread.id), {cache: "no-store"});
    if (!response.ok) return;
    sourceLists.set(thread.id, (await response.json()).sources);
  } catch {
    return;  // Keep what was shown; the server may be restarting.
  }
  if (thread === activeThread()) {
    renderSourcesPanel();
    markRemovedAttachments(thread);
  }
}

function fileType(file) {
  return file.type.startsWith("image/") ? "image" : file.type === "application/pdf" ? "pdf" : "text";
}

// Upload files to the active thread. attach also marks them on the message being written.
async function addFiles(files, attach) {
  const thread = activeThread();
  files = Array.from(files);
  if (pending || mode === "offline" || !files.length) return;
  const problems = [];
  const before = new Set((sourceLists.get(thread.id) ?? []).map(source => source.name));
  const room = attachLimit - (thread.draftAttachments?.length ?? 0) - uploadingTo(thread).filter(u => u.attach).length;
  if (attach && files.length > room) {
    problems.push(`A message can have up to ${attachLimit} attachments.`);
    files = files.slice(0, Math.max(0, room));
  }
  const added = [];  // Uploaded sources by file position, so chips keep the order files were chosen.
  await Promise.all(files.map(async (file, index) => {
    const label = file.name || "Pasted image";
    if (!file.size) return problems.push(label + " is empty.");
    if (file.size > sourceLimit) return problems.push(label + " is larger than 10 MB.");
    const upload = {thread: thread.id, name: label, type: fileType(file), attach};
    uploads.add(upload);
    if (thread === activeThread()) renderAttachments();
    try {
      const response = await fetch(sourceURL(thread.id) + "?name=" + encodeURIComponent(file.name || "pasted-image.png"),
        {method: "POST", headers: {"Content-Type": "application/octet-stream"}, body: file});
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.error || "Could not add this file.");
      const list = sourceLists.get(thread.id) ?? [];
      if (!list.some(source => source.name === result.name)) list.push(result);
      sourceLists.set(thread.id, list);
      added[index] = result;
    } catch (error) {
      problems.push(label + ": " + (error.message === "Failed to fetch" ? "Could not reach Ghostlight." : error.message));
    } finally {
      uploads.delete(upload);
    }
  }));
  if (attach) {
    for (const {name, type, size} of added.filter(Boolean)) {
      if (thread.draftAttachments?.some(source => source.name === name)) continue;
      // fresh: this upload created the source, so un-attaching it before sending removes it.
      (thread.draftAttachments ??= []).push({name, type, size, ...(before.has(name) ? {} : {fresh: true})});
    }
    save();
  }
  if (thread === activeThread()) {
    renderSources();
    $("#sources-status").textContent = attach ? "" : problems.join(" ");
  }
  if (attach) note(problems.join(" · "));
}

async function deleteSource(thread, name) {
  try {
    const response = await fetch(sourceURL(thread.id, name), {method: "DELETE"});
    const result = await response.json().catch(() => ({}));
    if (!response.ok && response.status !== 404) throw new Error(result.error || "Could not remove the source.");
    sourceLists.set(thread.id, result.sources ?? (sourceLists.get(thread.id) ?? []).filter(s => s.name !== name));
  } catch (error) {
    note(error.message === "Failed to fetch" ? "Could not reach Ghostlight." : error.message);
    return;
  }
  if (thread.draftAttachments?.some(source => source.name === name)) {
    thread.draftAttachments = thread.draftAttachments.filter(source => source.name !== name);
    save();
  }
  if (thread === activeThread()) renderSources();
}

function removeAttachment(name) {
  const thread = activeThread();
  const attachment = thread.draftAttachments?.find(source => source.name === name);
  if (!attachment || pending) return;
  thread.draftAttachments = thread.draftAttachments.filter(source => source !== attachment);
  if (!thread.draftAttachments.length) delete thread.draftAttachments;
  save();
  renderAttachments();
  const sent = thread.messages.some(message => message.attachments?.some(source => source.name === name));
  if (attachment.fresh && !sent) deleteSource(thread, name);
  input.focus();
}

async function openSource(thread, source) {
  if (knownSource(thread, source.name) === false) return;
  const url = sourceURL(thread.id, source.name);
  $("#viewer-title").textContent = source.name;
  const body = $("#viewer-body");
  if (source.type === "image") {
    const image = document.createElement("img");
    image.src = url;
    image.alt = source.name;
    body.replaceChildren(image);
  } else if (source.type === "pdf") {
    const frame = document.createElement("iframe");
    frame.src = url;
    frame.title = source.name;
    body.replaceChildren(frame);
  } else {
    const text = document.createElement("pre");
    text.textContent = "Loading…";
    body.replaceChildren(text);
    fetch(url, {cache: "no-store"})
      .then(response => response.ok ? response.text() : Promise.reject())
      .then(content => { text.textContent = content; },
        () => { text.textContent = "This source could not be opened. It may have been removed."; });
  }
  viewer.showModal();
}

$("#close-viewer").onclick = () => viewer.close();
viewer.onclose = () => $("#viewer-body").replaceChildren();

function setSourcesPanel(open) {
  sourcesPanel.hidden = !open;
  sourcesButton.setAttribute("aria-expanded", String(open));
  if (open) {
    $("#sources-status").textContent = "";
    loadSources(activeThread());
  }
}
sourcesButton.onclick = () => setSourcesPanel(sourcesPanel.hidden);
document.addEventListener("click", event => {
  // Opening the file picker clicks the hidden file input, which is not a click outside.
  if (!sourcesPanel.hidden && !sourcesPanel.contains(event.target) && !sourcesButton.contains(event.target) &&
      event.target !== sourceFile && !document.querySelector("dialog[open]")) setSourcesPanel(false);
});
document.addEventListener("keydown", event => {
  if (event.key === "Escape" && !sourcesPanel.hidden && !document.querySelector("dialog[open]")) {
    setSourcesPanel(false);
    sourcesButton.focus();
  }
});

function chooseFiles(attach) {
  pickerAttaches = attach;
  sourceFile.click();
}
$("#attach").onclick = () => chooseFiles(true);
$("#add-sources").onclick = () => chooseFiles(false);
sourceFile.onchange = () => {
  const files = Array.from(sourceFile.files);
  sourceFile.value = "";
  addFiles(files, pickerAttaches);
};

// Pasting a screenshot or copied files attaches them. Pastes that carry text (which some
// apps also put on the clipboard as an image) stay ordinary text pastes.
input.addEventListener("paste", event => {
  const data = event.clipboardData;
  if (!data?.files.length || data.types.includes("text/plain")) return;
  event.preventDefault();
  addFiles(data.files, true);
});

// Files dropped anywhere in the window are attached. Every file drop is intercepted, even
// when Ghostlight can't take it, so the window never navigates away to the dropped file.
const dropOverlay = $("#drop-overlay");
let dragDepth = 0;
const draggingFiles = event => Array.from(event.dataTransfer?.types ?? []).includes("Files");
const canDrop = () => !pending && mode !== "offline" && !document.querySelector("dialog[open]");
document.addEventListener("dragenter", event => {
  if (!draggingFiles(event)) return;
  event.preventDefault();
  dragDepth++;
  dropOverlay.hidden = !canDrop();
});
document.addEventListener("dragover", event => {
  if (!draggingFiles(event)) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = canDrop() ? "copy" : "none";
});
document.addEventListener("dragleave", event => {
  if (!draggingFiles(event)) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) dropOverlay.hidden = true;
});
document.addEventListener("drop", event => {
  if (!draggingFiles(event)) return;
  event.preventDefault();
  dragDepth = 0;
  dropOverlay.hidden = true;
  if (canDrop()) addFiles(event.dataTransfer.files, true);
});

$(".compose form").onsubmit = async event => {
  event.preventDefault();
  const thread = activeThread();
  const content = input.value.trim();
  const attachments = (thread.draftAttachments ?? []).map(({name, type, size}) => ({name, type, size}));
  // Mentions route this turn only; thread.recipients stays the chat default.
  const recipients = messageRecipients(thread);
  if ((!content && !attachments.length) || pending || mode === "offline" || !recipients.length ||
      uploadingTo(thread).length) return;
  const history = thread.messages.slice();
  const turn = {role: "user", recipients, content};
  if (attachments.length) turn.attachments = attachments;
  pending = true;
  if (!history.length && !thread.customTitle) {
    thread.title = (content || attachments.map(a => a.name).join(", ")).slice(0, 48);
  }
  thread.messages.push(turn);
  thread.draft = "";
  delete thread.draftMention;
  delete thread.draftMentions;
  delete thread.draftAttachments;
  mentions = [];
  save();
  note("Waiting for " + recipients.join(" and ") + "…");
  render();
  try {
    const responses = await Promise.allSettled(recipients.map(async recipient => {
      const result = await fetch("/api/chat", {method: "POST", headers: {"Content-Type": "application/json"},
        body: JSON.stringify({role: turn.role, content, recipient, history, thread: thread.id,
          ...(attachments.length ? {attachments} : {})})});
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
const panel = $("#connection-dialog");
const keyField = $("#gemini-key");
const checking = new Set();
let checkingServer = false;
let panelShown = false;

function showConnection() {
  if (restoreDialog.open) return;
  panelShown = true;
  if (!panel.open) panel.showModal();
}
$("#info").onclick = showConnection;
$("#connection").onclick = showConnection;
$("#close").onclick = () => panel.close();
panel.onclose = () => {
  keyField.value = "";
  // Fold away an unused "Replace key" form while Gemini is still connected.
  if (readyModels.has("Gemini") && mode === "live" && !checking.has("Gemini")) {
    $("#gemini-setup").hidden = true;
    modelAction("Gemini", "switch").hidden = false;
  }
};
$("#check-models").onclick = connect;

function modelRow(name) {
  return document.querySelector(`[data-provider="${name}"]`);
}

function modelAction(name, action) {
  return modelRow(name).querySelector(`[data-action="${action}"]`);
}

function setModelBusy(name, busy) {
  for (const button of modelRow(name).querySelectorAll("button")) button.disabled = busy;
}

// status: {state, message, removable}. removable means Ghostlight holds a sign-in or key it can remove.
function showModelStatus(name, status) {
  const ready = status.state === "ready";
  if (ready) readyModels.add(name);
  else readyModels.delete(name);
  modelRow(name).querySelector("p").textContent = status.message;
  if (name === "Gemini") {
    $("#gemini-setup").hidden = ready;
  } else {
    const signIn = modelAction(name, "connect");
    signIn.hidden = ready || status.state === "error";
    signIn.textContent = status.state === "missing" ? "Install and sign in" : "Sign in";
  }
  modelAction(name, "switch").hidden = !ready;
  modelAction(name, "disconnect").hidden = !status.removable;
  $("#details").textContent = readyModels.size ? "You can chat with any connected model." :
    "Connect a model to start chatting.";
  updateComposer(activeThread().recipients);
}

async function checkModel(name) {
  if (checking.has(name)) return;
  checking.add(name);
  const row = modelRow(name);
  setModelBusy(name, true);
  try {
    const response = await fetch("/api/models/" + name);
    if (!response.ok) throw new Error();
    const status = await response.json();
    showModelStatus(name, status);
    if (status.state !== "ready" && !panelShown) showConnection();
  } catch {
    row.querySelector("p").textContent = "Could not check the connection. Use Check again to retry.";
    if (!panelShown) showConnection();
  } finally {
    checking.delete(name);
    setModelBusy(name, false);
  }
}

// endpoint is "connect" or "disconnect". On failure, refresh the row so its buttons match
// the real sign-in (a failed account change may have signed out), then show the error.
async function changeModel(name, endpoint, body, progress) {
  if (checking.has(name)) return;
  checking.add(name);
  const status = modelRow(name).querySelector("p");
  const fallback = endpoint === "connect" ? "Could not connect. Try again." : "Could not sign out. Try again.";
  let error = "";
  setModelBusy(name, true);
  status.textContent = progress;
  try {
    const response = await fetch(`/api/${endpoint}/${name}`, {
      method: "POST", headers: {"Content-Type": "application/json"}, body,
      cache: "no-store",
    });
    const result = await response.json();
    if (response.ok) showModelStatus(name, result);
    else error = result.error || fallback;
  } catch {
    error = fallback;
  } finally {
    checking.delete(name);
    setModelBusy(name, false);
  }
  if (error) {
    await checkModel(name);
    status.textContent = error;
  }
}

const signInProgress = "Follow the prompts in the setup window. Sign-in may open in your browser.";
for (const name of ["GPT", "Claude"]) {
  modelAction(name, "connect").onclick = () => changeModel(name, "connect", "{}", signInProgress);
  modelAction(name, "switch").onclick = () => {
    if (!window.confirm(`Sign Ghostlight out of ${name} and sign in with another account?`)) return;
    changeModel(name, "connect", JSON.stringify({switch: true}),
      "Signing out. Then follow the prompts in the setup window to sign in with the other account.");
  };
  modelAction(name, "disconnect").onclick = () => {
    if (!window.confirm(`Sign Ghostlight out of ${name}? Other apps on this PC stay signed in.`)) return;
    changeModel(name, "disconnect", "{}", "Signing out…");
  };
}
modelAction("Gemini", "switch").onclick = () => {
  modelAction("Gemini", "switch").hidden = true;
  $("#gemini-setup").hidden = false;
  keyField.focus();
};
modelAction("Gemini", "disconnect").onclick = () => {
  if (!window.confirm("Remove the saved Gemini key from Ghostlight?")) return;
  changeModel("Gemini", "disconnect", "{}", "Removing the key…");
};
$("#gemini-setup").onsubmit = event => {
  event.preventDefault();
  if (checking.has("Gemini")) return;
  const body = JSON.stringify({key: keyField.value});
  keyField.value = "";
  changeModel("Gemini", "connect", body, "Testing the key…");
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

