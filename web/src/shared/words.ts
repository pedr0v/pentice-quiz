const NUMBERS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];

export const numberWord = (value: number): string => NUMBERS[value] ?? String(value);

export const capitalize = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

export const plural = (count: number, one: string, many = `${one}s`): string =>
  count === 1 ? one : many;

/** The name of a section inside a sentence: "Parking" gives "parking", and "BBQ" stays "BBQ". */
export const topic = (section: string): string =>
  /^\p{Lu}\p{Ll}/u.test(section) ? section.charAt(0).toLowerCase() + section.slice(1) : section;

/** It rounds down like the API, so a failed quiz never shows the pass mark. */
export const percent = (value: number): string => `${Math.floor(value)}%`;
