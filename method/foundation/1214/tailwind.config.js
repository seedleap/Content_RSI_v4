/** @type {import('tailwindcss').Config} */
export default {
  content: [
    "./index.html",
    "./src/**/*.{js,ts,jsx,tsx}",
    "!./**/node_modules/**",
  ],
  theme: {
    extend: {
      padding: {
        'safe': 'max(env(safe-area-inset-bottom), 20px)',
        'safe-bottom': 'max(env(safe-area-inset-bottom), 20px)',
        'safe-top': 'max(env(safe-area-inset-top), 20px)',
      },
      inset: {
        'safe': 'max(env(safe-area-inset-bottom), 20px)',
        'safe-bottom': 'max(env(safe-area-inset-bottom), 20px)',
        'safe-top': 'max(env(safe-area-inset-top), 20px)',
      }
    },
  },
  plugins: [],
}
