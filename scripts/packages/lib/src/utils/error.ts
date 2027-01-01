export class OpenMapDataError extends Error {
    /** Exposes the reason for the failure through the standard Error.message field. */
    constructor(message: string) {
        super(message);
    }
}