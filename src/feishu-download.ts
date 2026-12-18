import type { FileHandle } from 'node:fs/promises'

/** Copy a response body into a file chunk by chunk at an explicit byte offset: memory
 * stays bounded whatever the size, retried chunks overwrite in place, and a broken
 * transfer rejects. (Bun's `Readable.fromWeb` pipeline instead hangs on an errored body
 * and leaks the error as an unhandled rejection.) */
export async function writeBodyToFileAt(body: ReadableStream<Uint8Array>, file: FileHandle, startOffset = 0, maxBytes = Infinity): Promise<number> {
  const reader = body.getReader()
  let written = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return written
      if (written + value.length > maxBytes) throw new Error('下载内容超出预期大小')
      for (let offset = 0; offset < value.length;) {
        const { bytesWritten } = await file.write(value, offset, value.length - offset, startOffset + written)
        if (bytesWritten <= 0) throw new Error('附件写入提前结束')
        offset += bytesWritten
        written += bytesWritten
      }
    }
  } catch (error) {
    // Stop the transfer on a local write failure; an already failed body has nothing to cancel.
    await reader.cancel(error).catch(() => {})
    throw error
  }
}

const MAX_ERROR_BODY_BYTES = 64 * 1024

/** A failed download's body is read only for its diagnostics (code/message/log_id): keep
 * at most 64 KB and cancel the rest instead of buffering it. A cut JSON body still fails
 * with its HTTP status and log_id. */
export async function boundedErrorResponse(response: Response): Promise<Response> {
  const chunks: Uint8Array[] = []
  let size = 0
  const reader = response.body?.getReader()
  if (reader) {
    try {
      while (size < MAX_ERROR_BODY_BYTES) {
        const { done, value } = await reader.read()
        if (done) break
        const part = value.subarray(0, MAX_ERROR_BODY_BYTES - size)
        chunks.push(part)
        size += part.length
      }
    } finally { await reader.cancel().catch(() => {}) }
  }
  return new Response(Buffer.concat(chunks), { status: response.status, statusText: response.statusText, headers: response.headers })
}
