const whitespace = (byte) => [0, 9, 10, 12, 13, 32].includes(byte);
const delimiter = (byte) => [37, 40, 41, 47, 60, 62, 91, 93, 123, 125].includes(byte);
const octal = (byte) => byte >= 48 && byte <= 55;
const escape = new Map([[110, 10], [114, 13], [116, 9], [98, 8], [102, 12]]);
const number = /^[+-]?(?:\d+\.?\d*|\.\d+)$/;
const tooComplex = () => { throw new Error('Unsupported PDF content stream'); };

// The scanner records byte positions instead of reserializing the entire page.
// The writer can replace selected operators and retain the other bytes exactly.
export function* textOperations(bytes) {
  let cursor = 0;
  let args = [];
  function space() {
    while (cursor < bytes.length) {
      if (whitespace(bytes[cursor])) cursor++;
      else if (bytes[cursor] === 37) {
        while (cursor < bytes.length && ![10, 13].includes(bytes[cursor])) cursor++;
      } else break;
    }
  }

  function rawWord() {
    const start = cursor;
    while (cursor < bytes.length && !whitespace(bytes[cursor]) && !delimiter(bytes[cursor])) cursor++;
    if (cursor - start > 192) tooComplex();
    return String.fromCharCode(...bytes.subarray(start, cursor));
  }

  function literalString() {
    const result = [];
    let depth = 1;
    while (cursor < bytes.length) {
      const value = bytes[cursor++];
      if (value === 92) {
        const next = bytes[cursor++];
        if (next === undefined) tooComplex();
        if (next === 10 || next === 13) {
          if (next === 13 && bytes[cursor] === 10) cursor++;
        } else if (octal(next)) {
          let code = next - 48;
          for (let i = 0; i < 2 && octal(bytes[cursor]); i++) code = code * 8 + bytes[cursor++] - 48;
          result.push(code & 255);
        } else result.push(escape.get(next) ?? next);
      } else if (value === 41 && --depth === 0) return Uint8Array.from(result);
      else {
        if (value === 40) depth++;
        if (value === 13 && bytes[cursor] === 10) cursor++;
        result.push(value === 13 ? 10 : value);
      }
      if (result.length > 65536) tooComplex();
    }
    return tooComplex();
  }

  function hexString() {
    const result = [];
    let high = -1;
    while (cursor < bytes.length) {
      const value = bytes[cursor++];
      if (value === 62) {
        if (high >= 0) result.push(high << 4);
        return Uint8Array.from(result);
      }
      if (whitespace(value)) continue;
      let digit = value - 48;
      if (value >= 65 && value <= 70) digit = value - 55;
      else if (value >= 97 && value <= 102) digit = value - 87;
      else if (digit < 0 || digit > 9) tooComplex();
      if (high < 0) high = digit;
      else {
        result.push((high << 4) + digit);
        high = -1;
      }
      if (result.length > 65536) tooComplex();
    }
    return tooComplex();
  }

  function collection(depth, dictionary) {
    const items = [];
    while (cursor < bytes.length) {
      space();
      if (dictionary && bytes[cursor] === 62 && bytes[cursor + 1] === 62) {
        cursor += 2;
        return items;
      }
      if (!dictionary && bytes[cursor] === 93) {
        cursor++;
        return items;
      }
      if (items.length >= 20000) tooComplex();
      items.push(token(depth + 1));
    }
    return tooComplex();
  }

  function token(depth) {
    if (depth > 12) tooComplex();
    const start = cursor;
    const byte = bytes[cursor++];
    if (byte === 47) return { kind: 'name', value: rawWord(), start };
    if (byte === 40) return { kind: 'string', value: literalString(), start };
    if (byte === 60) {
      if (bytes[cursor] !== 60) return { kind: 'string', value: hexString(), start };
      cursor++;
      return { kind: 'dict', value: collection(depth, true), start };
    }
    if (byte === 91) return { kind: 'array', value: collection(depth, false), start };
    cursor--;
    const word = rawWord();
    if (!word) tooComplex();
    if (number.test(word)) {
      const value = Number(word);
      if (!Number.isFinite(value) || Math.abs(value) > 1e10) tooComplex();
      return { kind: 'number', value, start };
    }
    const kind = depth || ['true', 'false', 'null'].includes(word) ? 'keyword' : 'operator';
    return { kind, value: word, start };
  }

  while (cursor < bytes.length) {
    space();
    if (cursor === bytes.length) break;
    const item = token(0);
    if (item.kind === 'operator') {
      // An unbounded inline image can contain apparent text instructions.
      if (['BI', 'ID', 'EI'].includes(item.value)) tooComplex();
      yield { op: item.value, args, start: args[0]?.start ?? item.start, end: cursor };
      args = [];
    } else {
      args.push(item);
      if (args.length > 128) tooComplex();
    }
  }
  if (args.length) tooComplex();
}
