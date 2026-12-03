/**
 * Compteur lisible sans « (s) » : « Aucun rappel », « 1 rappel », « 3 rappels ».
 * Le pluriel se fait par un simple « s », ce qui suffit pour « rappel » et « événement ».
 */
export function countLabel(count: number, noun: string): string {
  if (count === 0) return `Aucun ${noun}`;
  return count === 1 ? `1 ${noun}` : `${count} ${noun}s`;
}
