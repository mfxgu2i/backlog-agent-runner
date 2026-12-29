const HIDDEN = '***';

export const hideSecret = (text: string, secret: string) => text.replaceAll(secret, HIDDEN);

export async function* hidingSecret(source: AsyncIterable<Buffer>, secret: string): AsyncGenerator<Buffer> {
  const needle = Buffer.from(secret).toString('latin1');
  let held = '';
  for await (const chunk of source) {
    const text = hideSecret(held + chunk.toString('latin1'), needle);
    let end = Math.max(0, text.length - needle.length + 1);
    while (!needle.startsWith(text.slice(end))) end += 1;
    held = text.slice(end);
    yield Buffer.from(text.slice(0, end), 'latin1');
  }
  yield Buffer.from(held, 'latin1');
}
