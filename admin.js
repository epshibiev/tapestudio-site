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
let nextCursor = "";
let latestStats = null;
let activeLoadId = 0;
let loadingMore = false;
let searchTimer = null;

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
const channelFilter = document.querySelector("#channelFilter");
const loadMoreButton = document.querySelector("#loadMoreButton");
const exportButton = document.querySelector("#exportButton");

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
  const contactHref = getContactHref(lead);
  if (contactHref) {
    const contactLink = document.createElement("a");
    contactLink.className = "admin-contact-link";
    contactLink.href = contactHref;
    if (/^https?:/.test(contactHref)) {
      contactLink.target = "_blank";
      contactLink.rel = "noopener noreferrer";
    }
    contactLink.textContent = "Связаться";
    contact.append(contactLink);
  }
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
  const remove = createText("button", "admin-delete-button", "Удалить заявку навсегда");
  remove.type = "button";
  const saveMessage = createText("span", "admin-save-message", "");
  actions.append(statusLabel, notesLabel, save, remove, saveMessage);
  details.append(detailGrid, actions);
  card.append(details);

  toggle.addEventListener("click", () => {
    const open = details.hidden;
    details.hidden = !open;
    toggle.textContent = open ? "Свернуть заявку ↑" : "Открыть заявку ↗";
    toggle.setAttribute("aria-expanded", String(open));
  });

  remove.addEventListener("click", async () => {
    const confirmed = window.confirm(
      "Удалить заявку " + (lead.name || "без имени") + " навсегда?\n\nЭта операция удалит обращение из базы и не может быть отменена."
    );
    if (!confirmed) return;

    remove.disabled = true;
    save.disabled = true;
    saveMessage.textContent = "Удаляем…";
    saveMessage.classList.remove("is-error");
    try {
      await api("/admin/leads/" + encodeURIComponent(lead.id), { method: "DELETE" });
      allLeads = allLeads.filter(item => item.id !== lead.id);
      setMessage(dashboardMessage, "Заявка удалена. Обновляем общие счётчики…");
      await loadLeads();
    } catch (error) {
      if (error.status === 401) {
        showLogin("Сессия истекла. Войдите снова.");
        return;
      }
      saveMessage.textContent = error.message || "Не удалось удалить заявку.";
      saveMessage.classList.add("is-error");
    } finally {
      remove.disabled = false;
      save.disabled = false;
    }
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
      const previousStatus = lead.status || "new";
      const nextStatus = statusSelect.value;
      lead.status = nextStatus;
      lead.adminNotes = notes.value;
      if (latestStats && previousStatus !== nextStatus) {
        latestStats[previousStatus] = Math.max(0, Number(latestStats[previousStatus] || 0) - 1);
        latestStats[nextStatus] = Number(latestStats[nextStatus] || 0) + 1;
      }
      chip.textContent = STATUS_LABELS[lead.status];
      chip.className = `status-chip status-${lead.status}`;
      saveMessage.textContent = "Сохранено";
      renderStats(latestStats);
      renderLeads();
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

function renderStats(stats = latestStats) {
  const counts = stats || {
    total: allLeads.length,
    new: allLeads.filter(x => x.status === "new").length,
    in_progress: allLeads.filter(x => x.status === "in_progress").length,
    waiting: allLeads.filter(x => x.status === "waiting").length,
    done: allLeads.filter(x => x.status === "done").length
  };
  document.querySelector("#statAll").textContent = String(counts.total ?? allLeads.length);
  document.querySelector("#statNew").textContent = String(counts.new ?? 0);
  document.querySelector("#statProgress").textContent = String(counts.in_progress ?? 0);
  document.querySelector("#statWaiting").textContent = String(counts.waiting ?? 0);
  document.querySelector("#statDone").textContent = String(counts.done ?? 0);
}

function renderLeads() {
  const search = searchInput.value.trim().toLocaleLowerCase("ru-RU");
  const status = statusFilter.value;
  const filtered = allLeads.filter(lead => {
    if (status && lead.status !== status) return false;
    const channel = channelFilter.value;
    if (channel && lead.channel !== channel) return false;
    const haystack = [
      lead.name, lead.businessName, lead.contact, lead.service, lead.message, lead.channel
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

async function loadLeads({ append = false } = {}) {
  if (append && (!nextCursor || loadingMore)) return;

  if (!append) {
    activeLoadId += 1;
    nextCursor = "";
  }
  const loadId = activeLoadId;
  const cursor = append ? nextCursor : "";
  const params = new URLSearchParams();
  if (statusFilter.value) params.set("status", statusFilter.value);
  if (channelFilter.value) params.set("channel", channelFilter.value);
  if (searchInput.value.trim()) params.set("q", searchInput.value.trim().slice(0, 120));
  if (cursor) params.set("cursor", cursor);

  if (append) {
    loadingMore = true;
    loadMoreButton.disabled = true;
    loadMoreButton.textContent = "Загружаем…";
  } else {
    setMessage(dashboardMessage, "Загружаем заявки…");
    loadMoreButton.hidden = true;
    loadMoreButton.disabled = true;
  }

  try {
    const suffix = params.toString();
    const result = await api("/admin/leads" + (suffix ? "?" + suffix : ""));
    if (loadId !== activeLoadId) return;

    const incoming = Array.isArray(result.leads) ? result.leads : [];
    if (append) {
      const knownIds = new Set(allLeads.map(lead => lead.id));
      allLeads = allLeads.concat(incoming.filter(lead => !knownIds.has(lead.id)));
    } else {
      allLeads = incoming;
    }

    latestStats = result.stats && typeof result.stats === "object" ? result.stats : null;
    nextCursor = typeof result.next_cursor === "string" ? result.next_cursor : "";
    renderStats(latestStats);
    renderLeads();

    loadMoreButton.hidden = !nextCursor;
    loadMoreButton.disabled = false;
    loadMoreButton.textContent = "Загрузить ещё заявки ↓";
    const shown = allLeads.length;
    const total = latestStats?.total;
    setMessage(
      dashboardMessage,
      total == null
        ? `Показано ${shown} заявок. Список обновлён.`
        : `Показано ${shown} из ${total} заявок. Список обновлён.`
    );
  } catch (error) {
    if (error.status === 401) {
      showLogin("Сессия истекла. Войдите снова.");
      return;
    }
    setMessage(dashboardMessage, error.message, true);
    loadMoreButton.hidden = !nextCursor;
    loadMoreButton.textContent = "Повторить загрузку ↓";
  } finally {
    if (append) {
      loadingMore = false;
      loadMoreButton.disabled = false;
      if (nextCursor) loadMoreButton.textContent = "Загрузить ещё заявки ↓";
    } else {
      loadMoreButton.disabled = false;
    }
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

document.querySelector("#refreshButton").addEventListener("click", () => loadLeads());
loadMoreButton.addEventListener("click", () => loadLeads({ append: true }));
exportButton.addEventListener("click", exportAllLeads);

searchInput.addEventListener("input", () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => loadLeads(), 250);
});
statusFilter.addEventListener("change", () => loadLeads());
channelFilter.addEventListener("change", () => loadLeads());

function csvCell(value) {
  let text = value == null ? "" : String(value);
  // Prevent spreadsheet formula injection from untrusted customer-entered fields.
  if (/^[\u0000-\u0020]*[=+@-]/.test(text)) text = "'" + text;
  return '"' + text.replace(/"/g, '""').replace(/\r\n?/g, "\n") + '"';
}

function createLeadsCsv(leads) {
  const columns = [
    ["ID", "id"],
    ["Дата создания", "createdAt"],
    ["Имя", "name"],
    ["Заведение", "businessName"],
    ["Тип заведения", "businessType"],
    ["Услуга", "service"],
    ["Канал связи", "channel"],
    ["Контакт", "contact"],
    ["Комментарий", "message"],
    ["Статус", "status"],
    ["Внутренняя заметка", "adminNotes"],
    ["Версия согласия", "consentVersion"],
    ["Время согласия", "consentAt"],
    ["Обновлено", "updatedAt"]
  ];
  const rows = [
    columns.map(column => csvCell(column[0])).join(";"),
    ...leads.map(lead => columns.map(([, key]) => {
      if (key === "status") return csvCell(STATUS_LABELS[lead.status] || lead.status || "");
      return csvCell(lead[key]);
    }).join(";"))
  ];
  return "\uFEFF" + rows.join("\r\n");
}

async function exportAllLeads() {
  exportButton.disabled = true;
  const originalLabel = exportButton.textContent;
  exportButton.textContent = "Готовим файл…";
  setMessage(dashboardMessage, "Собираем все заявки по текущим фильтрам…");

  const params = new URLSearchParams();
  if (statusFilter.value) params.set("status", statusFilter.value);
  if (channelFilter.value) params.set("channel", channelFilter.value);
  if (searchInput.value.trim()) params.set("q", searchInput.value.trim().slice(0, 120));

  const exported = [];
  let cursor = "";
  let pages = 0;
  const maxPages = 500;

  try {
    do {
      if (cursor) params.set("cursor", cursor);
      const query = params.toString();
      const result = await api("/admin/leads" + (query ? "?" + query : ""));
      const page = Array.isArray(result.leads) ? result.leads : [];
      exported.push(...page);
      cursor = typeof result.next_cursor === "string" ? result.next_cursor : "";
      pages += 1;

      setMessage(
        dashboardMessage,
        "Подготовлено " + exported.length + " заявок" + (cursor ? " — загружаем следующую страницу…" : " — формируем CSV…")
      );

      if (pages >= maxPages && cursor) {
        throw new Error("Экспорт превысил лимит 50 000 строк. Уточните фильтр и повторите выгрузку.");
      }
    } while (cursor);

    if (!exported.length) {
      setMessage(dashboardMessage, "По текущим фильтрам нет заявок для экспорта.");
      return;
    }

    const blob = new Blob([createLeadsCsv(exported)], {
      type: "text/csv;charset=utf-8"
    });
    const objectUrl = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    const datePart = new Date().toISOString().slice(0, 10);
    anchor.href = objectUrl;
    anchor.download = "tapestudio-leads-" + datePart + ".csv";
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);

    setMessage(dashboardMessage, "Экспорт готов: " + exported.length + " заявок. Файл сохранён на устройстве.");
  } catch (error) {
    if (error.status === 401) {
      showLogin("Сессия истекла. Войдите снова.");
      return;
    }
    setMessage(dashboardMessage, error.message || "Не удалось сформировать CSV.", true);
  } finally {
    exportButton.disabled = false;
    exportButton.textContent = originalLabel;
  }
}

function getContactHref(lead) {
  const contactValue = String(lead.contact || "").trim();
  if (!contactValue) return "";
  if (lead.channel === "Телефон") {
    const digits = contactValue.replace(/[^+0-9]/g, "");
    return digits.length >= 7 ? "tel:" + digits : "";
  }
  if (lead.channel === "Email") {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contactValue) ? "mailto:" + contactValue : "";
  }
  if (lead.channel === "WhatsApp") {
    const digits = contactValue.replace(/\D/g, "");
    return digits.length >= 8 ? "https://wa.me/" + digits : "";
  }
  if (lead.channel === "Telegram") {
    const handle = contactValue.replace(/^@/, "");
    return /^[a-zA-Z0-9_]{5,32}$/.test(handle) ? "https://t.me/" + handle : "";
  }
  return "";
}

// No token is persisted. Reloading the page always requires a fresh login.
