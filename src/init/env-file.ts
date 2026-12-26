import { parseEnv } from 'node:util';

const QUOTES = ["'", '`', '"'];

export function formatEnv(values: Record<string, string>): string {
  return Object.entries(values).map(([name, value]) => {
    const quote = QUOTES.find((each) => !value.includes(each));
    const line = `${name}=${quote}${value}${quote}\n`;
    if (!quote || parseEnv(line)[name] !== value) throw new Error(`${name} の値に、.env に書けない文字の組み合わせがあります`);
    return line;
  }).join('');
}

export const shellQuote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;
