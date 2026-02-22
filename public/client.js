const socket = io();

let activeChat = null;
let chats = [];
let currentUser = null;
let friends = [];
let activeGroupMembers = [];
let groupModalMode = "create";
let replyTarget = null;
const messageMaps = new Map();

const SYSTEM_ACCOUNT = "abri";
const SYSTEM_AVATAR = "abri.png";
const MAX_IMAGE_BYTES = 700 * 1024;
const MAX_IMAGE_DIM = 1280;

const MOBILE_BREAKPOINT = 840;

const chatListEl = document.getElementById("chatList");
const messagesEl = document.getElementById("messages");
const chatTitle = document.getElementById("chatTitle");
const chatSubtitle = document.getElementById("chatSubtitle");
const form = document.getElementById("form");
const textInput = document.getElementById("text");
const chatSearch = document.getElementById("chatSearch");
const mobileBack = document.getElementById("mobileBack");
const friendRequestsEl = document.getElementById("friendRequests");
const groupMembersEl = document.getElementById("groupMembers");
const btnAddMembers = document.getElementById("btnAddMembers");
const groupModal = document.getElementById("groupModal");
const groupModalTitle = document.getElementById("groupModalTitle");
const groupModalName = document.getElementById("groupModalName");
const groupModalList = document.getElementById("groupModalList");
const groupModalCancel = document.getElementById("groupModalCancel");
const groupModalSubmit = document.getElementById("groupModalSubmit");
const replyBar = document.getElementById("replyBar");
const replyTitle = document.getElementById("replyTitle");
const replyPreview = document.getElementById("replyPreview");
const replyCancel = document.getElementById("replyCancel");
const btnImage = document.getElementById("btnImage");
const imageInput = document.getElementById("imageInput");

function initials(value) {
  const words = String(value || "").trim().split(/\s+/).filter(Boolean);
  if (!words.length) return "?";
  if (words.length === 1) return words[0].slice(0, 2);
  return (words[0][0] + words[1][0]).slice(0, 2);
}

function toTime(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function chatStorageKey() {
  return `abrichat.chats.${currentUser}`;
}

function saveChats() {
  if (!currentUser) return;
  try {
    localStorage.setItem(chatStorageKey(), JSON.stringify(chats));
  } catch {
    // ignore storage failures
  }
}

function loadSavedChats() {
  if (!currentUser) return [];
  try {
    const raw = localStorage.getItem(chatStorageKey());
    const parsed = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((c) => c && c.id && c.type && c.ref && c.title);
  } catch {
    return [];
  }
}

function mergeChats(incomingChats) {
  const map = new Map();
  [...incomingChats, ...chats].forEach((chat) => {
    if (!map.has(chat.id)) {
      map.set(chat.id, chat);
      return;
    }
    const existing = map.get(chat.id);
    map.set(chat.id, {
      ...chat,
      unread: chat.unread ?? existing.unread ?? 0,
      lastTime: chat.lastTime ?? existing.lastTime ?? null,
      pinned: existing.pinned ?? chat.pinned ?? false,
      avatar: existing.avatar ?? chat.avatar ?? null,
    });
  });
  chats = Array.from(map.values());
  saveChats();
}

function ensurePinnedChat() {
  if (!currentUser || currentUser === SYSTEM_ACCOUNT) return;
  const existing = chats.find((c) => c.id === `dm:${SYSTEM_ACCOUNT}`);
  if (existing) {
    existing.pinned = true;
    existing.avatar = SYSTEM_AVATAR;
    existing.title = SYSTEM_ACCOUNT;
    existing.type = "dm";
    existing.ref = SYSTEM_ACCOUNT;
    return;
  }

  chats.push({
    id: `dm:${SYSTEM_ACCOUNT}`,
    type: "dm",
    ref: SYSTEM_ACCOUNT,
    title: SYSTEM_ACCOUNT,
    pinned: true,
    avatar: SYSTEM_AVATAR,
    unread: 0,
    lastTime: null,
  });
}

function setMobileChat(open) {
  if (window.innerWidth <= MOBILE_BREAKPOINT) {
    document.body.classList.toggle("mobile-chat-open", open);
  } else {
    document.body.classList.remove("mobile-chat-open");
  }
}

function updateScrollShadows(el) {
  if (!el) return;
  const top = el.scrollTop <= 2;
  const bottom = el.scrollHeight - el.clientHeight - el.scrollTop <= 2;
  el.classList.toggle("has-top-shadow", !top);
  el.classList.toggle("has-bottom-shadow", !bottom);
}

function attachScrollShadows(el) {
  if (!el) return;
  let ticking = false;
  const onScroll = () => {
    if (ticking) return;
    ticking = true;
    requestAnimationFrame(() => {
      updateScrollShadows(el);
      ticking = false;
    });
  };
  el.addEventListener("scroll", onScroll, { passive: true });
  updateScrollShadows(el);
}

function loadImageFromFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = reject;
      img.src = reader.result;
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

function canvasToBlob(canvas, type, quality) {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), type, quality);
  });
}

