import type { IncomingMessage, ServerResponse } from "node:http";
import type { LiveApi, ObjectStore } from "./api.ts";
/** A store over a directory, as the recorder writes it in development. */
export declare function directoryStore(root: string): ObjectStore;
/**
 * Serves the API from a Node `http` server: answers requests under `/api/`
 * and returns `false` for any other, which the caller serves itself.
 */
export declare function nodeHandler(api: LiveApi): (req: IncomingMessage, res: ServerResponse) => Promise<boolean>;
