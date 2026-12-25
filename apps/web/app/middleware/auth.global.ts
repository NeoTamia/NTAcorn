// Every page but the token screen needs a token. The API still decides whether it is valid.
export default defineNuxtRouteMiddleware(to => {
  if (to.path === "/login") return;
  if (!useToken().token.value)
    return navigateTo({ path: "/login", query: to.fullPath === "/" ? {} : { next: to.fullPath } });
});
