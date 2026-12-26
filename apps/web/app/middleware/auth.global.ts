import { isPublicPath } from "~/lib/navigation";

// Every page but the sign-in pages needs a session or an administrator token. The API still decides
// on every call; this only avoids rendering a page that would fail. Only a 401 from GET /users/me
// means signed out: an API that cannot answer yet (501 before lot U) lets the pages show why.
export default defineNuxtRouteMiddleware(async to => {
  if (isPublicPath(to.path)) return;
  if (useToken().token.value) return;
  const session = await useSession().ensure();
  if (session.status === "signed-out")
    return navigateTo({ path: "/auth/login", query: to.fullPath === "/" ? {} : { next: to.fullPath } });
});
