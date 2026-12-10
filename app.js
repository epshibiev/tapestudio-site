"use strict";

const API_BASE = "https://d5d7lbt2ivjq9m0mo5g7.g4vq2kuy.apigw.yandexcloud.net";
const LEADS_INTAKE_ENABLED = false; // Enable only after operator details, privacy notice and consent are approved.

const form = document.querySelector("#leadForm");
const hint = document.querySelector("#formHint");
const menuButton = document.querySelector(".menu-toggle");
const nav = document.querySelector(".main-nav");

document.querySelector("#year").textContent = new Date().getFullYear();

menuButton?.addEventListener("click", () => {
  const open = nav.classList.toggle("open");
  menuButton.setAttribute("aria-expanded", String(open));
});

nav?.querySelectorAll("a").forEach(a => a.addEventListener("click", () => {
  nav.classList.remove("open");
  menuButton?.setAttribute("aria-expanded", "false");
}));

form?.addEventListener("submit", async event => {
  event.preventDefault();
  if (!form.reportValidity()) return;

  if (!LEADS_INTAKE_ENABLED) {
    hint.textContent = "Приём заявок временно отключён. Мы завершаем настройку защищённого хранения и документов по персональным данным. Ваши данные не отправлены.";
    hint.setAttribute("role", "status");
    return;
  }

  const submitButton = form.querySelector('button[type="submit"]');
  const data = Object.fromEntries(new FormData(form).entries());
  data.consent = Boolean(form.elements.consent?.checked);

  if (!data.consent) {
    hint.textContent = "Чтобы отправить заявку, подтвердите согласие на обработку персональных данных.";
    hint.setAttribute("role", "status");
    return;
  }

  if (submitButton) submitButton.disabled = true;
  hint.textContent = "Отправляем заявку…";
  hint.setAttribute("role", "status");

  try {
    const response = await fetch(API_BASE + "/leads", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data),
      cache: "no-store",
      credentials: "omit"
    });
    const result = await response.json().catch(() => ({}));

    if (!response.ok || result.ok !== true) {
      throw new Error(result.error || "Не удалось отправить заявку. Попробуйте позже.");
    }

    form.reset();
    hint.textContent = "Заявка отправлена. Мы свяжемся с вами выбранным способом.";
  } catch (error) {
    hint.textContent = error.message || "Не удалось отправить заявку. Попробуйте позже.";
  } finally {
    if (submitButton) submitButton.disabled = false;
  }
});
