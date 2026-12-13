// Applies the saved theme before first paint. Kept as a same-origin external
// script so the production CSP can keep `script-src 'self'` without inline code.
(() => {
  const saved = localStorage.getItem("orbit-theme");
  const dark =
    saved === "dark" ||
    (saved !== "light" &&
      window.matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.classList.toggle("dark", dark);
  document.documentElement.classList.toggle("light", !dark);
})();
