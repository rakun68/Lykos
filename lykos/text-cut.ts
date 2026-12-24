// Cutting a string to a length without splitting a character. JS strings count UTF-16 units, so `slice` can end
// between the two halves of an emoji; JSON then writes the lone half as `\ud83d`, which a strict reader rejects
// (TC-1). Both cuts keep at most `max` units and move the cut back by one when it would split a pair.

const isHigh = (unit: number): boolean => unit >= 0xd800 && unit <= 0xdbff;
const isLow = (unit: number): boolean => unit >= 0xdc00 && unit <= 0xdfff;

/** The first `max` UTF-16 units of `s`, one fewer when the last would be the first half of a pair. */
export function headOf(s: string, max: number): string {
  if (s.length <= max) return s;
  const end = max > 0 && isHigh(s.charCodeAt(max - 1)) && isLow(s.charCodeAt(max)) ? max - 1 : max;
  return s.slice(0, end);
}

/** The last `max` UTF-16 units of `s`, one fewer when the first would be the second half of a pair. */
export function tailOf(s: string, max: number): string {
  if (s.length <= max) return s;
  const start = s.length - max;
  return s.slice(isLow(s.charCodeAt(start)) && isHigh(s.charCodeAt(start - 1)) ? start + 1 : start);
}
