/**
 * Checks an HTML element by namespace and local name. Unlike `instanceof`, this
 * works for nodes from another document or frame.
 */
export declare function isTag<K extends keyof HTMLElementTagNameMap>(node: unknown, tag: K): node is HTMLElementTagNameMap[K];
/** Finds an element of the view's own template, which always contains it. */
export declare function element<K extends keyof HTMLElementTagNameMap>(root: ParentNode, selector: string, tag: K): HTMLElementTagNameMap[K];
/**
 * The key a shortcut means, in lower case, whatever the keyboard's language.
 * A non-Latin layout or input method reports the letter it types (Korean
 * 2-Set gives "ㄴ" for S, a Russian layout "ы"), so a letter or bracket that
 * is not printable ASCII falls back to its physical key, read as on a US
 * layout. Latin layouts keep their own letters; named keys stay as they are.
 */
export declare function shortcutKey(event: Pick<KeyboardEvent, "key" | "code">): string;
/** The upper-case tag name of an event target, or undefined for non-elements. */
export declare function tagName(target: EventTarget | null): unknown;
/** Registers a listener that ends with the view. */
export type Listen = <K extends keyof HTMLElementEventMap>(target: HTMLElement, type: K, listener: (event: HTMLElementEventMap[K]) => void, options?: AddEventListenerOptions) => void;
