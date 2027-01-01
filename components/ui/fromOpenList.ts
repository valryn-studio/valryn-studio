/** A key pressed in an open dropdown's list: it belongs to the list, so Escape closes that and not what is around it. */
export const fromOpenList = (event: KeyboardEvent) => event.target instanceof Element && event.target.closest("option") !== null;