async function compressImage(file) {
  const img = await loadImageFromFile(file);
  let { width, height } = img;
  const maxDim = MAX_IMAGE_DIM;
  if (width > maxDim || height > maxDim) {
    const scale = Math.min(maxDim / width, maxDim / height);
    width = Math.round(width * scale);
    height = Math.round(height * scale);
  }

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  ctx.drawImage(img, 0, 0, width, height);

  let quality = 0.82;
  let blob = await canvasToBlob(canvas, "image/jpeg", quality);
  while (blob && blob.size > MAX_IMAGE_BYTES && quality > 0.5) {
    quality -= 0.08;
    blob = await canvasToBlob(canvas, "image/jpeg", quality);
  }

  if (!blob || blob.size > MAX_IMAGE_BYTES) {
    throw new Error("Image too large after compression.");
  }
  return blob;
}

async function uploadImage(blob) {
  const formData = new FormData();
  formData.append("file", blob, "image.jpg");
  const res = await fetch("/api/upload", { method: "POST", body: formData });
  const data = await res.json().catch(() => null);
  if (!data || !data.ok || !data.url) throw new Error(data?.error || "Upload failed.");
  return data.url;
}

function sortChats() {
  chats.sort((a, b) => {
    const aPinned = !!a.pinned;
    const bPinned = !!b.pinned;
    if (aPinned !== bPinned) return aPinned ? -1 : 1;
    const aUnread = (a.unread || 0) > 0;
    const bUnread = (b.unread || 0) > 0;
    if (aUnread !== bUnread) return aUnread ? -1 : 1;
    const aTime = a.lastTime ? new Date(a.lastTime).getTime() : 0;
    const bTime = b.lastTime ? new Date(b.lastTime).getTime() : 0;
    return bTime - aTime;
  });
  saveChats();
}

function ensureDmChat(username) {
  const clean = String(username || "").trim();
  if (!clean || clean === currentUser) return null;

  const chatId = `dm:${clean}`;
  const existing = chats.find((c) => c.id === chatId);
  if (existing) return existing;

  const chat = {
    id: chatId,
    type: "dm",
    ref: clean,
    title: clean,
    unread: 0,
    lastTime: null,
    pinned: clean === SYSTEM_ACCOUNT,
    avatar: clean === SYSTEM_ACCOUNT ? SYSTEM_AVATAR : null,
  };
  chats.push(chat);
  saveChats();
  return chat;
}

function renderChats() {
  const query = chatSearch.value.trim().toLowerCase();
  chatListEl.innerHTML = "";

  const filtered = chats.filter((c) => c.title.toLowerCase().includes(query));
  if (!filtered.length) {
    const empty = document.createElement("div");
    empty.className = "chat-empty";
    empty.textContent = query ? "No chats match your search." : "No chats yet. Add a friend to start.";
    chatListEl.appendChild(empty);
    return;
  }

  filtered.forEach((chat) => {
    const div = document.createElement("div");
    div.className = "chat-item" + (activeChat && activeChat.id === chat.id ? " active" : "");
    div.onclick = () => openChat(chat);

    const avatar = document.createElement("div");
    avatar.className = "chat-avatar";
    if (chat.avatar) {
      const img = document.createElement("img");
      img.src = chat.avatar;
      img.alt = `${chat.title} avatar`;
      img.className = "chat-avatar-img";
      avatar.appendChild(img);
    } else {
      avatar.textContent = initials(chat.title);
    }

    const textWrap = document.createElement("div");
    textWrap.className = "chat-item-text";

    const title = document.createElement("div");
    title.className = "chat-item-title";
    title.textContent = chat.title;

    const subtitle = document.createElement("div");
    subtitle.className = "chat-item-subtitle";
    subtitle.textContent = chat.type === "group" ? "Group" : "Direct message";

    textWrap.append(title, subtitle);
    div.append(avatar, textWrap);

    if (chat.unread && chat.unread > 0) {
      const meta = document.createElement("div");
      meta.className = "chat-item-meta";

      const badge = document.createElement("div");
      badge.className = "chat-unread";
      badge.textContent = chat.unread > 9 ? "9+" : String(chat.unread);

      meta.appendChild(badge);
      div.appendChild(meta);
    }

    chatListEl.appendChild(div);
  });

  updateScrollShadows(chatListEl);
}

