/** @type {import('tailwindcss').Config} */
export default {
  content: [
    "./index.html",
    "./src/**/*.{js,ts,jsx,tsx}",
    "!./**/node_modules/**",
    // 底座的内购实现没有样式。排除后，没开内购的作品不会多出由普通单词命中的样式。
    "!./src/dock/**",
    "!./src/commerce.ts",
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
