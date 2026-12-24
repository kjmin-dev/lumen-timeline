/**
 * Signs the URLs of a recording, so its objects are read only with leave given
 * a short while ago. `GET /api/recordings/<name>/access` gives it: a query for
 * the end of each of the recording's URLs, with the time it expires.
 */
export interface AccessOptions {
    /** The signing key, at least 32 characters kept secret, such as `openssl rand -hex 32` prints. */
    readonly key: string;
    /** How long access lasts, in seconds. Defaults to ten minutes. */
    readonly ttl?: number | undefined;
    /** Whether a request may have access to a recording. Everyone may, by default. */
    readonly authorize?: ((request: Request, recording: string) => boolean | Promise<boolean>) | undefined;
    /**
     * The URL to watch the recording's broadcast at, with a token of the relay's own in it, that
     * lasts until `expires`, in milliseconds since the epoch, or not much longer.
     */
    readonly relay?: ((recording: string, expires: number) => string | undefined | Promise<string | undefined>) | undefined;
}
export interface Access {
    /** Gives access, or `null` when the request may not have it. */
    grant(request: Request, recording: string): Promise<{
        query: string;
        expires: number;
        relay?: string;
    } | null>;
    /** Whether a URL carries access to the recording that has not expired. */
    check(url: URL, recording: string): Promise<boolean>;
}
export declare function createAccess(options: AccessOptions): Access;
