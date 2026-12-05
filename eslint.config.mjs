// Shared flat ESLint config for non-Next packages (apps/api, packages/*).
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['**/node_modules/**', '**/dist/**', '**/coverage/**', 'apps/web/**'] },
  ...tseslint.configs.recommended,
);
