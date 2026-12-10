import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

test('loads the host schema and registers approval notifications under DSH_HOME', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-notify-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  })
  const schemaDir = join(home, 'profiles', 'node_modules', 'zod')
  await mkdir(schemaDir, { recursive: true })
  await writeFile(join(schemaDir, 'index.js'), 'exports.object = shape => shape; exports.string = exports.number = () => ({})')
  const { apply } = await import('../lib/index.js')
  const keys = []
  apply({
    on() {},
    inject(_services, install) {
      install({ sessionProjections: { register(definition) { keys.push(definition.key) } } })
    },
  })
  assert.ok(keys.includes('dsh-turn-notify-approval'))
  assert.match(await readFile(join(home, 'turn-notify.log'), 'utf8'), /projection registered/)
})
