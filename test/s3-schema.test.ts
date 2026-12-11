import { afterAll, beforeEach, expect, test, vi } from 'vitest'

// The config reads MEDIA_BUCKET when it is imported, so set it before importing anything that loads it.
vi.stubEnv('MEDIA_BUCKET', 'test-bucket')
vi.stubEnv('MEDIA_PUBLIC_URL', 'https://media.example.test/')
const { getTestPayload, mkTenant, resetDb } = await import('./helpers')

afterAll(() => {
  vi.unstubAllEnvs()
})

beforeEach(resetDb)

// Production runs with S3 on; the migrations must match that schema too. Reads need no network.
test('with MEDIA_BUCKET set, payload boots on the migrated schema and media queries work', async () => {
  const payload = await getTestPayload()
  expect(payload.collections.media.config.upload.disableLocalStorage).toBe(true) // S3 really is on
  const res = await payload.find({ collection: 'media', overrideAccess: true })
  expect(res.docs).toBeInstanceOf(Array)
})

// The objects copied from GCS keep their keys (`<tenant-slug>/<filename>`), so a row written there
// must resolve to the same key under the media CDN, sizes included.
test('file URLs point at MEDIA_PUBLIC_URL/<tenant-slug>/<filename>', async () => {
  const payload = await getTestPayload()
  const tenant = await mkTenant('YES Hospital', 'yes-hospital')
  // db.create: the row as the GCS era left it, without an upload (which would reach S3).
  const row = await payload.db.create({
    collection: 'media',
    data: {
      alt: 'x',
      tenant,
      prefix: 'yes-hospital',
      filename: 'dr a b.jpg',
      mimeType: 'image/jpeg',
      sizes: { card: { filename: 'dr a b-640x480.webp', width: 640, height: 480, mimeType: 'image/webp' } },
    },
  })
  const doc = await payload.findByID({ collection: 'media', id: row.id, overrideAccess: true })
  expect(doc.url).toBe('https://media.example.test/yes-hospital/dr%20a%20b.jpg')
  expect(doc.sizes?.card?.url).toBe('https://media.example.test/yes-hospital/dr%20a%20b-640x480.webp')
})
