import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import './app-layout.css'
import { ToastProvider } from '@/components/ui/toast'
import App from './App.tsx'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ToastProvider position="top-center">
      <App />
    </ToastProvider>
  </StrictMode>,
)
