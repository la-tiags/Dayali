import { useId, useRef } from "react";
import { Button } from "../../components/ui/Button";
import type { ReminderList } from "../../lib/contracts/types";
import type { AddWidgetTarget, AgendaWidgetView } from "./DashboardScreen";
import styles from "./DashboardScreen.module.css";

/** Vues d'agenda proposées à la création d'un widget (une par période utile). */
const AGENDA_ITEMS: readonly { view: AgendaWidgetView; label: string }[] = [
  { view: "day", label: "Aujourd'hui" },
  { view: "week", label: "7 jours" },
  { view: "month", label: "30 jours" },
];

export interface AddWidgetMenuProps {
  lists: readonly ReminderList[];
  onAdd: (target: AddWidgetTarget) => void;
}

/**
 * Menu « Ajouter un widget » en `popover` natif : le navigateur gère Échap, le clic extérieur,
 * la couche supérieure et le retour du focus sur le bouton. Les entrées sont de simples boutons
 * (pas de `role="menu"`, qui promettrait une navigation aux flèches que ce menu n'offre pas).
 */
export function AddWidgetMenu({ lists, onAdd }: AddWidgetMenuProps) {
  const menuId = useId();
  const menuRef = useRef<HTMLDivElement>(null);

  const choose = (target: AddWidgetTarget) => {
    menuRef.current?.hidePopover?.();
    onAdd(target);
  };

  // Ancrage natif (CSS `position-area`, avec bascule aux bords de la fenêtre) quand le navigateur
  // le gère ; sinon repli : le popover vit dans la couche supérieure, on le place à la main.
  const anchorToTrigger = (open: boolean) => {
    if (typeof CSS !== "undefined" && CSS.supports("position-area", "block-end")) return;
    const menu = menuRef.current;
    const trigger = menu?.previousElementSibling;
    if (!open || !menu || !trigger) return;
    const rect = trigger.getBoundingClientRect();
    menu.style.top = `${rect.bottom + 4}px`;
    menu.style.left = `${Math.max(8, rect.right - menu.offsetWidth)}px`;
  };

  return (
    <div className={styles.addMenuContainer}>
      <Button variant="primary" popoverTarget={menuId}>
        + Ajouter un widget
      </Button>
      <div
        ref={menuRef}
        id={menuId}
        popover="auto"
        className={styles.addMenuDropdown}
        onToggle={(event) => anchorToTrigger(event.newState === "open")}
      >
        {AGENDA_ITEMS.map(({ view, label }) => (
          <button
            key={view}
            type="button"
            className={styles.addMenuItem}
            onClick={() => choose({ type: "agenda", view })}
          >
            {label}
          </button>
        ))}
        <button
          type="button"
          className={styles.addMenuItem}
          onClick={() => choose({ type: "reminders-all" })}
        >
          Toutes les tâches
        </button>
        <button
          type="button"
          className={styles.addMenuItem}
          onClick={() => choose({ type: "reminders-today" })}
        >
          Ma journée
        </button>
        {lists.map((list) => (
          <button
            key={list.id}
            type="button"
            className={styles.addMenuItem}
            onClick={() => choose({ type: "reminders-list", listId: list.id, listName: list.name })}
          >
            {list.name}
          </button>
        ))}
      </div>
    </div>
  );
}
