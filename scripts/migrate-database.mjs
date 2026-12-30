import { readdir, readFile } from 'node:fs/promises'
import { neon } from '@neondatabase/serverless'

if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required')
const directory = new URL('../migrations/', import.meta.url)
const files = (await readdir(directory)).filter((name) => /^\d{3}_.+\.sql$/.test(name)).sort()
const sql = neon(process.env.DATABASE_URL)
await sql.query(`
  CREATE TABLE IF NOT EXISTS fx0_schema_migrations (
    name TEXT PRIMARY KEY,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )
`)
const applied = new Set((await sql.query('SELECT name FROM fx0_schema_migrations')).map((row) => row.name))
for (const file of files) {
  if (applied.has(file)) {
    console.log(`${file} skipped (already applied)`)
    continue
  }
  try {
    const migration = await readFile(new URL(file, directory), 'utf8')
    const statements = migration.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n')
      .split(';').map((text) => text.trim()).filter(Boolean)
    // One Neon HTTP transaction per file with bounded lock_timeout; never BEGIN/COMMIT
    // on separate connections.
    await sql.transaction([
      sql.query("SET LOCAL lock_timeout = '5s'"),
      ...statements.map((text) => sql.query(text)),
      sql.query('INSERT INTO fx0_schema_migrations (name) VALUES ($1) ON CONFLICT DO NOTHING', [file]),
    ])
    console.log(`${file} applied`)
  } catch {
    // Driver errors may contain connection details; never print them.
    console.error(`${file} failed; verify DATABASE_URL and database permissions`)
    process.exitCode = 1
    break
  }
}
