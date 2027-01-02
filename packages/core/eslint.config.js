import js from '@eslint/js'
import globals from 'globals'
import tseslint from 'typescript-eslint'

// Fork features that take these files over the size and complexity limits upstream
// enforces. They are being moved upstream (Matt-Makes-It-Work/propr#53): remove a
// path when the file is back within the limit.
const forkFeatureLimits = {
  'max-lines': [
    'src/config/configManager.ts',
    'src/daemon/issueDetection.ts',
    'src/services/taskPlanning/epicTrackingIssue.ts',
    'src/services/taskPlanningService.ts',
    'src/webhook/webhookHandler.ts',
  ],
  complexity: [
    'src/daemon/durableIssueDetection.ts',
    'src/daemon/intakePlanning.ts',
    'src/services/taskExecutionService.ts',
    'src/services/taskPlanning/epicTrackingIssue.ts',
    'src/services/taskPlanningService.ts',
    'src/services/ultrafixHandoffLabel.ts',
    'src/webhook/webhookHandler.ts',
  ],
  'max-depth': [
    'src/services/taskPlanning/epicTrackingIssue.ts',
    'src/services/taskPlanningService.ts',
  ],
  'max-params': [
    'src/daemon/intakePlanning.ts',
    'src/services/taskPlanning/epicTrackingIssue.ts',
    'src/services/ultrafixHandoffLabel.ts',
  ],
}

export default [
  { ignores: ['node_modules', 'dist', 'coverage'] },
  {
    files: ['src/**/*.js', 'src/**/*.ts'],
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
    files: ['src/**/*.ts'],
  })),
  ...Object.entries(forkFeatureLimits).map(([rule, files]) => ({ files, rules: { [rule]: 'off' } })),
]
