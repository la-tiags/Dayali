import type { FeedOccurrence } from "./contracts/types";

/**
 * Clé stable d'une occurrence de flux pour sa note personnelle.
 *
 * Elle ne dépend ni du titre ni de la position d'affichage : un flux renommé ou
 * une occurrence déplacée garde la même clé tant que le début ne change pas.
 * Le Rust normalise et hache cette clé avant d'en faire un nom de fichier.
 */
export function feedNoteKey(
  item: Pick<FeedOccurrence, "calendarId" | "seriesUid" | "occurrenceStart">,
): string {
  const start = item.occurrenceStart;
  const normalized =
    typeof start === "string"
      ? start
      : "date" in start
        ? start.date
        : `${start.dateTime}@${start.timeZone}`;
  return `${item.calendarId}|${item.seriesUid}|${normalized}`;
}
