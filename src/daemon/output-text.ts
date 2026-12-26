import { stripVTControlCharacters } from 'node:util';

const TAIL_LINES = 40;
const TAIL_CHARACTERS = 3000;

export const stripControlCharacters = (text: string) =>
  stripVTControlCharacters(text).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');

export const tailOf = (output: string) =>
  stripControlCharacters(output).trimEnd().split('\n').slice(-TAIL_LINES).join('\n').slice(-TAIL_CHARACTERS);
