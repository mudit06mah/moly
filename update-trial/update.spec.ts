import { execFileSync, spawn } from 'node:child_process'
import {
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Locator,
  type Page
} from '@playwright/test'
import { t } from '../src/renderer/src/strings/t'
import type { AppState } from '../src/shared/types'

// Runs on a throwaway machine with OLD already installed: it uses the default data folder and
// replaces the installed app. The tests build on each other in the order of the file.
// TRIAL_APP: a Moly.app to look at instead, on a Mac whose HOME is a throwaway folder.
const OLD = '0.1.4'
const NEW = '0.1.5'
const mac = process.platform === 'darwin'
const OLD_FILES = resolve('trial-old')
const RELEASE = resolve('trial-feed')
const SHOTS = resolve(process.env['TRIAL_SHOTS'] ?? 'trial-shots')
mkdirSync(SHOTS, { recursive: true })

const pause = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))

const env = (name: string): string => {
  const value = process.env[name]
  if (!value) throw new Error(`${name} is not set`)
  return value
}

function installedApp(): { executable: string; packageFile: string } {
  if (mac) {
    const contents = join(process.env['TRIAL_APP'] ?? '/Applications/Moly.app', 'Contents')
    return {
      executable: join(contents, 'MacOS/Moly'),
      packageFile: join(contents, 'Resources/app/package.json')
    }
  }
  const programs = join(env('LOCALAPPDATA'), 'Programs')
  const folder = readdirSync(programs).find((name) => existsSync(join(programs, name, 'Moly.exe')))
  if (!folder) throw new Error(`No Moly.exe under ${programs}`)
  return {
    executable: join(programs, folder, 'Moly.exe'),
    packageFile: join(programs, folder, 'resources/app/package.json')
  }
}
const installed = installedApp()
const stateFile = mac
  ? join(homedir(), 'Library/Application Support/Moly/state.json')
  : join(env('APPDATA'), 'Moly/state.json')

const readState = (): AppState => JSON.parse(readFileSync(stateFile, 'utf8'))

// The files are missing or half-written while the installer replaces them.
function orNull<T>(read: () => T): T | null {
  try {
    return read()
  } catch {
    return null
  }
}
const installedVersion = (): string | null =>
  orNull(() => JSON.parse(readFileSync(installed.packageFile, 'utf8')).version)

function runningCopies(): number[] {
  if (mac) {
    const listed = orNull(() =>
      execFileSync('pgrep', ['-f', `^${installed.executable}`], { encoding: 'utf8' })
    )
    return (listed ?? '').split('\n').filter(Boolean).map(Number)
  }
  const listed = execFileSync('tasklist', ['/FI', 'IMAGENAME eq Moly.exe', '/FO', 'CSV', '/NH'], {
    encoding: 'utf8'
  })
  return [...listed.matchAll(/^"Moly\.exe","(\d+)"/gm)].map((match) => Number(match[1]))
}

async function endCopies(): Promise<void> {
  for (const pid of runningCopies()) orNull(() => process.kill(pid, 'SIGKILL'))
  await expect.poll(() => runningCopies().length).toBe(0)
}

