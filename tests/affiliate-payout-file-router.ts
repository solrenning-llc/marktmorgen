/** next/navigation for tests/affiliate-payout-file-screen.test.ts: a refresh that ends when the test says so. */
export { redirect } from "./studio-today-navigation";

export const refreshes: (() => void)[] = [];
const router = {
  refresh: () => new Promise<void>((done) => refreshes.push(done)),
  push() {}, replace() {}, back() {}, forward() {}, prefetch() {},
};
export const useRouter = () => router;
export const usePathname = () => "/studio/affiliates";
export const useSearchParams = () => new URLSearchParams();