function renderFriendRequests(requests) {
  friendRequestsEl.innerHTML = "";

  if (!requests.length) {
    const empty = document.createElement("div");
    empty.className = "friend-request-empty";
    empty.textContent = "No new requests.";
    friendRequestsEl.appendChild(empty);
    return;
  }

  requests.forEach((req) => {
    const item = document.createElement("div");
    item.className = "friend-request-item";

    const name = document.createElement("div");
    name.className = "friend-request-name";
    name.textContent = req.from;

    const btn = document.createElement("button");
    btn.className = "btn-primary";
    btn.textContent = "Accept";
    btn.onclick = () => acceptFriend(req.from);

    item.append(name, btn);
    friendRequestsEl.appendChild(item);
  });
}

function openChat(chat) {
  activeChat = chat;
  chatTitle.textContent = chat.title;
  chatSubtitle.textContent = chat.type === "group" ? "Group conversation" : "Direct conversation";
  if (chat.type === "group") {
    btnAddMembers.classList.add("visible");
    loadGroupMembers(chat.ref);
  } else {
    btnAddMembers.classList.remove("visible");
    groupMembersEl.textContent = "";
    groupMembersEl.classList.remove("visible");
  }
  if (chat.unread) {
    chat.unread = 0;
    sortChats();
  }
  renderChats();
  clearReply();
  loadHistory(chat);
  setMobileChat(true);
}

function getMessageMap(chatId) {
  if (!messageMaps.has(chatId)) messageMaps.set(chatId, new Map());
  return messageMaps.get(chatId);
}

function loadHistory(chat) {
  messagesEl.innerHTML = "";
  const map = getMessageMap(chat.id);
  map.clear();

  if (chat.type === "dm") {
    socket.emit("dm:history", { withUser: chat.ref }, (res) => {
      if (!res || !res.ok) return;
      res.messages.forEach((m) => addMessage(m, chat.id));
      updateScrollShadows(messagesEl);
    });
  }

  if (chat.type === "group") {
    socket.emit("group:history", { groupId: chat.ref }, (res) => {
      if (!res || !res.ok) return;
      res.messages.forEach((m) => addMessage(m, chat.id));
      updateScrollShadows(messagesEl);
    });
  }
}