async function serve(folder: string): Promise<{ url: string; close: () => void }> {
  const server = createServer((request, response) => {
    const file = join(folder, basename(new URL(request.url ?? '/', 'http://feed').pathname))
    const found = existsSync(file) && statSync(file).isFile()
    console.log(`feed ${request.method} ${basename(file)} ${found ? 200 : 404}`)
    if (!found) return void response.writeHead(404).end()
    response.writeHead(200, { 'content-length': statSync(file).size })
    createReadStream(file).pipe(response)
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const { port } = server.address() as AddressInfo
  return { url: `http://127.0.0.1:${port}/`, close: () => void server.close() }
}

const start = (extra: Record<string, string> = {}): Promise<ElectronApplication> =>
  electron.launch({
    executablePath: installed.executable,
    cwd: homedir(),
    env: { ...process.env, ...extra } as Record<string, string>,
    timeout: 120_000
  })

const updateCard = (page: Page): Locator =>
  page.getByRole('region', { name: 'Updates', exact: true })
const shot = (page: Page, name: string): Promise<Buffer> =>
  page.screenshot({ path: join(SHOTS, `${process.platform}-${name}.png`) })
const runningVersion = (app: ElectronApplication): Promise<string> =>
  app.evaluate(({ app }) => app.getVersion())

// The whole screen, with the window buttons and dialogs the system draws.
function screen(name: string): void {
  const path = join(SHOTS, `${process.platform}-screen-${name}.png`)
  orNull(() =>
    mac
      ? execFileSync('screencapture', ['-x', path])
      : execFileSync('powershell', ['-NoProfile', '-File', resolve('update-trial/screen.ps1'), path])
  )
}

function installOld(): void {
  const file = readdirSync(OLD_FILES).find((name) => name.endsWith(mac ? '.dmg' : '.exe'))
  if (!file) throw new Error(`No installer of ${OLD}`)
  if (!mac) return void execFileSync(join(OLD_FILES, file), ['/S'])
  const mount = mkdtempSync(join(tmpdir(), 'moly-dmg-'))
  execFileSync('hdiutil', ['attach', '-nobrowse', '-readonly', '-mountpoint', mount, join(OLD_FILES, file)])
  rmSync('/Applications/Moly.app', { recursive: true, force: true })
  execFileSync('ditto', [join(mount, 'Moly.app'), '/Applications/Moly.app'])
  execFileSync('hdiutil', ['detach', mount])
}

// A project with one finished session.
async function addWork(app: ElectronApplication, page: Page): Promise<string> {
  const repo = join(mkdtempSync(join(tmpdir(), 'moly-trial-')), 'notes-app')
  mkdirSync(repo)
  writeFileSync(join(repo, 'README.md'), 'fixture\n')
  const git = (...args: string[]): Buffer =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
      cwd: repo
    })
  git('init', '-b', 'main')
  git('add', '.')
  git('commit', '-m', 'Initial fixture')
  await app.evaluate(({ dialog }, folder) => {
    Object.assign(dialog, {
      showOpenDialog: async () => ({ canceled: false, filePaths: [folder] })
    })
  }, repo)
  const sessionId = await page.evaluate(async () => {
    const picked = await window.moly.pickRepo()
    if (!picked) throw new Error('The folder picker returned no repository')
    const state = await window.moly.getState()
    const project = await window.moly.addProject({
      repoPath: picked.repoPath,
      spaceId: state.spaces[0].id
    })
    const { session } = await window.moly.createTask({
      projectId: project.id,
      title: 'Work across the update',
      agent: 'claude'
    })
    return session.id
  })
  await expect
    .poll(() => page.evaluate((id) => window.moly.getOptions(id), sessionId), { timeout: 60_000 })
    .not.toHaveLength(0)
  await page.evaluate((id) => {
    window.moly.onEvent((event) => {
      if (event.type === 'chat' && event.item.kind === 'agent' && event.sessionId === id)
        Object.assign(window, { trialReplied: true })
    })
  }, sessionId)
  return sessionId
}

async function say(page: Page, sessionId: string, text: string): Promise<void> {
  await page.evaluate(([id, words]) => window.moly.sendPrompt(id, words), [sessionId, text] as const)
  await page.waitForFunction(() => 'trialReplied' in window, null, { timeout: 60_000 })
}

const idle = (page: Page, sessionId: string): Promise<boolean> =>
  page.evaluate(
    async (id) =>
      (await window.moly.getState()).sessions.find((one) => one.id === id)?.status === 'idle',
    sessionId
  )

// What must survive an update and a way back.
const kept = (state: AppState): unknown => ({
  spaces: state.spaces.map(({ id, name, color }) => ({ id, name, color })),
  projects: state.projects.map(({ id, name, repoPath, spaceId }) => ({ id, name, repoPath, spaceId })),
  tasks: state.tasks.map(({ id, title, projectId }) => ({ id, title, projectId })),
  sessions: state.sessions.map(({ id, taskId, agent }) => ({ id, taskId, agent })),
  appearance: state.settings.appearance,
  language: state.settings.language
})

test('takes the update on a quit after Later and keeps the data @later', async () => {
  const feed = mac ? await serve(RELEASE) : null
  let app = await start(feed ? { MOLY_UPDATE_FEED: feed.url } : {})
  let page = await app.firstWindow()
  expect(await runningVersion(app)).toBe(OLD)
  const sessionId = await addWork(app, page)
  await say(page, sessionId, 'Hello from the old version')
  await expect.poll(() => idle(page, sessionId), { timeout: 60_000 }).toBe(true)
  await shot(page, 'later-before')
  if (mac) {
    await expect(updateCard(page)).toContainText(`Moly ${NEW} is ready`, { timeout: 180_000 })
    await shot(page, 'later-ready')
    await updateCard(page).getByRole('button', { name: 'Later' }).click()
    await expect(updateCard(page)).toBeHidden()
  }
  await app.close()
  const before = readState()
  // The way the app starts it, except that an unsigned trial build would not pass its signature check.
  if (!mac) {
    const file = readdirSync(RELEASE).find((name) => name.endsWith('.exe'))
    if (!file) throw new Error(`No installer of ${NEW}`)
    execFileSync(join(RELEASE, file), ['--updated', '/S'])
  }
  await expect.poll(installedVersion, { timeout: 180_000 }).toBe(NEW)
  await pause(15_000)
  expect(runningCopies(), 'a quit does not reopen Moly').toEqual([])
  if (mac) execFileSync('codesign', ['--verify', '--deep', '--strict', '/Applications/Moly.app'])

  app = await start(feed ? { MOLY_UPDATE_FEED: feed.url } : {})
  page = await app.firstWindow()
  expect(await runningVersion(app)).toBe(NEW)
  await expect(updateCard(page)).toContainText(`You’re on Moly ${NEW}`)
  await shot(page, 'later-updated')
  screen('later-updated')
  await app.close()
  expect(kept(readState())).toEqual(kept(before))
  feed?.close()
})

