import { runTool, FPCALC_TIMEOUT_MS } from './runTool.js'

export interface FingerprintResult {
  duration: number
  fingerprint: string
}

export async function generateFingerprint(
  filePath: string,
  fpcalcBin: string
): Promise<FingerprintResult> {
  const { stdout } = await runTool(fpcalcBin, ['-json', filePath], { timeoutMs: FPCALC_TIMEOUT_MS, file: filePath })
  const parsed = JSON.parse(stdout.trim()) as { duration: number; fingerprint: string }
  if (!parsed.fingerprint || !parsed.duration) {
    throw new Error('fpcalc returned unexpected output')
  }
  return { duration: parsed.duration, fingerprint: parsed.fingerprint }
}

