"use strict";

const API_BASE = "https://d5d7lbt2ivjq9m0mo5g7.g4vq2kuy.apigw.yandexcloud.net";
const STATUS_LABELS = {
  new: "Новая",
  in_progress: "В работе",
  waiting: "Ожидает ответа",
  done: "Завершена",
  archived: "Архив"
};

let sessionToken = "";
let allLeads = [];

const loginView = document.querySelector("#loginView");
const dashboardView = document.querySelector("#dashboardView");
const loginForm = document.querySelector("#loginForm");
const loginMessage = document.querySelector("#loginMessage");
const dashboardMessage = document.querySelector("#dashboardMessage");
const logoutButton = document.querySelector("#logoutButton");
const loginButton = document.querySelector("#loginButton");
const leadList = document.querySelector("#leadList");
const searchInput = document.querySelector("#searchInput");
const statusFilter = document.querySelector("#statusFilter");

function setMessage(element, message, isError = false) {
  element.textContent = message || "";
  element.classList.toggle("is-error", Boolean(isError));
}

async function api(path, options = {}) {
  const headers = { "Content-Type": "application/json", ...(options.headers || {}) };
  if (sessionToken) headers.Authorization = `Bearer ${sessionToken}`;

  const response = await fetch(API_BASE + path, {
    method: options.method || "GET",
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    cache: "no-store",
    credentials: "omit"
  });

  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(payload.error || `Ошибка сервера: ${response.status}`);
    error.status = response.status;
    throw error;
  }
  return payload;
}

function showLogin(message = "") {
  sessionToken = "";
  allLeads = [];
  dashboardView.hidden = true;
  loginView.hidden = false;
  dashboardView.setAttribute("aria-hidden", "true");
  loginView.setAttribute("aria-hidden", "false");
  logoutButton.hidden = true;
  if (message) setMessage(loginMessage, message, true);
}

function showDashboard() {
  loginView.hidden = true;
  dashboardView.hidden = false;
  logoutButton.hidden = false;
  loginView.setAttribute("aria-hidden", "true");
  dashboardView.setAttribute("aria-hidden", "false");
  setMessage(loginMessage, "");
  dashboardView.scrollIntoView({ behavior: "instant", block: "start" });
}

function formatDate(value) {
  if (!value) return "Дата не указана";
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return String(value);
  return new Intl.DateTimeFormat("ru-RU", {
    day: "2-digit",
    month: "long",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit"
  }).format(date);
}

function createText(tag, className, value) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  element.textContent = value == null ? "" : String(value);
  return element;
}

function createLeadCard(lead) {
  const card = document.createElement("article");
  card.className = "admin-lead-card";

  const summary = document.createElement("div");
  summary.className = "admin-lead-summary";

  const main = document.createElement("div");
  main.className = "admin-lead-main";
  const top = document.createElement("div");
  top.className = "admin-lead-topline";
  top.append(
    createText("span", "admin-lead-date", formatDate(lead.createdAt)),
    createText("span", "admin-lead-id", `#${String(lead.id || "").slice(0, 8)}`)
  );
  main.append(top);
  main.append(createText("h2", "admin-lead-name", lead.name || "Без имени"));
  if (lead.businessName) main.append(createText("p", "admin-lead-business", lead.businessName));
  const serviceLine = [lead.service, lead.businessType].filter(Boolean).join(" · ");
  if (serviceLine) main.append(createText("p", "admin-lead-service", serviceLine));
  main.append(createText("p", "admin-lead-message", lead.message || "Без комментария"));

  const side = document.createElement("div");
  side.className = "admin-lead-side";
  const chip = createText("span", `status-chip status-${lead.status || "new"}`, STATUS_LABELS[lead.status] || "Новая");
  side.append(chip);
  const contact = document.createElement("div");
  contact.className = "admin-contact";
  contact.append(
    createText("span", "admin-contact-channel", lead.channel || "Контакт"),
    createText("strong", "admin-contact-value", lead.contact || "—")
  );
  side.append(contact);
  const toggle = createText("button", "admin-details-toggle", "Открыть заявку ↗");
  toggle.type = "button";
  toggle.setAttribute("aria-expanded", "false");
  side.append(toggle);

  summary.append(main, side);
  card.append(summary);

  const details = document.createElement("div");
  details.className = "admin-lead-details";
  details.hidden = true;

  const detailGrid = document.createElement("div");
  detailGrid.className = "admin-detail-grid";
  const fields = [
    ["Тип заведения", lead.businessType],
    ["Канал связи", lead.channel],
    ["Контакт", lead.contact],
    ["Согласие", lead.consentVersion],
    ["Время согласия", formatDate(lead.consentAt)],
    ["Последнее изменение", formatDate(lead.updatedAt)]
  ];
  for (const [label, value] of fields) {
    const item = document.createElement("div");
    item.append(createText("span", "admin-detail-label", label));
    item.append(createText("strong", "admin-detail-value", value || "—"));
    detailGrid.append(item);
  }

  const actions = document.createElement("div");
  actions.className = "admin-edit-grid";
  const statusLabel = document.createElement("label");
  statusLabel.append(createText("span", "admin-detail-label", "Статус заявки"));
  const statusSelect = document.createElement("select");
  statusSelect.className = "admin-status-select";
  for (const [value, label] of Object.entries(STATUS_LABELS)) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = label;
    statusSelect.append(option);
  }
  statusSelect.value = lead.status || "new";
  statusLabel.append(statusSelect);

  const notesLabel = document.createElement("label");
  notesLabel.append(createText("span", "admin-detail-label", "Внутренняя заметка"));
  const notes = document.createElement("textarea");
  notes.maxLength = 2000;
  notes.rows = 3;
  notes.placeholder = "Заметка видна только администратору…";
  notes.value = lead.adminNotes || "";
  notesLabel.append(notes);

  const save = createText("button", "admin-save-button", "Сохранить изменения ↗");
  save.type = "button";
  const saveMessage = createText("span", "admin-save-message", "");
  actions.append(statusLabel, notesLabel, save, saveMessage);
  details.append(detailGrid, actions);
  card.append(details);

  toggle.addEventListener("click", () => {
    const open = details.hidden;
    details.hidden = !open;
    toggle.textContent = open ? "Свернуть заявку ↑" : "Открыть заявку ↗";
    toggle.setAttribute("aria-expanded", String(open));
  });

  save.addEventListener("click", async () => {
    save.disabled = true;
    saveMessage.textContent = "Сохраняем…";
    saveMessage.classList.remove("is-error");
    try {
      await api(`/admin/leads/${encodeURIComponent(lead.id)}`, {
        method: "PATCH",
        body: { status: statusSelect.value, admin_notes: notes.value }
      });
      lead.status = statusSelect.value;
      lead.adminNotes = notes.value;
      chip.textContent = STATUS_LABELS[lead.status];
      chip.className = `status-chip status-${lead.status}`;
      saveMessage.textContent = "Сохранено";
      renderStats();
    } catch (error) {
      if (error.status === 401) {
        showLogin("Сессия истекла. Войдите снова.");
        return;
      }
      saveMessage.textContent = error.message;
      saveMessage.classList.add("is-error");
    } finally {
      save.disabled = false;
    }
  });

  return card;
}

