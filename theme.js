/* Shared light/dark theme for all pages.
   Saves the user's choice in localStorage under 'rk_theme'.
   If the user has not chosen yet, the system preference is used (CSS handles it). */
(function () {
    var KEY = 'rk_theme';
    var root = document.documentElement;

    function readStored() {
        try {
            var v = localStorage.getItem(KEY);
            return (v === 'light' || v === 'dark') ? v : null;
        } catch (e) { return null; }
    }
    function apply(v) {
        if (v) root.setAttribute('data-theme', v);
        else root.removeAttribute('data-theme');
    }
    function effective() {
        var a = root.getAttribute('data-theme');
        if (a) return a;
        return (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) ? 'dark' : 'light';
    }

    // Apply before first paint (this script is loaded synchronously in <head>)
    apply(readStored());

    function bind() {
        var btn = document.getElementById('theme-toggle');
        if (!btn || btn.dataset.themeBound) return;
        btn.dataset.themeBound = '1';
        btn.addEventListener('click', function () {
            var next = effective() === 'dark' ? 'light' : 'dark';
            apply(next);
            try { localStorage.setItem(KEY, next); } catch (e) { /* storage blocked: still works for this page */ }
        });
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind);
    else bind();

    // Keep other open tabs in sync
    window.addEventListener('storage', function (e) {
        if (e.key === KEY) apply(readStored());
    });
})();
