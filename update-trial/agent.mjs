// The stand-in agent with its conversations in the home folder, as the real CLIs keep them: a copy
// the installer opens may have another temporary folder than the copy it replaced.
import { appendFileSync, mkdirSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

const folder = join(homedir(), 'moly-trial')
mkdirSync(folder, { recursive: true })
appendFileSync(
  join(folder, 'agent.log'),
  `${new Date().toISOString()} home=${homedir()} tmp=${tmpdir()} cwd=${process.cwd()}\n`
)
for (const name of ['TMPDIR', 'TEMP', 'TMP']) process.env[name] = folder
await import('../tests/fixtures/fake-agent.mjs')
