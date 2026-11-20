import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App.jsx'
import './index.css'
import { startTheme } from './theme.js'

// public/theme-init.js has already applied the stored theme; from here on it also follows other tabs.
startTheme()

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
