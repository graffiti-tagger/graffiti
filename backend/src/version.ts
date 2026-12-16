// App version shown in the UI. Docker images get GT_VERSION from CI: the
// release number for tagged releases (e.g. "0.2.1"), or "<branch>-<sha>" for
// builds from a branch. Anything else, such as a local dev checkout, is "dev".
export function getVersion(env: NodeJS.ProcessEnv = process.env): string {
  return env.GT_VERSION?.trim() || 'dev'
}
