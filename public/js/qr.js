const DATA_CODEWORDS_LOW_ECC = [19, 34, 55, 80, 108];
const ECC_CODEWORDS_LOW_ECC = [7, 10, 15, 20, 26];
const ALIGNMENT_CENTERS = [[], [6, 18], [6, 22], [6, 26], [6, 30]];
const QR_VERSION_LIMIT = DATA_CODEWORDS_LOW_ECC.length;

function multiplyInField(left, right) {
  let product = 0;
  let multiplicand = left;
  let multiplier = right;
  while (multiplier > 0) {
    if (multiplier & 1) product ^= multiplicand;
    multiplicand <<= 1;
    if (multiplicand & 0x100) multiplicand ^= 0x11d;
    multiplier >>>= 1;
  }
  return product;
}

function reedSolomonRemainder(data, degree) {
  let generator = [1];
  let root = 1;
  for (let index = 0; index < degree; index += 1) {
    const next = new Array(generator.length + 1).fill(0);
    for (let coefficient = 0; coefficient < generator.length; coefficient += 1) {
      next[coefficient] ^= generator[coefficient];
      next[coefficient + 1] ^= multiplyInField(generator[coefficient], root);
    }
    generator = next;
    root = multiplyInField(root, 2);
  }

  const remainder = [...data, ...new Array(degree).fill(0)];
  for (let index = 0; index < data.length; index += 1) {
    const factor = remainder[index];
    if (factor === 0) continue;
    for (let coefficient = 0; coefficient < generator.length; coefficient += 1) {
      remainder[index + coefficient] ^= multiplyInField(generator[coefficient], factor);
    }
  }
  return remainder.slice(data.length);
}

function encodeDataCodewords(bytes, version) {
  const capacity = DATA_CODEWORDS_LOW_ECC[version - 1] * 8;
  const bits = [];
  const appendBits = (value, length) => {
    for (let shift = length - 1; shift >= 0; shift -= 1) bits.push((value >>> shift) & 1);
  };

  appendBits(0b0100, 4);
  appendBits(bytes.length, 8);
  for (const byte of bytes) appendBits(byte, 8);
  for (let count = Math.min(4, capacity - bits.length); count > 0; count -= 1) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const codewords = [];
  for (let index = 0; index < bits.length; index += 8) {
    let value = 0;
    for (let bit = 0; bit < 8; bit += 1) value = (value << 1) | bits[index + bit];
    codewords.push(value);
  }
  let padByte = 0xec;
  while (codewords.length < DATA_CODEWORDS_LOW_ECC[version - 1]) {
    codewords.push(padByte);
    padByte ^= 0xec ^ 0x11;
  }
  return codewords;
}

function appendErrorCorrection(data, version) {
  return [...data, ...reedSolomonRemainder(data, ECC_CODEWORDS_LOW_ECC[version - 1])];
}

function setFinderPattern(matrix, centerX, centerY) {
  const size = matrix.length;
  for (let dy = -4; dy <= 4; dy += 1) {
    for (let dx = -4; dx <= 4; dx += 1) {
      const x = centerX + dx;
      const y = centerY + dy;
      if (x < 0 || y < 0 || x >= size || y >= size) continue;
      const distance = Math.max(Math.abs(dx), Math.abs(dy));
      matrix[y][x] = distance !== 2 && distance !== 4;
    }
  }
}

function setAlignmentPattern(matrix, centerX, centerY) {
  for (let dy = -2; dy <= 2; dy += 1) {
    for (let dx = -2; dx <= 2; dx += 1) {
      matrix[centerY + dy][centerX + dx] = Math.max(Math.abs(dx), Math.abs(dy)) !== 1;
    }
  }
}

function setFormatInformation(matrix) {
  const size = matrix.length;
  const data = 0b01000; // Error correction level L (01), mask pattern 0.
  let remainder = data << 10;
  for (let bit = 14; bit >= 10; bit -= 1) {
    if ((remainder >>> bit) & 1) remainder ^= 0x537 << (bit - 10);
  }
  const formatBits = ((data << 10) | remainder) ^ 0x5412;
  const bitAt = (index) => Boolean((formatBits >>> index) & 1);

  for (let index = 0; index <= 5; index += 1) matrix[index][8] = bitAt(index);
  matrix[7][8] = bitAt(6);
  matrix[8][8] = bitAt(7);
  matrix[8][7] = bitAt(8);
  for (let index = 9; index < 15; index += 1) matrix[8][14 - index] = bitAt(index);

  for (let index = 0; index < 8; index += 1) matrix[8][size - 1 - index] = bitAt(index);
  for (let index = 8; index < 15; index += 1) matrix[size - 15 + index][8] = bitAt(index);
  matrix[size - 8][8] = true;
}

function placeCodewords(matrix, codewords) {
  const size = matrix.length;
  const bits = [];
  for (const codeword of codewords) {
    for (let bit = 7; bit >= 0; bit -= 1) bits.push((codeword >>> bit) & 1);
  }

  let bitIndex = 0;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vertical = 0; vertical < size; vertical += 1) {
      const y = upward ? size - 1 - vertical : vertical;
      for (let offset = 0; offset < 2; offset += 1) {
        const x = right - offset;
        if (matrix[y][x] !== null) continue;
        const value = bitIndex < bits.length ? bits[bitIndex] : 0;
        bitIndex += 1;
        matrix[y][x] = Boolean(value ^ (((x + y) % 2) === 0 ? 1 : 0));
      }
    }
    upward = !upward;
  }
}

export function encodeQrMatrix(value) {
  if (typeof value !== 'string') throw new TypeError('QR content must be text.');
  const bytes = new TextEncoder().encode(value);
  const version = DATA_CODEWORDS_LOW_ECC.findIndex((capacity, index) => {
    return bytes.length <= capacity - 2 && bytes.length <= 255 && index + 1 <= QR_VERSION_LIMIT;
  }) + 1;
  if (version === 0) throw new RangeError('QR content is too long for the built-in QR encoder (maximum 106 UTF-8 bytes).');

  const size = 17 + version * 4;
  const matrix = Array.from({ length: size }, () => new Array(size).fill(null));
  setFinderPattern(matrix, 3, 3);
  setFinderPattern(matrix, size - 4, 3);
  setFinderPattern(matrix, 3, size - 4);

  for (let index = 8; index < size - 8; index += 1) {
    matrix[6][index] = index % 2 === 0;
    matrix[index][6] = index % 2 === 0;
  }

  if (version > 1) {
    for (const centerY of ALIGNMENT_CENTERS[version - 1]) {
      for (const centerX of ALIGNMENT_CENTERS[version - 1]) {
        if (matrix[centerY][centerX] === null) setAlignmentPattern(matrix, centerX, centerY);
      }
    }
  }

  setFormatInformation(matrix);
  placeCodewords(matrix, appendErrorCorrection(encodeDataCodewords(bytes, version), version));
  return matrix;
}
