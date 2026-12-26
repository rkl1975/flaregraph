export class ResponseBodyTooLargeError extends Error {
  readonly maxBytes: number;

  constructor(maxBytes: number, message?: string) {
    super(message ?? `Response body exceeded limit of ${maxBytes} bytes`);
    this.name = "ResponseBodyTooLargeError";
    this.maxBytes = maxBytes;
  }
}

const textEncoder = new TextEncoder();

function checkContentLengthHeader(response: Response, maxBytes: number): void {
  const raw = response.headers.get("content-length");
  if (!raw) {
    return;
  }
  const parsed = Number(raw.trim());
  if (Number.isFinite(parsed) && parsed > maxBytes) {
    void response.body?.cancel().catch(() => {});
    throw new ResponseBodyTooLargeError(
      maxBytes,
      `Response Content-Length ${parsed} exceeded limit of ${maxBytes} bytes`,
    );
  }
}

export async function readResponseTextWithLimit(
  response: Response,
  maxBytes: number,
): Promise<string> {
  checkContentLengthHeader(response, maxBytes);

  if (response.body === null) {
    const text = await response.text();
    if (textEncoder.encode(text).byteLength > maxBytes) {
      throw new ResponseBodyTooLargeError(maxBytes);
    }
    return text;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (!value) {
        continue;
      }
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new ResponseBodyTooLargeError(maxBytes);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(combined);
}

export async function readResponseJsonWithLimit<T = unknown>(
  response: Response,
  maxBytes: number,
): Promise<T> {
  const text = await readResponseTextWithLimit(response, maxBytes);
  return JSON.parse(text) as T;
}

export function limitResponseBody(response: Response, maxBytes: number): Response {
  checkContentLengthHeader(response, maxBytes);
  if (response.body === null) {
    return response;
  }

  const sourceReader = response.body.getReader();
  let totalBytes = 0;

  const limitedStream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      let result: ReadableStreamReadResult<Uint8Array>;
      try {
        result = await sourceReader.read();
      } catch (err) {
        controller.error(err);
        return;
      }
      if (result.done) {
        controller.close();
        return;
      }
      const chunk = result.value;
      if (!chunk) {
        return;
      }
      totalBytes += chunk.byteLength;
      if (totalBytes > maxBytes) {
        await sourceReader.cancel().catch(() => {});
        controller.error(new ResponseBodyTooLargeError(maxBytes));
        return;
      }
      controller.enqueue(chunk);
    },
    cancel(reason) {
      return sourceReader.cancel(reason);
    },
  });

  return new Response(limitedStream, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}