function addMessage(msg, chatIdOverride) {
  const chatId = chatIdOverride || (activeChat ? activeChat.id : null);
  if (!chatId) return;
  const map = getMessageMap(chatId);
  const normalized = {
    ...msg,
    kind: msg.kind || (msg.mediaUrl ? "image" : "text"),
  };
  if (normalized && normalized.id) map.set(normalized.id, normalized);

  const mine = normalized.from === currentUser;

  const wrapper = document.createElement("div");
  wrapper.className = "message " + (mine ? "me" : "them");

  if (normalized.replyTo) {
    const replied = map.get(normalized.replyTo);
    const reply = document.createElement("div");
    reply.className = "message-reply";

    const replyTitle = document.createElement("div");
    replyTitle.className = "message-reply-title";
    replyTitle.textContent = replied ? replied.from || "Unknown" : "Reply";

    const replyText = document.createElement("div");
    replyText.className = "message-reply-text";
    const replyContent = replied
      ? (replied.kind === "image" ? "[Image]" : replied.text)
      : "Message not found";
    replyText.textContent = replyContent.length > 80 ? replyContent.slice(0, 77) + "..." : replyContent;

    reply.append(replyTitle, replyText);
    wrapper.appendChild(reply);
  }

  if (normalized.kind === "image" && normalized.mediaUrl) {
    const link = document.createElement("a");
    link.href = normalized.mediaUrl;
    link.target = "_blank";
    link.rel = "noopener";

    const img = document.createElement("img");
    img.src = normalized.mediaUrl;
    img.className = "message-image";
    img.alt = "Image";
    link.appendChild(img);
    wrapper.appendChild(link);

    if (normalized.text) {
      const cap = document.createElement("div");
      cap.className = "message-caption";
      cap.textContent = normalized.text;
      wrapper.appendChild(cap);
    }
  } else {
    const body = document.createElement("div");
    body.textContent = normalized.text;
    wrapper.appendChild(body);
  }

  const meta = document.createElement("div");
  meta.className = "message-meta";
  meta.textContent = mine ? toTime(normalized.time) : `${normalized.from || "Unknown"} · ${toTime(normalized.time)}`;

  wrapper.append(meta);
  wrapper.addEventListener("click", () => startReply(normalized));
  messagesEl.appendChild(wrapper);
  messagesEl.scrollTop = messagesEl.scrollHeight;
  updateScrollShadows(messagesEl);
}

form.addEventListener("submit", (e) => {
  e.preventDefault();

  const text = textInput.value.trim();
  if (!text || !activeChat) return;

  if (activeChat.type === "dm") {
    socket.emit("dm:send", { to: activeChat.ref, text, kind: "text", replyTo: replyTarget?.id || null }, (res) => {
      if (res && res.ok === false && res.error) alert(res.error);
    });
  }

  if (activeChat.type === "group") {
    socket.emit("group:send", { groupId: activeChat.ref, text, kind: "text", replyTo: replyTarget?.id || null }, (res) => {
      if (res && res.ok === false && res.error) alert(res.error);
    });
  }

  clearReply();
  textInput.value = "";
  textInput.focus();
});

socket.on("dm:receive", (msg) => {
  const peer = msg.from === currentUser ? msg.to : msg.from;
  const chat = ensureDmChat(peer);
  if (chat) {
    chat.lastTime = msg.time;
    if (!activeChat || activeChat.id !== chat.id) {
      chat.unread = (chat.unread || 0) + 1;
    } else {
      chat.unread = 0;
    }
    sortChats();
  }
  renderChats();

  if (!activeChat || activeChat.type !== "dm") return;
  if (activeChat.ref !== peer) return;
  addMessage(msg, activeChat.id);
});

socket.on("group:receive", (msg) => {
  const groupChat = chats.find((c) => c.type === "group" && c.ref === msg.groupId);
  if (groupChat) {
    groupChat.lastTime = msg.time;
    if (!activeChat || activeChat.id !== groupChat.id) {
      groupChat.unread = (groupChat.unread || 0) + 1;
    } else {
      groupChat.unread = 0;
    }
    sortChats();
  }
  renderChats();

  if (activeChat && activeChat.type === "group" && activeChat.ref === msg.groupId) {
    addMessage(msg, activeChat.id);
  }
});

socket.on("group:created", (payload) => {
  if (!payload || !payload.groupId || !payload.name) return;
  const chat = {
    id: `group:${payload.groupId}`,
    type: "group",
    ref: payload.groupId,
    title: payload.name,
    lastTime: null,
    unread: 0,
  };
  mergeChats([chat]);
  sortChats();
  renderChats();
});

socket.on("friend:request", (payload) => {
  loadFriendRequests();
});

socket.on("friend:accepted", (payload) => {
  if (payload && payload.by) {
    ensureDmChat(payload.by);
    renderChats();
  }
});

document.getElementById("btnAddFriend").onclick = () => {
  const username = prompt("Enter username to add:");
  if (!username) return;

  const clean = username.trim();
  if (!clean) return;

  socket.emit("friend:request", { to: clean }, (res) => {
    if (!res || !res.ok) return alert(res && res.error ? res.error : "Request failed.");
    if (res.status === "accepted") {
      ensureDmChat(clean);
      renderChats();
      return alert("Already friends. Chat added.");
    }
    alert("Friend request sent.");
  });
};

document.getElementById("btnNewGroup").onclick = () => {
  openGroupModal("create");
};

