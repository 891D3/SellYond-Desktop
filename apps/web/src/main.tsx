import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import './app-layout.css'
import { ToastProvider } from '@/components/ui/toast'
import { AppErrorBoundary } from './AppErrorBoundary'
import { installLocalApiBridge } from './lib/local-api-bridge'
import App from './App.tsx'

installLocalApiBridge()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ToastProvider position="top-center">
      <AppErrorBoundary><App /></AppErrorBoundary>
    </ToastProvider>
  </StrictMode>,
)
