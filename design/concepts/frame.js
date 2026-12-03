// Adds the icon sprite, status bar and home indicator to every .phone, then marks the page ready.
(async () => {
  const [sb, icons] = await Promise.all(["statusbar.html", "icons.svg"].map(async (u) => (await fetch(u)).text()));
  document.body.insertAdjacentHTML("afterbegin", icons);
  for (const p of document.querySelectorAll(".phone")) {
    p.insertAdjacentHTML("afterbegin", sb);
    p.insertAdjacentHTML("beforeend", '<div class="home-ind"></div>');
  }
  await document.fonts.ready;
  await new Promise((r) => setTimeout(r, 400));
  document.body.dataset.ready = "1";
})();
