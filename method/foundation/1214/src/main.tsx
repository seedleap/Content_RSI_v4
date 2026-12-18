// Project entry — TEMPLATE-OWNED. Do NOT edit, rewrite, move, or delete this
// file, and never re-add mounting code anywhere else. It mounts <App /> once
// with the shared QueryClientProvider and the #root guard. All app/game
// implementation lives in App.tsx (which must keep `export default App`) and
// Game.tsx. renderQuality must stay the first import so every renderer created
// by the game sees the base pixel ratio and antialiasing.
import './renderQuality'
import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import App from './App'

const queryClient = new QueryClient()

const rootElement = document.getElementById('root')
if (!rootElement) {
  throw new Error('Root element #root not found. Ensure index.html contains <div id="root"></div>.')
}

createRoot(rootElement).render(
  <QueryClientProvider client={queryClient}>
    <App />
  </QueryClientProvider>,
)
