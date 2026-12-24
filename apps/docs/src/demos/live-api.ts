declare global {
  interface ImportMeta {
    readonly env: { readonly [name: string]: unknown };
  }
}

/** The live API the live demo watches, set at build time with PUBLIC_LIVE_API. */
const configured = import.meta.env["PUBLIC_LIVE_API"];
export const LIVE_API = typeof configured === "string" && configured ? configured : undefined;
