import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isSaved, neutral } from './save-data-folder.mjs'

test('saves only the files that a newer version reads', () => {
  for (const file of ['settings.json', 'projects/shop.json', 'instances/mailpit.json', 'builds/php/8.4.1-1/build.json']) assert.ok(isSaved(file), file)
  for (const file of ['ca/root-key.pem', 'projects/a/b.json', 'builds/php/8.4.1-1/x.json', 'logs/app/app.log', 'shim-index.json']) assert.ok(!isSaved(file), file)
})

test('removes private data', () => {
  const project = {
    root: '/x/me/Sites/shop',
    env: [{ name: 'KEY', value: 'abc', secret: true }],
    services: [{ instance: 'a', account: { user: 'shop', password: 'abc' } }],
    admin_password: null,
    prefix: '/disk/data/builds/nginx',
  }
  assert.deepEqual(neutral(project, '/x/me', '/disk/data'), {
    root: '/home/user/Sites/shop',
    env: [{ name: 'KEY', value: 'value', secret: true }],
    services: [{ instance: 'a', account: { user: 'shop', password: 'password' } }],
    admin_password: null,
    prefix: '/home/user/webstack/builds/nginx',
  })
})
