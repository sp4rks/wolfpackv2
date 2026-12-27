// Enforce the byte limit on the body stream even if Content-Length is missing or inaccurate.
export async function boundedText(stream: ReadableStream<Uint8Array> | null, max: number): Promise<string> {
  if (!stream) throw new Error('Missing body')
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let size = 0
  let text = ''

  try {
    for (;;) {
      const { value, done } = await reader.read()

      if (done) return text + decoder.decode()
      size += value.length
      if (size > max) {
        await reader.cancel()
        throw new Error('Body exceeds limit')
      }
      text += decoder.decode(value, { stream: true })
    }
  } finally {
    reader.releaseLock()
  }
}