function renderStats() {
  document.querySelector("#statAll").textContent = String(allLeads.length);
  document.querySelector("#statNew").textContent = String(allLeads.filter(x => x.status === "new").length);
  document.querySelector("#statProgress").textContent = String(allLeads.filter(x => x.status === "in_progress").length);
  document.querySelector("#statWaiting").textContent = String(allLeads.filter(x => x.status === "waiting").length);
  document.querySelector("#statDone").textContent = String(allLeads.filter(x => x.status === "done").length);
}

function renderLeads() {
  const search = searchInput.value.trim().toLocaleLowerCase("ru-RU");
  const status = statusFilter.value;
  const filtered = allLeads.filter(lead => {
    if (status && lead.status !== status) return false;
    const haystack = [
      lead.name, lead.businessName, lead.contact, lead.service, lead.message
    ].join(" ").toLocaleLowerCase("ru-RU");
    return !search || haystack.includes(search);
  });

  leadList.replaceChildren();
  if (!filtered.length) {
    leadList.append(createText("div", "admin-empty", allLeads.length ? "По заданным условиям ничего не найдено." : "Пока нет обращений. Новые заявки появятся здесь."));
    return;
  }
  for (const lead of filtered) leadList.append(createLeadCard(lead));
}

async function loadLeads() {
  setMessage(dashboardMessage, "Обновляем список заявок…");
  try {
    const result = await api("/admin/leads");
    allLeads = Array.isArray(result.leads) ? result.leads : [];
    renderStats();
    renderLeads();
    setMessage(dashboardMessage, `Обновлено: ${new Intl.DateTimeFormat("ru-RU", { hour: "2-digit", minute: "2-digit" }).format(new Date())}. Показано не более 100 последних заявок.`);
  } catch (error) {
    if (error.status === 401) {
      showLogin("Сессия завершилась. Войдите снова.");
      return;
    }
    setMessage(dashboardMessage, error.message, true);
  }
}

loginForm.addEventListener("submit", async event => {
  event.preventDefault();
  const passwordInput = document.querySelector("#adminPassword");
  loginButton.disabled = true;
  setMessage(loginMessage, "Проверяем доступ…");
  try {
    const result = await api("/admin/login", {
      method: "POST",
      body: { password: passwordInput.value }
    });
    if (!result || typeof result.token !== "string" || !result.token) {
      throw new Error("Сервер не вернул токен авторизации.");
    }
    sessionToken = result.token;
    passwordInput.value = "";
    showDashboard();
    setMessage(dashboardMessage, "Вход выполнен. Загружаем заявки…");
    await loadLeads();
  } catch (error) {
    const message = error.status === 503
      ? "Админ-доступ ещё не настроен. Секретный пароль нужно добавить в настройки проекта."
      : error.message;
    setMessage(loginMessage, message, true);
  } finally {
    loginButton.disabled = false;
  }
});

logoutButton.addEventListener("click", async () => {
  try {
    if (sessionToken) await api("/admin/logout", { method: "POST", body: {} });
  } catch {
    // Clear the in-memory token even if the API is temporarily unavailable.
  }
  showLogin("Вы вышли из административной панели.");
});

document.querySelector("#refreshButton").addEventListener("click", loadLeads);
searchInput.addEventListener("input", renderLeads);
statusFilter.addEventListener("change", renderLeads);

// No token is persisted. Reloading the page always requires a fresh login.
