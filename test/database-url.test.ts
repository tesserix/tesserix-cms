import { expect, test } from 'vitest'
import { databaseUrl } from '../src/payload.config'

const aws = { DB_HOST: 'db.example.internal', DB_PORT: '5432', DB_NAME: 'cms', DB_USER: 'cms_app', DB_SSLMODE: 'verify-full' }

test('DATABASE_URL wins when set (local, CLI)', () => {
  expect(databaseUrl({ DATABASE_URL: 'postgres://a:b@h/x', ...aws })).toBe('postgres://a:b@h/x')
})

test('on AWS it is built from the parts, the password escaped', () => {
  const url = new URL(databaseUrl({ ...aws, DB_PASSWORD: 'p@ss/w:rd?#' }))
  expect(url.host).toBe('db.example.internal:5432')
  expect(url.pathname).toBe('/cms')
  expect(decodeURIComponent(url.username)).toBe('cms_app')
  expect(decodeURIComponent(url.password)).toBe('p@ss/w:rd?#')
  expect(url.searchParams.get('sslmode')).toBe('verify-full')
})

test('without the password it refuses rather than connecting unauthenticated', () => {
  expect(() => databaseUrl(aws)).toThrow(/DB_PASSWORD/)
})
