import js from '@eslint/js'
import globals from 'globals'
import reactHooks from 'eslint-plugin-react-hooks'
import tseslint from 'typescript-eslint'

export default tseslint.config(
  { ignores: ['dist', '.loopit'] },
  {
    extends: [js.configs.recommended, ...tseslint.configs.recommended],
    files: ['**/*.{ts,tsx}'],
    languageOptions: {
      ecmaVersion: 2020,
      globals: globals.browser,
    },
    plugins: {
      'react-hooks': reactHooks,
    },
    rules: {
      // React hooks: runtime correctness
      ...reactHooks.configs.recommended.rules,
      // Runtime-affecting rules
      'no-constant-condition': 'error',
      '@typescript-eslint/no-require-imports': 'error',
      // See docs/eslint-no-use-before-define-2026-06-25.md for background, industry comparison and the 21 measured cases.
      '@typescript-eslint/no-use-before-define': 'off',
      // Non-crashing logic smells should not block playable delivery.
      'no-dupe-else-if': 'off',
      'no-unreachable': 'off',
      'no-useless-catch': 'off',
      'no-useless-escape': 'off',
      'no-self-assign': 'off',
      'no-extra-boolean-cast': 'off',
      'no-debugger': 'off',
      'no-empty-character-class': 'off',
      'no-empty-pattern': 'off',
      'no-fallthrough': 'off',
      'no-loss-of-precision': 'off',
      'no-regex-spaces': 'off',
      'no-useless-backreference': 'off',
      'no-unused-labels': 'off',
      'no-unused-private-class-members': 'off',
      'require-yield': 'off',
      '@typescript-eslint/no-duplicate-enum-values': 'off',
      '@typescript-eslint/no-extra-non-null-assertion': 'off',
      '@typescript-eslint/no-non-null-asserted-optional-chain': 'off',
      '@typescript-eslint/no-unused-expressions': 'off',
      // Style/formatting: all off to reduce LLM noise
      'react-hooks/exhaustive-deps': 'off',
      'no-use-before-define': 'off',
      'no-console': 'off',
      'no-empty': 'off',
      'prefer-const': 'off',
      'no-var': 'off',
      'prefer-rest-params': 'off',
      'prefer-spread': 'off',
      '@typescript-eslint/no-unused-vars': 'off',
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-empty-object-type': 'off',
      '@typescript-eslint/no-unsafe-function-type': 'off',
      '@typescript-eslint/no-wrapper-object-types': 'off',
      '@typescript-eslint/no-array-constructor': 'off',
      '@typescript-eslint/no-namespace': 'off',
      '@typescript-eslint/no-unnecessary-type-constraint': 'off',
      '@typescript-eslint/prefer-as-const': 'off',
      '@typescript-eslint/prefer-namespace-keyword': 'off',
      '@typescript-eslint/triple-slash-reference': 'off',
      '@typescript-eslint/no-this-alias': 'off',
      '@typescript-eslint/ban-ts-comment': 'off',
    },
  },
)
