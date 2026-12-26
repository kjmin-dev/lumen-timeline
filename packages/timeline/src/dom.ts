const html = "http://www.w3.org/1999/xhtml";

/**
 * Checks an HTML element by namespace and local name. Unlike `instanceof`, this
 * works for nodes from another document or frame.
 */
export function isTag<K extends keyof HTMLElementTagNameMap>(
  node: unknown,
  tag: K,
): node is HTMLElementTagNameMap[K] {
  return (
    typeof node === "object" &&
    node !== null &&
    Reflect.get(node, "namespaceURI") === html &&
    Reflect.get(node, "localName") === tag
  );
}

/** The window of a node's document, which may be another frame's. */
export function windowOf(node: Node): Window & typeof globalThis {
  const win = node.ownerDocument?.defaultView;
  if (!win) throw new Error("Mount the timeline in a document with a window");
  return win;
}

/** Finds an element of the view's own template, which always contains it. */
export function element<K extends keyof HTMLElementTagNameMap>(
  root: ParentNode,
  selector: string,
  tag: K,
): HTMLElementTagNameMap[K] {
  const found = root.querySelector(selector);
  if (!isTag(found, tag)) throw new Error("Timeline template is missing " + selector);
  return found;
}

/**
 * The key a shortcut means, in lower case, whatever the keyboard's language.
 * A non-Latin layout or input method reports the letter it types (Korean
 * 2-Set gives "ㄴ" for S, a Russian layout "ы"), so a letter or bracket that
 * is not printable ASCII falls back to its physical key, read as on a US
 * layout. Latin layouts keep their own letters; named keys stay as they are.
 */
export function shortcutKey(event: Pick<KeyboardEvent, "key" | "code">): string {
  const key = event.key;
  if (key.length !== 1 || (key >= " " && key <= "~")) return key.toLowerCase();
  const letter = /^Key([A-Z])$/.exec(event.code)?.[1];
  if (letter) return letter.toLowerCase();
  if (event.code === "BracketLeft") return "[";
  if (event.code === "BracketRight") return "]";
  return key.toLowerCase();
}

/** The upper-case tag name of an event target, or undefined for non-elements. */
export function tagName(target: EventTarget | null): unknown {
  return target ? Reflect.get(target, "tagName") : undefined;
}

/** Registers a listener that ends with the view. */
export type Listen = <K extends keyof HTMLElementEventMap>(
  target: HTMLElement,
  type: K,
  listener: (event: HTMLElementEventMap[K]) => void,
  options?: AddEventListenerOptions,
) => void;
