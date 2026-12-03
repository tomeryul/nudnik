// Where the API lives. An empty apiBase (or ?demo in the URL) runs the offline demo.
(function () {
  var local = ["localhost", "127.0.0.1"].indexOf(location.hostname) !== -1;
  var demo = /[?&]demo\b/.test(location.search);
  window.NUDNIK_CONFIG = {
    apiBase: demo ? "" : local
      ? "/functions/v1/nudnik"
      : "https://wvirgnuncvumryhuzhtd.supabase.co/functions/v1/nudnik",
  };
})();