// Everything clickable that lies under the window buttons Windows draws over the title row.
const underWindowButtons = (page: Page): Promise<string[]> =>
  page.evaluate(() => {
    const overlay = (navigator as unknown as { windowControlsOverlay?: { getTitlebarAreaRect(): DOMRect } })
      .windowControlsOverlay
    const free = overlay?.getTitlebarAreaRect()
    if (!free || free.width === 0) return ['no window buttons area']
    return [...document.querySelectorAll('button, a, input, textarea, [role="button"], h1, h2')]
      .filter((element) => {
        const box = element.getBoundingClientRect()
        return box.width > 0 && box.height > 0 && box.top < free.height && box.right > free.x + free.width + 0.5
      })
      .map((element) => element.getAttribute('aria-label') ?? element.textContent ?? element.tagName)
  })

// Text cut off by its own box, and content wider than the page.
const cutOff = (page: Page): Promise<string[]> =>
  page.evaluate(() => {
    const wide = document.documentElement.scrollWidth > document.documentElement.clientWidth
    const buttons = [...document.querySelectorAll('button')]
      .filter((element) => {
        const { overflow, textOverflow } = getComputedStyle(element)
        return (
          element.clientWidth > 0 &&
          element.scrollWidth > element.clientWidth + 1 &&
          overflow !== 'visible' &&
          textOverflow !== 'ellipsis'
        )
      })
      .map((element) => element.getAttribute('aria-label') ?? element.textContent ?? '')
    return [...(wide ? ['the page scrolls sideways'] : []), ...buttons]
  })

test('looks right in light and dark @look', async () => {
  const app = await start()
  const page = await app.firstWindow()
  page.setDefaultTimeout(20_000)
  expect(await runningVersion(app)).toBe(NEW)
  if ((await page.evaluate(async () => (await window.moly.getState()).projects.length)) === 0) {
    const sessionId = await addWork(app, page)
    await say(page, sessionId, 'Hello')
    await expect.poll(() => idle(page, sessionId), { timeout: 60_000 }).toBe(true)
  }
  const sidebar = page.getByRole('navigation', { name: t('sidebar.label') })
  await expect(sidebar).toBeVisible()
  const problems: string[] = []
  const check = async (name: string): Promise<void> => {
    await pause(700)
    await shot(page, `look-${name}`)
    if (!mac) for (const found of await underWindowButtons(page)) problems.push(`${name}: under the window buttons: ${found}`)
    for (const found of await cutOff(page)) problems.push(`${name}: cut off: ${found}`)
  }
  const settingsNav = page.getByRole('navigation', { name: t('settings.sidebar') })
  for (const theme of ['light', 'dark'] as const) {
    await page.evaluate((appearance) => window.moly.updateSettings({ appearance }), theme)
    await page.getByRole('button', { name: t('sidebar.boardAll'), exact: true }).click()
    await check(`${theme}-board`)
    screen(`${theme}-board`)
    await page
      .getByRole('group', { name: t('sidebar.boardAndSpaces') })
      .getByRole('button', { name: /^Default/ })
      .click()
    await sidebar.getByRole('button', { name: 'Work across the update', exact: true }).first().click()
    await expect(page.getByText('Hello').first()).toBeVisible()
    await check(`${theme}-chat`)
    screen(`${theme}-chat`)
    await page.getByRole('button', { name: /^Limits/ }).first().click()
    await check(`${theme}-limits`)
    await page.keyboard.press('Escape')
    await page.getByRole('button', { name: t('settings.title'), exact: true }).click()
    await settingsNav.getByRole('button', { name: t('settings.accounts'), exact: true }).click()
    await check(`${theme}-accounts`)
    screen(`${theme}-accounts`)
    await page.getByRole('button', { name: t('config.title'), exact: true }).click()
    await check(`${theme}-skills`)
    await page.getByRole('button', { name: t('sidebar.work'), exact: true }).click()
    await page.getByRole('button', { name: t('sidebar.collapse'), exact: true }).click()
    await check(`${theme}-collapsed`)
    await page.getByRole('button', { name: t('sidebar.expand'), exact: true }).click()
  }
  const [width, height] = await app.evaluate(({ BrowserWindow }) => {
    const [window] = BrowserWindow.getAllWindows()
    const [least, low] = window.getMinimumSize()
    window.setSize(least, low)
    return [least, low]
  })
  await check(`dark-smallest-${width}x${height}`)
  screen('dark-smallest')
  writeFileSync(join(SHOTS, `${process.platform}-look.json`), JSON.stringify(problems, null, 1))
  console.log(`look: ${problems.length === 0 ? 'nothing found' : `\n  ${problems.join('\n  ')}`}`)
  await app.close()
  expect(problems).toEqual([])
})

