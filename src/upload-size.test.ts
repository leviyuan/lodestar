import { expect, test } from 'bun:test'

test('outbound image upload enforces 10 MB on /im/v1/images and uploadAndSend switches >10 MB..30 MB images to /im/v1/files', async () => {
  const script = `
    import assert from 'node:assert/strict'
    import { closeSync, ftruncateSync, mkdtempSync, openSync, rmSync } from 'node:fs'
    import { tmpdir } from 'node:os'
    import { join } from 'node:path'
    const feishu = await import('./src/feishu')
    const { MAX_IMAGE_UPLOAD_BYTES, MAX_UPLOAD_BYTES, uploadImageKey, uploadAndSend } = feishu
    const root = mkdtempSync(join(tmpdir(), 'lodestar-upload-limit-'))
    const path = join(root, 'boundary.png')
    const fd = openSync(path, 'w')
    const endpoints = []
    const sent = []
    globalThis.fetch = async (url, init) => {
      if (String(url).includes('/tenant_access_token/')) return Response.json({ code: 0, tenant_access_token: 'test-token' })
      endpoints.push({ url: String(url), form: init.body })
      if (String(url).endsWith('/im/v1/images')) {
        return Response.json({ code: 0, data: { image_key: 'img_boundary' } })
      }
      assert.ok(String(url).endsWith('/im/v1/files'))
      return Response.json({ code: 0, data: { file_key: 'file_boundary' } })
    }
    feishu.client.im.message.create = async args => {
      sent.push(args.data)
      return { code: 0, data: { message_id: 'om_' + sent.length } }
    }
    try {
      assert.equal(MAX_IMAGE_UPLOAD_BYTES, 10 * 1024 * 1024)
      assert.equal(MAX_UPLOAD_BYTES, 30 * 1024 * 1024)

      // uploadImageKey (Card Kit inline image) rejects > 10 MB before any network call
      ftruncateSync(fd, MAX_IMAGE_UPLOAD_BYTES + 1)
      assert.equal(await uploadImageKey(path), null)
      assert.equal(endpoints.length, 0)

      // uploadImageKey accepts <= 10 MB via /im/v1/images
      ftruncateSync(fd, MAX_IMAGE_UPLOAD_BYTES)
      assert.equal(await uploadImageKey(path), 'img_boundary')
      assert.equal(endpoints.length, 1)
      assert.ok(endpoints[0].url.endsWith('/im/v1/images'))
      assert.equal(endpoints[0].form.get('image').size, MAX_IMAGE_UPLOAD_BYTES)

      // uploadAndSend sends <= 10 MB image via /im/v1/images + msg_type=image
      endpoints.length = 0; sent.length = 0
      assert.equal(await uploadAndSend('chat', path), true)
      assert.equal(endpoints.length, 1)
      assert.ok(endpoints[0].url.endsWith('/im/v1/images'))
      assert.equal(sent.length, 1)
      assert.equal(sent[0].msg_type, 'image')

      // uploadAndSend switches > 10 MB..30 MB image to /im/v1/files + msg_type=file
      for (const size of [MAX_IMAGE_UPLOAD_BYTES + 1, MAX_UPLOAD_BYTES]) {
        endpoints.length = 0; sent.length = 0
        ftruncateSync(fd, size)
        assert.equal(await uploadAndSend('chat', path), true)
        assert.equal(endpoints.length, 1)
        assert.ok(endpoints[0].url.endsWith('/im/v1/files'))
        assert.equal(endpoints[0].form.get('file_name'), 'boundary.png')
        assert.equal(endpoints[0].form.get('file').size, size)
        assert.equal(sent.length, 1)
        assert.equal(sent[0].msg_type, 'file')
        assert.equal(JSON.parse(sent[0].content).file_key, 'file_boundary')
      }

      // uploadAndSend rejects > 30 MB before any upload network call
      endpoints.length = 0; sent.length = 0
      ftruncateSync(fd, MAX_UPLOAD_BYTES + 1)
      assert.equal(await uploadAndSend('chat', path), false)
      assert.equal(endpoints.length, 0)
      assert.equal(sent.length, 1)
      assert.equal(sent[0].msg_type, 'text')
      console.log('size boundary passed')
    } finally { closeSync(fd); rmSync(root, { recursive: true }) }
  `
  const child = Bun.spawn([process.execPath, '--preload', './src/test-preload.ts', '-e', script], {
    cwd: process.cwd(), stdout: 'pipe', stderr: 'pipe',
  })
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
  expect(code, stdout + stderr).toBe(0)
  expect(stdout).toContain('size boundary passed')
})
