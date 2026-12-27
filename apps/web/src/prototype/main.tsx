import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import '../index.css'
import './prototype.css'
import { ToastProvider } from '@/components/ui/toast'
import PrototypeApp from './PrototypeApp'

createRoot(document.getElementById('prototype-root')!).render(
  <StrictMode>
    <ToastProvider position="top-center">
      <PrototypeApp />
    </ToastProvider>
  </StrictMode>,
)
