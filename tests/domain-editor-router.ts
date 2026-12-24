/** next/navigation for tests/domain-connect-route.test.ts: the shared stand-in, counting how often a page was read again. */
export * from "./next-navigation-stub";
export const router = { refreshed: 0 };
export const useRouter = () => ({ refresh: () => void (router.refreshed += 1) });
