/**
 * Secrets on AWS (infra/aws): SSM_ENV is "NAME=/param/path,..."; each variable not already set is
 * read through the Parameters and Secrets Lambda extension the function carries. Unset locally and
 * in tests, so a no-op there. Values are never logged. "NAME=?/param/path" is optional: if it cannot
 * be read the variable stays unset (for features that degrade, such as mail). Same contract as
 * tesserix-home's @tesserix/aws-runtime/ssm-env. Also used by infra/aws/functions/db-bootstrap.ts.
 */
const EXTENSION = 'http://localhost:2773'

/** One GET to the extension (SSM parameters and Secrets Manager secrets). */
export async function extensionGet(path: string): Promise<unknown> {
  const res = await fetch(`${EXTENSION}${path}`, {
    headers: { 'X-Aws-Parameters-Secrets-Token': process.env.AWS_SESSION_TOKEN ?? '' },
    signal: AbortSignal.timeout(5000),
  })
  // The path names the parameter, never its value, so it is safe in the message.
  if (res.status !== 200) throw new Error(`ssm-env: ${path.split('?')[0]}: ${res.status}`)
  return res.json()
}

export async function loadSsmEnv(spec: string | undefined = process.env.SSM_ENV): Promise<void> {
  if (!spec?.trim()) return
  for (const raw of spec.split(',')) {
    const entry = raw.trim()
    const eq = entry.indexOf('=')
    const name = entry.slice(0, eq).trim()
    const target = entry.slice(eq + 1).trim()
    const optional = target.startsWith('?')
    const path = optional ? target.slice(1) : target
    if (eq < 1 || !path) throw new Error(`ssm-env: malformed entry "${name || entry}"`)
    if (process.env[name] !== undefined) continue
    try {
      const body = (await extensionGet(`/systemsmanager/parameters/get?withDecryption=true&name=${encodeURIComponent(path)}`)) as { Parameter?: { Value?: string } }
      const value = body.Parameter?.Value
      if (!value) throw new Error(`ssm-env: ${path}: empty value`)
      process.env[name] = value
    } catch (err) {
      if (!optional) throw err
      console.warn(`ssm-env: optional ${name} left unset: ${(err as Error).message}`)
    }
  }
}