document.getElementById("btnLogout").onclick = () => {
  fetch("/api/logout", { method: "POST" }).then(() => {
    location.href = "/login.html";
  });
};

chatSearch.addEventListener("input", renderChats);

mobileBack.addEventListener("click", () => {
  setMobileChat(false);
});

window.addEventListener("resize", () => {
  if (window.innerWidth > MOBILE_BREAKPOINT) {
    document.body.classList.remove("mobile-chat-open");
  }
});

btnAddMembers.addEventListener("click", () => {
  if (!activeChat || activeChat.type !== "group") return;
  openGroupModal("add");
});

btnImage.addEventListener("click", () => {
  if (!activeChat) return alert("Select a chat first.");
  imageInput.click();
});

imageInput.addEventListener("change", async () => {
  const file = imageInput.files && imageInput.files[0];
  imageInput.value = "";
  if (!file) return;
  if (!file.type.startsWith("image/")) return alert("Please select an image.");

  try {
    const blob = await compressImage(file);
    const url = await uploadImage(blob);
    const caption = textInput.value.trim();
    await sendImageMessage(url, caption);
    textInput.value = "";
  } catch (err) {
    alert(err && err.message ? err.message : "Image upload failed.");
  }
});

groupModalCancel.addEventListener("click", () => {
  closeGroupModal();
});

groupModalSubmit.addEventListener("click", async () => {
  const selected = Array.from(groupModalList.querySelectorAll("input[type=checkbox]"))
    .filter((el) => el.checked)
    .map((el) => el.value);

  if (groupModalMode === "create") {
    const name = groupModalName.value.trim();
    if (!name) return alert("Enter a group name.");

    socket.emit("group:create", { name, members: selected }, (res) => {
      if (!res || !res.ok) return alert(res && res.error ? res.error : "Could not create group.");

      const chat = { id: `group:${res.groupId}`, type: "group", ref: res.groupId, title: name.trim() };
      mergeChats([chat]);
      renderChats();
      openChat(chat);
      closeGroupModal();
    });
    return;
  }

  if (!activeChat || activeChat.type !== "group") return;
  if (!selected.length) return closeGroupModal();

  const res = await emitAck("group:addMember", { groupId: activeChat.ref, members: selected });
  if (!res || !res.ok) return alert(res && res.error ? res.error : "Could not add members.");
  closeGroupModal();
  loadGroupMembers(activeChat.ref);
});

async function emitAck(eventName, payload) {
  return new Promise((resolve) => {
    if (typeof payload === "undefined") {
      socket.emit(eventName, (res) => resolve(res));
      return;
    }
    socket.emit(eventName, payload, (res) => resolve(res));
  });
}

function waitForSocket() {
  if (socket.connected) return Promise.resolve();
  return new Promise((resolve) => {
    socket.once("connect", resolve);
  });
}

async function loadFriendRequests() {
  const res = await emitAck("friend:requests");
  const requests = res && res.ok && Array.isArray(res.requests) ? res.requests : [];
  renderFriendRequests(requests);
}

async function loadGroupMembers(groupId) {
  const res = await emitAck("group:members", { groupId });
  if (!res || !res.ok || !Array.isArray(res.members)) {
    activeGroupMembers = [];
    groupMembersEl.textContent = "";
    groupMembersEl.classList.remove("visible");
    return;
  }

  const names = res.members.map((m) => m.username);
  activeGroupMembers = names;
  if (!names.length) {
    groupMembersEl.textContent = "";
    groupMembersEl.classList.remove("visible");
    return;
  }

  const preview = names.slice(0, 6);
  let text = `Members: ${preview.join(", ")}`;
  if (names.length > preview.length) text += ` +${names.length - preview.length} more`;
  groupMembersEl.textContent = text;
  groupMembersEl.classList.add("visible");
}

function closeGroupModal() {
  groupModal.classList.add("hidden");
  groupModalName.value = "";
  groupModalList.innerHTML = "";
}

