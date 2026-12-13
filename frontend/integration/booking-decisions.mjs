import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { chromium, expect } from '@playwright/test'

test('owner decisions and both contract signatures persist across roles', { timeout: 90000 }, async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'yangrent-ui-'))
  const python = process.env.PYTHON || 'python'
  const env = {
    PATH: process.env.PATH,
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    PYTHONPATH: resolve('../backend'),
    PYTHONDONTWRITEBYTECODE: '1',
    DATABASE_URL: 'sqlite:///' + join(cwd, 'yangrent-demo.db').replaceAll('\\', '/'),
    SECRET_KEY: randomBytes(32).toString('hex'),
    JWT_SECRET: randomBytes(32).toString('hex'),
    FRONTEND_DIST_DIR: resolve('dist'),
  }
  let child, browser, lines
  try {
    const fixture = execFileSync(python, ['-m', 'seed.seed', '--local-demo'], { cwd, env, encoding: 'utf8', timeout: 15000 })
    const password = (role) => {
      const line = fixture.split(/\r?\n/).find((line) => line.startsWith(role + '@example.test\t'))
      assert.ok(line, 'Expected generated test account')
      return line.split('\t')[1]
    }
    // Login's EmailStr rejects .test; use reserved example.com in this temporary DB only.
    execFileSync(python, ['-c', [
      'import sqlite3',
      "with sqlite3.connect('yangrent-demo.db') as db:",
      '    db.execute("UPDATE users SET email=replace(email, ?, ?) WHERE email IN (?, ?)",',
      '        ("@example.test", "@example.com", "landlord@example.test", "tenant@example.test"))',
    ].join('\n')], { cwd, env, timeout: 10000 })
    // Let the OS choose a fresh port; the same bound socket is given to Uvicorn.
    child = spawn(python, ['-u', '-c', [
      'import socket, uvicorn',
      "sock = socket.create_server(('127.0.0.1', 0))",
      'print(sock.getsockname()[1], flush=True)',
      "uvicorn.Server(uvicorn.Config('app.main:app', log_level='warning')).run(sockets=[sock])",
    ].join('\n')], { cwd, env, stdio: ['ignore', 'pipe', 'inherit'] })
    lines = createInterface({ input: child.stdout })
    const startup = AbortSignal.timeout(10000)
    const [port] = await Promise.race([
      once(lines, 'line', { signal: startup }),
      once(child, 'exit', { signal: startup }).then(() => { throw new Error('Isolated API process stopped') }),
    ])
    assert.match(port, /^\d+$/)
    const base = 'http://127.0.0.1:' + port
    await expect.poll(async () => {
      try { return (await fetch(base + '/api/health', { signal: AbortSignal.timeout(800) })).status }
      catch { return 0 }
    }, { timeout: 15000 }).toBe(200)

    browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE || undefined })
    async function login(role, viewport) {
      const context = await browser.newContext({ viewport, serviceWorkers: 'block' })
      await context.route('**/*', (route) => new URL(route.request().url()).origin === base
        ? route.continue() : route.abort())
      const page = await context.newPage()
      await page.goto(base + '/login')
      await page.locator('input[type=email]').fill(role + '@example.com')
      await page.locator('input[type=password]').fill(password(role))
      const loginResponse = page.waitForResponse(base + '/api/auth/login')
      await page.getByRole('button', { name: 'Đăng nhập', exact: true }).click()
      assert.equal((await loginResponse).status(), 200, 'Fictional account must sign in')
      await page.waitForURL(base + '/dashboard/' + role)
      return page
    }
    const renter = await login('tenant', { width: 390, height: 844 })
    await renter.goto(base + '/rooms/1')
    await expect(renter.getByRole('button', { name: 'Mở menu tài khoản', exact: true })).toBeVisible()
    const saved = renter.waitForResponse((r) => r.url() === base + '/api/rooms/1/favorite' && r.request().method() === 'POST')
    await renter.getByRole('button', { name: 'Lưu', exact: true }).click()
    assert.equal((await saved).status(), 200)
    // Delay the real session response to reproduce direct-navigation and reload races.
    await renter.context().route('**/api/auth/me', async (route) => {
      const response = await route.fetch()
      await new Promise((done) => setTimeout(done, 500))
      await route.fulfill({ response })
    })
    for (const reload of [false, true]) {
      if (reload) await renter.reload()
      else await renter.goto(base + '/favorites')
      await expect(renter.getByRole('heading', { name: 'Phòng minh họa 1 — dữ liệu hư cấu', exact: true })).toBeVisible()
      await expect(renter).toHaveURL(base + '/favorites')
    }
    await renter.context().unroute('**/api/auth/me')
    for (const id of [1, 2]) {
      await renter.goto(base + '/rooms/' + id)
      await renter.getByRole('button', { name: 'Chốt phòng', exact: true }).click()
      await renter.locator('input[type=date]').fill('2035-06-15')
      const sent = renter.waitForResponse((r) => r.url() === base + '/api/rooms/' + id + '/book' && r.request().method() === 'POST')
      await renter.getByRole('button', { name: 'Gửi yêu cầu', exact: true }).click()
      assert.equal((await sent).status(), 200)
    }
    const openBookings = (page) => page.getByRole('button', { name: 'Yêu cầu chốt phòng', exact: true }).click()
    const landlord = await login('landlord', { width: 1440, height: 900 })
    await openBookings(landlord)
    const row = (page, n) => page.locator('.card').filter({
      has: page.getByText('Phòng minh họa ' + n + ' — dữ liệu hư cấu', { exact: true }),
    })
    for (const [room, action] of [[1, 'Chấp nhận'], [2, 'Từ chối']]) {
      await expect(row(landlord, room)).toContainText('Chờ xử lý')
      const response = landlord.waitForResponse((r) =>
        r.request().method() === 'PUT' && /\/bookings\/\d+\/(accept|reject)$/.test(r.url()))
      await row(landlord, room).getByRole('button', { name: action, exact: true }).click()
      assert.equal((await response).status(), 200, action + ' must reach the real API')
      await expect(row(landlord, room)).toContainText(room === 1 ? 'Đã chấp nhận' : 'Đã từ chối')
    }
    for (const [page, role] of [[landlord, 'landlord'], [renter, 'tenant']]) {
      await page.goto(base + '/dashboard/' + role)
      await openBookings(page)
      await expect(row(page, 1)).toContainText('Đã chấp nhận')
      await expect(row(page, 2)).toContainText('Đã từ chối')
    }
    const stored = execFileSync(python, ['-c', [
      'import sqlite3',
      "with sqlite3.connect('yangrent-demo.db') as db:",
      "    rows = db.execute('SELECT b.room_id, b.status, r.status FROM rental_requests b JOIN rooms r ON r.id=b.room_id ORDER BY b.room_id').fetchall()",
      '    for row in rows: print(*row)',
    ].join('\n')], { cwd, env, encoding: 'utf8', timeout: 10000 })
    assert.deepEqual(stored.trim().split(/\r?\n/), ['1 ACCEPTED RESERVED', '2 REJECTED AVAILABLE'])

    const openContracts = (page) => page.getByRole('button', { name: 'Hợp đồng', exact: true }).click()
    await openContracts(landlord)
    await landlord.getByRole('button', { name: 'Tạo hợp đồng', exact: true }).click()
    const form = landlord.getByRole('dialog', { name: 'Tạo hợp đồng mới' })
    await form.getByLabel('Phòng (ID)', { exact: true }).fill('1')
    // Use the tenant tied to the accepted request in this disposable fixture.
    const tenantId = execFileSync(python, ['-c', [
      'import sqlite3',
      "with sqlite3.connect('yangrent-demo.db') as db:",
      '    print(db.execute("SELECT seeker_id FROM rental_requests WHERE room_id=1 AND status=?", ("ACCEPTED",)).fetchone()[0])',
    ].join('\n')], { cwd, env, encoding: 'utf8', timeout: 10000 }).trim()
    await form.getByLabel('Người thuê (ID)', { exact: true }).fill(tenantId)
    await form.getByLabel('Giá thuê (đ/tháng)', { exact: true }).fill('2800000')
    await form.getByLabel('Tiền cọc (đ)', { exact: true }).fill('2800000')
    await form.getByLabel('Ngày bắt đầu', { exact: true }).fill('2035-06-15')
    await form.getByLabel('Ngày kết thúc', { exact: true }).fill('2035-12-14')
    const fixtureTerms = 'Hợp đồng minh họa, không có giao dịch thật.'
    await form.getByLabel('Điều khoản', { exact: true }).fill(fixtureTerms)
    const waitPost = (page, path) => page.waitForResponse((r) =>
      r.url() === base + '/api' + path && r.request().method() === 'POST')
    const created = waitPost(landlord, '/contracts')
    await form.getByRole('button', { name: 'Tạo hợp đồng', exact: true }).click()
    const creation = await created
    assert.equal(creation.status(), 200)
    const { id, code, status } = (await creation.json()).data
    assert.equal(status, 'PENDING_TENANT', 'New contract must be ready for the tenant to sign')
    const contractCard = (page) => page.locator('.card').filter({ has: page.getByText(code, { exact: true }) })
    const openContract = (page) => contractCard(page).getByRole('button', { name: 'Xem chi tiết' }).click()
    const sign = async (page, name, nextStatus) => {
      await page.getByPlaceholder('Nhập họ tên để ký').fill(name)
      const signed = waitPost(page, '/contracts/' + id + '/sign')
      await page.getByRole('button', { name: 'Xác nhận ký', exact: true }).click()
      const response = await signed
      assert.equal(response.status(), 200)
      assert.equal((await response.json()).data.status, nextStatus)
      await expect(page.getByRole('button', { name: 'Xác nhận ký', exact: true })).toHaveCount(0)
    }
    await expect(contractCard(landlord)).toContainText('Chờ người thuê ký')
    await openContract(landlord)
    await expect(landlord.getByRole('button', { name: 'Xác nhận ký', exact: true })).toHaveCount(0)
    await expect(landlord.getByText(fixtureTerms, { exact: true })).toBeVisible()
    await renter.reload()
    await openContracts(renter)
    await openContract(renter)
    await expect(renter.getByText(fixtureTerms, { exact: true })).toBeVisible()
    await sign(renter, 'Người thuê minh họa', 'PENDING_LANDLORD')
    await landlord.reload()
    await openContracts(landlord)
    await expect(contractCard(landlord)).toContainText('Chờ chủ nhà ký')
    await openContract(landlord)
    await expect(landlord.getByText(/Đã ký: Người thuê minh họa/)).toBeVisible()
    await sign(landlord, 'Chủ nhà minh họa', 'SIGNED')
    for (const page of [renter, landlord]) {
      await page.reload()
      await openContracts(page)
      await expect(contractCard(page)).toContainText('Đã ký hai bên')
      await openContract(page)
      await expect(page.getByText(/Đã ký: Người thuê minh họa/)).toBeVisible()
      await expect(page.getByText(/Đã ký: Chủ nhà minh họa/)).toBeVisible()
    }
    const persisted = execFileSync(python, ['-c', [
      'import sqlite3, sys',
      "with sqlite3.connect('yangrent-demo.db') as db:",
      '    rows = db.execute("SELECT c.status, r.status, c.tenant_signed_at IS NOT NULL, c.landlord_signed_at IS NOT NULL, b.status FROM contracts c JOIN rooms r ON c.room_id=r.id JOIN rental_requests b ON c.room_id=b.room_id AND c.tenant_id=b.seeker_id WHERE c.id=?", (int(sys.argv[1]),))',
      '    for row in rows: print(*row)',
    ].join('\n'), String(id)], { cwd, env, encoding: 'utf8', timeout: 10000 })
    assert.equal(persisted.trim(), 'SIGNED RENTED 1 1 ACCEPTED')
  } catch (error) {
    console.error('The real-app flow failed before fixture cleanup:', error)
    throw error
  } finally {
    lines?.close()
    await browser?.close()
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      const stopped = once(child, 'exit')
      child.kill()
      await stopped
    }
    assert.equal(resolve(cwd, '..'), resolve(tmpdir()))
    assert.ok(cwd.startsWith(join(resolve(tmpdir()), 'yangrent-ui-')))
    await rm(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})
