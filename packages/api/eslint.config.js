import js from '@eslint/js'
import globals from 'globals'
import tseslint from 'typescript-eslint'

// Fork features that take these files over the size and complexity limits upstream
// enforces. They are being moved upstream (Matt-Makes-It-Work/propr#53): remove a
// path when the file is back within the limit.
const forkFeatureLimits = {
  'max-lines': [
    'mcp/toolsPlanning.ts',
    'routeRegistry.ts',
    'routes/configRepoValidation.ts',
    'routes/configRoutes.ts',
    'routes/configRoutesSettings.ts',
    'routes/plannerActionHandlers.ts',
    'test/planRevisions.test.ts',
  ],
  complexity: [
    'routes/configRepoValidation.ts',
    'routes/configRoutes.ts',
    'routes/plannerActionHandlers.ts',
    'routes/plannerHelpers/utils.ts',
    'routes/plannerRoutes.ts',
  ],
}

export default [
  { ignores: ['node_modules', 'dist', 'coverage'] },
  {
    files: ['**/*.js', '**/*.ts'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: {
        ...globals.node,
      },
    },
    rules: {
      ...js.configs.recommended.rules,
      'no-unused-vars': ['error', { varsIgnorePattern: '^_', argsIgnorePattern: '^_' }],
      'max-lines': ['warn', { max: 400, skipBlankLines: true, skipComments: true }],
      'complexity': ['warn', { max: 20 }],
      'max-depth': ['warn', { max: 4 }],
      'max-params': ['warn', { max: 4 }],
    },
  },
  ...tseslint.configs.recommended.map(config => ({
    ...config,
    files: ['**/*.ts'],
  })),
  ...Object.entries(forkFeatureLimits).map(([rule, files]) => ({ files, rules: { [rule]: 'off' } })),
]
