// Applies the theme chosen in this browser (Light or Dark) before the page is first drawn, so a dark
// page never flashes white. Automatic, the default, needs nothing: index.css follows the device.
// Loaded as a file, not inline, because the Content-Security-Policy only runs scripts from this site.
// Choosing a theme, and following changes made in other tabs, is src/theme.js (same storage key).
;(function () {
  var theme
  try {
    theme = window.localStorage.getItem('referbuddy:theme')
  } catch (e) {
    return // storage blocked: follow the device
  }
  if (theme !== 'light' && theme !== 'dark') return
  document.documentElement.setAttribute('data-theme', theme)
  var meta = document.querySelector('meta[name="color-scheme"]')
  if (meta) meta.setAttribute('content', theme)
})()
