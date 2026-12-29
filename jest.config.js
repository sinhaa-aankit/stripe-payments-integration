/** @type {import('jest').Config} */
const project = (name) => ({
  displayName: name,
  testEnvironment: 'node',
  testMatch: [`<rootDir>/test/${name}/**/*.test.ts`],
  transform: { '^.+\\.ts$': ['ts-jest', { tsconfig: 'tsconfig.json' }] },
});

module.exports = {
  projects: [project('unit'), project('integration')],
  // Entry points only wire real dependencies together; the logic they call is tested directly.
  collectCoverageFrom: ['src/**/*.ts', '!src/server.ts', '!src/reconcile/cli.ts'],
  coverageReporters: ['text-summary', 'text', 'lcov'],
};
