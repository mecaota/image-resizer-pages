import { handleRequest } from "./worker";

export { Limiter } from "./limiter";

export default {
  fetch: (request, env, ctx) => handleRequest(request, env, ctx),
} satisfies ExportedHandler<Env>;
