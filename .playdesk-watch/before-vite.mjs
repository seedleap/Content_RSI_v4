// Older registrations launch the pinned server directly, without Vite preview.
import { runScan } from './scan.mjs'

await runScan({ useVite: false })