function openGroupModal(mode) {
  groupModalMode = mode;
  const isCreate = mode === "create";

  groupModalTitle.textContent = isCreate ? "Create group" : "Add members";
  groupModalSubmit.textContent = isCreate ? "Create" : "Add";
  groupModalName.classList.toggle("hidden", !isCreate);
  groupModalName.style.display = isCreate ? "block" : "none";

  groupModalList.innerHTML = "";
  const existing = new Set(activeGroupMembers);
  const list = isCreate ? friends : friends.filter((f) => !existing.has(f));

  if (!list.length) {
    const empty = document.createElement("div");
    empty.className = "modal-empty";
    empty.textContent = "No friends available.";
    groupModalList.appendChild(empty);
  } else {
    list.forEach((name) => {
      const item = document.createElement("label");
      item.className = "modal-item";

      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.value = name;

      const text = document.createElement("span");
      text.textContent = name;

      item.append(checkbox, text);
      groupModalList.appendChild(item);
    });
  }

  groupModal.classList.remove("hidden");
}

function startReply(msg) {
  if (!msg || !msg.id) return;
  replyTarget = msg;
  replyTitle.textContent = `Replying to ${msg.from || "Unknown"}`;
  const text = msg.kind === "image" ? "[Image]" : (msg.text || "");
  replyPreview.textContent = text.length > 120 ? text.slice(0, 117) + "..." : text;
  replyBar.classList.remove("hidden");
}

function clearReply() {
  replyTarget = null;
  replyBar.classList.add("hidden");
  replyPreview.textContent = "";
}

replyCancel.addEventListener("click", clearReply);

async function sendImageMessage(url, caption) {
  if (!activeChat) return;
  const payload = {
    kind: "image",
    mediaUrl: url,
    text: caption || "",
    replyTo: replyTarget?.id || null,
  };

  if (activeChat.type === "dm") {
    socket.emit("dm:send", { to: activeChat.ref, ...payload }, (res) => {
      if (res && res.ok === false && res.error) alert(res.error);
    });
  }

  if (activeChat.type === "group") {
    socket.emit("group:send", { groupId: activeChat.ref, ...payload }, (res) => {
      if (res && res.ok === false && res.error) alert(res.error);
    });
  }

  clearReply();
}

async function acceptFriend(username) {
  const res = await emitAck("friend:accept", { from: username });
  if (!res || !res.ok) return alert(res && res.error ? res.error : "Could not accept.");
  ensureDmChat(username);
  renderChats();
  loadFriendRequests();
}

async function bootstrap() {
  try {
    const meRes = await fetch("/api/me");
    const me = await meRes.json();

    if (!me || !me.ok || !me.username) {
      location.href = "/login.html";
      return;
    }

    currentUser = me.username;
    chatSubtitle.textContent = `Logged in as ${currentUser}`;

    chats = loadSavedChats();
    ensurePinnedChat();

    await waitForSocket();

    const [friendRes, groupRes, dmRes] = await Promise.all([
      emitAck("friend:list"),
      emitAck("group:list"),
      emitAck("dm:list"),
    ]);

    const dmTimes = new Map();
    if (dmRes && dmRes.ok && Array.isArray(dmRes.users)) {
      dmRes.users.forEach((u) => dmTimes.set(u.username, u.lastTime));
    }

    const dmChats = friendRes && friendRes.ok && Array.isArray(friendRes.friends)
      ? friendRes.friends.map((u) => ({
          id: `dm:${u}`,
          type: "dm",
          ref: u,
          title: u,
          lastTime: dmTimes.get(u) || null,
          unread: 0,
          pinned: u === SYSTEM_ACCOUNT,
          avatar: u === SYSTEM_ACCOUNT ? SYSTEM_AVATAR : null,
        }))
      : [];

    friends = friendRes && friendRes.ok && Array.isArray(friendRes.friends) ? friendRes.friends : [];

    const groupChats = groupRes && groupRes.ok && Array.isArray(groupRes.groups)
      ? groupRes.groups.map((g) => ({
          id: `group:${g.id}`,
          type: "group",
          ref: g.id,
          title: g.name,
          lastTime: null,
          unread: 0,
        }))
      : [];

    mergeChats([...dmChats, ...groupChats]);
    ensurePinnedChat();
    sortChats();
    renderChats();
    setMobileChat(false);
    loadFriendRequests();
    attachScrollShadows(messagesEl);
    attachScrollShadows(chatListEl);
  } catch {
    location.href = "/login.html";
  }
}

bootstrap();
