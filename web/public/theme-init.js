(function () {
  try {
    var pref = localStorage.getItem("pipiclaw.theme") || "system";
    var dark = pref === "dark" || (pref === "system" && window.matchMedia("(prefers-color-scheme: dark)").matches);
    document.documentElement.classList.toggle("dark", dark);
    var meta = document.getElementById("pipiclaw-theme-color");
    if (meta) meta.setAttribute("content", dark ? "#1e2022" : "#ffffff");
  } catch (e) {}
})();
