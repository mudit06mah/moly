// Writes latest-mac.yml beside the signed files of a run that made no version files.
// Usage: node update-trial/mac-feed.mjs <folder with the signed .zip>
import { hash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { signedFiles, versionFile } from '../scripts/release-files-core.mjs'

const [folder] = process.argv.slice(2)
const { version } = JSON.parse(await readFile('package.json', 'utf8'))
const url = signedFiles(version).macUpdate
const bytes = await readFile(join(folder, url))
const info = {
  version,
  releaseDate: new Date().toISOString(),
  releaseNotes: await readFile('CHANGELOG.md', 'utf8')
}
const file = { url, size: bytes.length, sha512: hash('sha512', bytes, 'base64') }
await writeFile(join(folder, 'latest-mac.yml'), versionFile(info, file))