// Every saved file a build stamps with its own date.
function stampedFiles(): string[] {
  const boards = join(dirname(stateFile), 'orchestrators')
  const names = existsSync(boards) ? readdirSync(boards).filter((name) => name.endsWith('.json')) : []
  return [stateFile, ...names.map((name) => join(boards, name))]
}

test('goes back to the old version with its data once the stamps are gone @back', async () => {
  await endCopies()
  const saved = readFileSync(stateFile, 'utf8')
  installOld()
  await expect.poll(installedVersion, { timeout: 180_000 }).toBe(OLD)

  const refusing = spawn(installed.executable, [], { cwd: homedir(), stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  for (const stream of [refusing.stdout, refusing.stderr]) stream.on('data', (part) => (output += part))
  await pause(20_000)
  screen('refused')
  console.log(`old on new data: exit ${refusing.exitCode} ${output.slice(0, 500)}`)
  expect(readFileSync(stateFile, 'utf8'), 'the refused data stays as it was').toBe(saved)
  await endCopies()

  for (const file of stampedFiles()) {
    const { writtenBy, ...data } = JSON.parse(readFileSync(file, 'utf8'))
    console.log(`${basename(file)} was saved by ${JSON.stringify(writtenBy)}`)
    writeFileSync(file, JSON.stringify(data, null, 2))
  }
  const app = await start()
  const page = await app.firstWindow()
  expect(await runningVersion(app)).toBe(OLD)
  await expect(page.getByText('Work across the update').first()).toBeVisible()
  await shot(page, 'back')
  await app.close()
  expect(kept(readState())).toEqual(kept(JSON.parse(saved)))
})

test('restarts into the new version and carries a working session on @restart', async () => {
  const feed = await serve(RELEASE)
  let app = await start({ MOLY_UPDATE_FEED: feed.url })
  let page = await app.firstWindow()
  expect(await runningVersion(app)).toBe(OLD)
  const sessionId = await addWork(app, page)
  await say(page, sessionId, 'HOLD')

  await expect(updateCard(page)).toContainText(`Moly ${NEW} is ready`, { timeout: 180_000 })
  await shot(page, 'restart-ready')
  const oldPid = app.process().pid
  const closed = app.waitForEvent('close', { timeout: 240_000 })
  await updateCard(page).getByRole('button', { name: 'Restart now' }).click()
  await closed

  await expect.poll(installedVersion, { timeout: 180_000 }).toBe(NEW)
  await expect
    .poll(() => runningCopies().filter((pid) => pid !== oldPid).length, { timeout: 120_000 })
    .toBeGreaterThan(0)
  await expect
    .poll(() => orNull(readState)?.ranRelease, { timeout: 120_000 })
    .toEqual({ version: NEW, updatedFrom: OLD })
  const carriedOn = (): unknown => {
    const state = orNull(readState)
    const session = state?.sessions.find(({ id }) => id === sessionId)
    return {
      status: session?.status,
      restartWork: session?.restartWork,
      quitWork: session?.quitWork,
      prompts: state?.pendingPrompts.length
    }
  }
  await expect.poll(carriedOn, { timeout: 120_000 }).toEqual({
    status: 'idle',
    restartWork: undefined,
    quitWork: undefined,
    prompts: 0
  })
  screen('restart-reopened')
  if (mac) execFileSync('codesign', ['--verify', '--deep', '--strict', '/Applications/Moly.app'])
  await endCopies()

  app = await start({ MOLY_UPDATE_FEED: feed.url })
  page = await app.firstWindow()
  expect(await runningVersion(app)).toBe(NEW)
  await expect(updateCard(page)).toContainText(`You’re on Moly ${NEW}`)
  await page.getByRole('button', { name: 'See result' }).click()
  await expect(page.getByText('Moly restarted and asked to continue').first()).toBeVisible()
  await shot(page, 'restart-updated')
  await app.close()
  feed.close()
})
