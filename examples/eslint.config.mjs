// Self-contained so this folder still lints after being copied out of the Sentinel repo.
import tseslint from 'typescript-eslint';

export default tseslint.config({ ignores: ['node_modules/**'] }, ...tseslint.configs.recommended);
