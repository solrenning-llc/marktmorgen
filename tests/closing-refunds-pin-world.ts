/** The studio's open store, for a control mounted without the page that names it (closing-refunds-press-waiting.test.ts). */
export const useStudioStore = (): string => (globalThis as { __pinnedStore?: string }).__pinnedStore ?? "";
