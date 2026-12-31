/** A real picture of 16 x 16 points, two shades of grey, as ImageIO writes one. */
const SMALL = Buffer.from(
  "/9j/wAALCAAQABABAREA/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/9sAQwACAgICAgIDAgIDBQMDAwUGBQUFBQYIBgYGBgYICggICAgICAoKCgoKCgoKDAwMDAwMDg4ODg4PDw8PDw8PDw8P/90ABAAC/9oACAEBAAA/APx3r+qiv//Q/SCv5V6//9k=",
  "base64",
);

/**
 * A JPEG of exactly `size` bytes that every reader takes, and another one for each `mark`: the rest of its bytes are comments, which
 * the format allows, and do not repeat, so that nothing on the way makes them small.
 */
export function jpeg(mark = "a", size = 1_000): Buffer {
  const comments: Buffer[] = [];
  let state = Bun.hash.crc32(mark);
  // A comment has four bytes besides its text, and a text of at least four and at most 60,000.
  for (let left = size - SMALL.length; left > 0; ) {
    const length = left > 60_008 ? 60_004 : left;
    if (length < 8) {
      throw new Error(`no JPEG of ${size} bytes`);
    }
    const comment = Buffer.alloc(length);
    comment.writeUInt16BE(0xfffe);
    comment.writeUInt16BE(length - 2, 2);
    for (let at = 4; at < length; at += 1) {
      state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
      comment[at] = state >>> 24;
    }
    comments.push(comment);
    left -= length;
  }
  return Buffer.concat([SMALL.subarray(0, 2), ...comments, SMALL.subarray(2)]);
}
