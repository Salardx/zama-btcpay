import eslint from '@eslint/js';
import tseslint from 'typescript-eslint';

const typescriptFiles = ['src/**/*.ts', 'scripts/**/*.ts', 'test/**/*.ts', 'vite.config.ts'];

export default [
  { ignores: ['.cache/**', 'dist/**', 'node_modules/**', '**/*.js'] },
  { ...eslint.configs.recommended, files: typescriptFiles },
  ...tseslint.configs.strictTypeChecked.map((config) => ({ ...config, files: typescriptFiles })),
  ...tseslint.configs.stylisticTypeChecked.map((config) => ({ ...config, files: typescriptFiles })),
  {
    files: typescriptFiles,
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      'no-undef': 'off',
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/restrict-template-expressions': ['error', { allowNumber: true }],
    },
  },
];
