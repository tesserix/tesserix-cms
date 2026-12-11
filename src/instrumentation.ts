// On AWS (infra/aws sets SSM_ENV) load the server's secrets from SSM before the first request, so
// payload.config.ts finds PAYLOAD_SECRET, DB_PASSWORD and RESEND_API_KEY. No-op locally and in tests.
export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs' && process.env.SSM_ENV) {
    const { loadSsmEnv } = await import('./lib/ssm-env')
    await loadSsmEnv()
  }
}
