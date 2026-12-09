import { basename } from 'node:path'

function looksSecretPath(path: string): boolean {
  const name = basename(path).toLowerCase()
  return (
    name === '.env' ||
    name.startsWith('.env.') ||
    name.endsWith('.pem') ||
    name.endsWith('.key') ||
    name.endsWith('.p12') ||
    name.includes('credential') ||
    name.includes('secret') ||
    name === 'id_rsa' ||
    name === 'id_ed25519'
  )
}

/** Never echo credential values into model context or the UI. */
export function redactSecretLine(line: string, path: string): string {
  let output = line
  // In known secret-bearing files, hide whole assignment values as well.
  if (looksSecretPath(path)) {
    output = output
      .replace(/^(\s*[A-Za-z_][A-Za-z0-9_.-]*\s*=\s*).+$/u, '$1<redacted>')
      .replace(/^(\s*["']?[A-Za-z_][A-Za-z0-9_.-]*["']?\s*:\s*).+$/u, '$1"<redacted>"')
  }
  // Always redact recognizable credential tokens, wherever they appear.
  return output
    .replace(/(sk-[A-Za-z0-9_-]{10,})/g, '<redacted>')
    .replace(/(ghp_[A-Za-z0-9]{10,})/g, '<redacted>')
    .replace(/(xox[baprs]-[A-Za-z0-9-]{10,})/g, '<redacted>')
    .replace(/(AKIA[0-9A-Z]{12,})/g, '<redacted>')
    .replace(/(-----BEGIN [A-Z ]*PRIVATE KEY-----)/g, '<redacted>')
}
