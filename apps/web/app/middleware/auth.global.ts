import { isPublicPath } from "~/lib/navigation";
import { SECOND_FACTOR_PATH } from "~/composables/useSession";

// Every page but the sign-in pages needs a session or an administrator token. The API still decides
// on every call; this only avoids rendering a page that would fail. Only a 401 from GET /users/me
// means signed out: an API that cannot answer lets the pages show why. An admin who must enable a
// second factor (TWO_FACTOR_REQUIRED) only reaches its setup page.
export default defineNuxtRouteMiddleware(async to => {
  if (isPublicPath(to.path)) return;
  if (useToken().token.value) return;
  const session = await useSession().ensure();
  if (session.status === "two-factor-required" && to.path !== SECOND_FACTOR_PATH)
    return navigateTo({ path: SECOND_FACTOR_PATH, query: { required: "1" } });
  if (session.status === "signed-out")
    return navigateTo({ path: "/auth/login", query: to.fullPath === "/" ? {} : { next: to.fullPath } });
});
