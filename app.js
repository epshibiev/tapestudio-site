"use strict";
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
form?.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!form.reportValidity()) return;
  const data = Object.fromEntries(new FormData(form).entries());
  if (!data.consent) return;
  // Until a secured API is configured, do not store or transmit submitted personal data.
  hint.textContent = "Заявка пока не отправлена: сервер приёма заявок ещё не подключён. Пожалуйста, не отправляйте через эту форму персональные данные до запуска.";
  hint.setAttribute("role", "status");
});
